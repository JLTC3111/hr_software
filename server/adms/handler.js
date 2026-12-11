// @ts-check
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import process from 'node:process';
import { deviceOptions, parseAttendance, parseQuery, ProtocolError, readText, validateCommandReply } from './protocol.js';

const LIVE_HOST = 'hr.icue.vn';
const LIVE_DATABASE = 'idkfmgdfzcsydrqnjcla.supabase.co';
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOCAL_DATABASE_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** @typedef {import('./protocol.js').Action} Action */
/** @typedef {Partial<Record<string, string | string[] | number>>} RpcArgs */
/** @typedef {{ result?: string, count?: number, retryAfter?: number, pollingSeconds?: number, stamp?: string | null }} RpcReply */

/** @param {import('node:http').IncomingMessage} request @param {NodeJS.ProcessEnv} env */
function deviceBinding(request, env) {
  const host = request.headers.host?.toLowerCase().replace(/\.$/, '');
  if (env.VERCEL_ENV === 'production' || env.VERCEL_TARGET_ENV === 'production' || host === LIVE_HOST) {
    throw new ProtocolError(404, 'Not found');
  }
  if (env.ADMS_MODE === 'local' && (!env.VERCEL || env.VERCEL_ENV === 'development')) {
    const token = request.headers['x-adms-token'];
    const localHost = /^(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?$/.test(host ?? '');
    if (!localHost || !LOOPBACK.has(request.socket.remoteAddress ?? '')
      || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
      throw new ProtocolError(403, 'Device not authorized');
    }
    return { p_token_hash: createHash('sha256').update(token).digest('hex') };
  }
  const pilotHost = env.ADMS_PILOT_HOST?.toLowerCase();
  if (env.ADMS_MODE !== 'pilot' || env.VERCEL !== '1' || env.VERCEL_ENV !== 'preview'
    || !pilotHost || !/^[a-z0-9.-]+$/.test(pilotHost) || host !== pilotHost) {
    throw new ProtocolError(404, 'Not found');
  }
  // Only trust the Vercel-controlled header on the direct HTTPS pilot ingress.
  const source = request.headers['x-vercel-forwarded-for'];
  const allowedIPs = env.ADMS_PILOT_IPS?.split(',').map(ip => ip.trim()) ?? [];
  if (request.headers['x-forwarded-proto'] !== 'https' || typeof source !== 'string' || !isIP(source)
    || !allowedIPs.includes(source)) {
    throw new ProtocolError(403, 'Device not authorized');
  }
  return { p_source: source };
}

/** @param {RpcArgs} args @param {NodeJS.ProcessEnv} env @returns {Promise<RpcReply>} */
async function exchange(args, env) {
  const serverKey = env.ADMS_SUPABASE_SERVER_KEY;
  let base;
  try {
    base = new URL(env.ADMS_SUPABASE_URL ?? '');
  } catch {
    throw new ProtocolError(503, 'Service unavailable');
  }
  const validTarget = !base.username && !base.password && base.pathname === '/' && !base.search && !base.hash
    && (env.ADMS_MODE === 'local'
      ? ['http:', 'https:'].includes(base.protocol) && LOCAL_DATABASE_HOSTS.has(base.hostname)
      : base.protocol === 'https:' && !base.port && base.hostname.endsWith('.supabase.co') && base.hostname !== LIVE_DATABASE);
  if (!serverKey || !validTarget) throw new ProtocolError(503, 'Service unavailable');

  try {
    const response = await fetch(new URL('/rest/v1/rpc/adms_exchange', base), {
      method: 'POST',
      headers: {
        apikey: serverKey,
        ...(serverKey.startsWith('sb_secret_') ? {} : { Authorization: `Bearer ${serverKey}` }),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (response.ok) return await response.json();
    await response.body?.cancel();
  } catch {
    // The outcome may have committed. A retry reconciles against the unique key.
  }
  throw new ProtocolError(503, 'Service unavailable');
}

/** @param {import('node:http').ServerResponse} response @param {number} status @param {string} body */
function send(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

/** @param {Partial<Record<string, Action>>} methods @param {NodeJS.ProcessEnv} [env] */
export function admsHandler(methods, env = process.env) {
  /** @param {import('node:http').IncomingMessage} request @param {import('node:http').ServerResponse} response */
  return async (request, response) => {
    try {
      const binding = deviceBinding(request, env);
      const action = Object.hasOwn(methods, request.method ?? '') ? methods[request.method ?? ''] : undefined;
      if (!action) {
        response.setHeader('Allow', Object.keys(methods).join(', '));
        throw new ProtocolError(405, 'Method not allowed');
      }
      const { serial, stamp, pushVersion, firmware } = parseQuery(action, request.url ?? '');
      /** @type {RpcArgs} */
      const args = {
        ...binding, p_action: action, p_serial: serial,
        p_stamp: stamp, p_push_version: pushVersion, p_firmware: firmware,
      };
      /** @type {ProtocolError | undefined} */
      let invalidUpload;
      if (action === 'upload') {
        try {
          args.p_rows = parseAttendance(await readText(request, false));
        } catch (error) {
          if (!(error instanceof ProtocolError)) throw error;
          args.p_rejected = error.rejectedRows ?? 0;
          invalidUpload = error;
        }
      } else if (action === 'command') {
        validateCommandReply(await readText(request, true));
      } else if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0) > 0) {
        throw new ProtocolError(400, 'Unexpected request body');
      }

      const reply = await exchange(args, env);
      if (reply.result === 'forbidden') throw new ProtocolError(403, 'Device not authorized');
      if (reply.result === 'limited') {
        response.setHeader('Retry-After', reply.retryAfter ?? 60);
        throw new ProtocolError(429, 'Too many requests');
      }
      if (reply.result === 'invalid') throw invalidUpload ?? new ProtocolError(400, 'Invalid request');
      if (reply.result !== 'ok' || invalidUpload) throw new ProtocolError(503, 'Service unavailable');
      if (action === 'upload') {
        if (!Array.isArray(args.p_rows) || reply.count !== args.p_rows.length) {
          throw new ProtocolError(503, 'Service unavailable');
        }
        return send(response, 200, `OK: ${reply.count}`);
      }
      if (action === 'init') {
        const { pollingSeconds, stamp: committedStamp = null } = reply;
        if ((pollingSeconds !== 30 && pollingSeconds !== 60 && pollingSeconds !== 120)
          || (committedStamp !== null && !/^[0-9]{1,18}$/.test(committedStamp))) {
          throw new ProtocolError(503, 'Service unavailable');
        }
        return send(response, 200, deviceOptions(serial, pollingSeconds, committedStamp));
      }
      return send(response, 200, 'OK');
    } catch (error) {
      if (error instanceof ProtocolError) return send(response, error.status, error.message);
      if (!response.destroyed) return send(response, 503, 'Service unavailable');
    }
  };
}
