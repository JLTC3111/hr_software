// @ts-check
import { Buffer } from 'node:buffer';

export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_BATCH_ROWS = 500;
const MAX_COMMAND_BYTES = 2 * 1024;
const PIN = /^[A-Za-z0-9_-]{1,32}$/;
const CODE = /^-?[0-9]{1,4}$/;
const DAY_TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$/;

export class ProtocolError extends Error {
  /** @param {number} status @param {string} message @param {number | null} [rejectedRows] */
  constructor(status, message, rejectedRows = null) {
    super(message);
    this.status = status;
    this.rejectedRows = rejectedRows;
  }
}

/** @param {string} input @param {readonly string[]} allowed */
function fields(input, allowed) {
  /** @type {Record<string, string | undefined>} */
  const values = Object.create(null);
  for (const part of input.split('&')) {
    const equals = part.indexOf('=');
    if (equals < 1) throw new ProtocolError(400, 'Malformed parameters');
    const key = part.slice(0, equals);
    if (!allowed.includes(key) || Object.hasOwn(values, key)) {
      throw new ProtocolError(400, 'Unexpected or repeated parameter');
    }
    try {
      const value = decodeURIComponent(part.slice(equals + 1).replaceAll('+', ' '));
      // Control characters also invalidate otherwise syntactically valid values.
      if ([...value].some(character => character < ' ' || character === '\x7f')) {
        throw new Error('Control character');
      }
      values[key] = value;
    } catch {
      throw new ProtocolError(400, 'Malformed parameter value');
    }
  }
  return values;
}

const queryKeys = {
  init: ['SN', 'options', 'pushver', 'language', 'pushcommkey'],
  upload: ['SN', 'table', 'Stamp'],
  poll: ['SN', 'INFO'],
  ping: ['SN'],
  command: ['SN'],
};

/** @typedef {keyof typeof queryKeys} Action */

/** @param {Action} action @param {string} url */
export function parseQuery(action, url) {
  const position = url.indexOf('?');
  if (position < 0 || Buffer.byteLength(url.slice(position + 1)) > 2048) {
    throw new ProtocolError(400, 'Malformed query');
  }
  const query = fields(url.slice(position + 1), queryKeys[action]);
  if (!query.SN || !/^[A-Za-z0-9_-]{1,64}$/.test(query.SN)) {
    throw new ProtocolError(400, 'Invalid serial number');
  }
  if (action === 'init' && (query.options !== 'all'
    || (query.pushver !== undefined && !/^[0-9]{1,3}(\.[0-9]{1,3}){1,3}$/.test(query.pushver))
    || (query.language !== undefined && !/^[0-9]{1,3}$/.test(query.language))
    || (query.pushcommkey !== undefined && !/^[A-Fa-f0-9]{1,64}$/.test(query.pushcommkey)))) {
    throw new ProtocolError(400, 'Invalid initialization options');
  }
  if (action === 'upload') {
    if (!query.table) throw new ProtocolError(400, 'Missing upload table');
    if (query.table !== 'ATTLOG') throw new ProtocolError(400, 'Unsupported upload table');
    if (query.Stamp !== undefined && !/^[0-9]{1,18}$/.test(query.Stamp)) {
      throw new ProtocolError(400, 'Invalid attendance stamp');
    }
  }
  const firmware = query.INFO?.split(',')[0];
  if (query.INFO !== undefined && (query.INFO.length > 512
    || !firmware || !/^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,63}$/.test(firmware))) {
    throw new ProtocolError(400, 'Invalid device information');
  }
  return { serial: query.SN, pushVersion: query.pushver, firmware, stamp: query.Stamp };
}

/** @param {import('node:http').IncomingMessage} request @param {boolean} command */
export async function readText(request, command) {
  const limit = command ? MAX_COMMAND_BYTES : MAX_BODY_BYTES;
  const { 'content-type': type, 'content-length': length, 'content-encoding': encoding } = request.headers;
  const commonType = /^(?:text\/plain|application\/octet-stream)(?:\s*;\s*charset\s*=\s*(?:utf-8|us-ascii|"utf-8"|"us-ascii"))?$/i;
  const formType = /^application\/x-www-form-urlencoded(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;
  if ((encoding && encoding.toLowerCase() !== 'identity') || (type && !commonType.test(type)
    && !(command && formType.test(type)))) {
    throw new ProtocolError(415, 'Unsupported payload encoding');
  }
  if (length !== undefined) {
    if (!/^[0-9]+$/.test(length)) throw new ProtocolError(400, 'Invalid content length');
    if (Number(length) > limit) throw new ProtocolError(413, 'Payload too large');
  }

  /** @type {Buffer[]} */
  const chunks = [];
  let received = 0;
  // The Vercel body helper is lazy. Consume the Node request stream directly.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    received += bytes.length;
    if (received > limit) throw new ProtocolError(413, 'Payload too large');
    chunks.push(bytes);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, received));
  } catch {
    throw new ProtocolError(400, 'Invalid UTF-8');
  }
}

/** @param {string} text */
function lines(text) {
  const rows = text.split(/\r?\n/);
  if (rows.at(-1) === '') rows.pop();
  return rows;
}

/** @param {string} value */
function validTimestamp(value) {
  if (!DAY_TIME.test(value) || value.startsWith('0000-')) return false;
  // Use UTC as a calendar validator only. PostgreSQL interprets the device's time zone.
  const iso = value.replace(' ', 'T');
  const calendar = new Date(`${iso}Z`);
  return Number.isFinite(calendar.valueOf()) && calendar.toISOString().slice(0, 19) === iso;
}

/** @param {string} text */
export function parseAttendance(text) {
  const rows = lines(text);
  if (rows.length > MAX_BATCH_ROWS) throw new ProtocolError(413, 'Too many attendance records');
  if (!rows.length) throw new ProtocolError(400, 'Empty attendance batch', 0);
  for (const row of rows) {
    const columns = row.split('\t');
    const [pin, timestamp, status, verify, workCode = '', ...reserved] = columns;
    if (columns.length < 4 || columns.length > 7 || row.includes('\r') || !PIN.test(pin) || !validTimestamp(timestamp)
      || !CODE.test(status) || !CODE.test(verify) || !/^[0-9]{0,16}$/.test(workCode)
      || reserved.some(value => value !== '' && !/^-?[0-9]{1,8}$/.test(value))) {
      throw new ProtocolError(400, 'Invalid attendance row', rows.length);
    }
  }
  return rows;
}

/** @param {string} text */
export function validateCommandReply(text) {
  const rows = lines(text);
  if (!rows.length || rows.length > 32) throw new ProtocolError(400, 'Invalid command reply');
  for (const row of rows) {
    const { ID, Return, CMD } = fields(row, ['ID', 'Return', 'CMD']);
    if (!ID || !/^[A-Za-z0-9]{1,16}$/.test(ID) || !Return || !/^-?[0-9]{1,8}$/.test(Return)
      || !CMD || !/^[A-Za-z][A-Za-z0-9 _-]{0,39}$/.test(CMD)) {
      throw new ProtocolError(400, 'Invalid command reply');
    }
  }
}

/** @param {string} serial @param {number} pollingSeconds @param {string | null} stamp */
export function deviceOptions(serial, pollingSeconds, stamp) {
  return [
    `GET OPTION FROM: ${serial}`,
    `ATTLOGStamp=${stamp ?? 'None'}`,
    'ErrorDelay=60',
    `Delay=${pollingSeconds}`,
    'TransTimes=',
    'TransInterval=1',
    'TransFlag=TransData AttLog',
    'TimeZone=7',
    'Realtime=1',
    'Encrypt=0',
    'ServerVer=2.2.14',
    'PushProtVer=2.2.14',
    'PushOptionsFlag=0',
    '',
  ].join('\n');
}
