import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { MAX_BODY_BYTES, parseAttendance } from '../server/adms/protocol.js';

const productionHosts = new Set([
  'hr.icue.vn',
  'hr-software-virid.vercel.app',
  'hr-software-jltc3111s-projects.vercel.app',
  'hr-software-git-main-jltc3111s-projects.vercel.app',
]);
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function simulatorOrigin(value, testOrigin) {
  const url = new URL(value);
  const host = url.hostname.replace(/\.$/, '');
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || productionHosts.has(host)) {
    throw new Error('Use a loopback origin or an explicitly approved test origin');
  }
  if (['http:', 'https:'].includes(url.protocol) && loopbackHosts.has(host)) {
    return url.origin;
  }
  if (url.protocol !== 'https:' || testOrigin !== url.origin) {
    throw new Error('Remote simulation requires the exact HTTPS origin in ADMS_SIM_TEST_ORIGIN');
  }
  return url.origin;
}

export function simulatedDevice({ url, serial, token, testOrigin }) {
  const origin = simulatorOrigin(url, testOrigin);
  if (token && !loopbackHosts.has(new URL(origin).hostname.replace(/\.$/, ''))) {
    throw new Error('Use IP binding for a hosted pilot. Simulator tokens are limited to loopback.');
  }
  const send = (path, { query = {}, method = 'GET', body, type, headers } = {}) => {
    const target = new URL(`/iclock/${path}`, origin);
    target.search = new URLSearchParams({ SN: serial, ...query }).toString();
    return fetch(target, {
      method, body, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { ...(token && { 'X-ADMS-Token': token }), ...(type && { 'Content-Type': type }), ...headers },
    });
  };
  const upload = (body, { table = 'ATTLOG', stamp, type = 'text/plain', headers } = {}) => send('cdata', {
    method: 'POST', query: { table, ...(stamp !== undefined && { Stamp: stamp }) }, body, type, headers,
  });
  return { send, upload };
}

export async function simulate(device, records, { polls = 1, intervalSeconds = 60, wrongDevice, secondDevice } = {}) {
  assert.ok(records.length >= 2, 'Supply at least two attendance rows');
  const steps = [];
  const expect = async (label, request, expected, status = 200) => {
    const response = await request;
    const body = await response.text();
    assert.equal(response.status, status, label);
    assert.match(response.headers.get('content-type') ?? '', /^text\/plain/i, label);
    if (typeof expected === 'string') assert.equal(body, expected, label);
    else assert.match(body, expected, label);
    steps.push(label);
  };
  const init = () => device.send('cdata', { query: { options: 'all', pushver: '2.2.14' } });
  await expect('Initialization', init(), /^GET OPTION FROM: /);
  for (let poll = 0; poll < polls; poll++) {
    if (poll > 0) await sleep(intervalSeconds * 1000);
    await expect(`Idle poll ${poll + 1}`, device.send('getrequest'), 'OK');
  }
  await expect('Heartbeat', device.send('ping'), 'OK');
  await expect('Command reply', device.send('devicecmd', {
    method: 'POST', body: 'ID=sim1&Return=0&CMD=DATA', type: 'text/plain',
  }), 'OK');
  await expect('Single attendance (PIN with leading zeroes)', device.upload(records[0]), 'OK: 1');
  // The client comes back online with records queued in reverse order.
  const backlog = [...records].reverse().join('\r\n');
  const unobserved = await device.upload(backlog, { stamp: '20' });
  await unobserved.body?.cancel();
  assert.equal(unobserved.status, 200, 'Original upload must commit before simulating the lost ACK');
  await expect('Retry after lost acknowledgement', device.upload(backlog, { stamp: '20' }), `OK: ${records.length}`);
  await Promise.all([
    expect('Concurrent duplicate 1', device.upload(backlog), `OK: ${records.length}`),
    expect('Concurrent duplicate 2', device.upload(backlog), `OK: ${records.length}`),
  ]);
  await expect('Device reboot and reinitialization', init(), /^GET OPTION FROM: /);
  await expect('Invalid attendance row', device.upload('invalid'), 'Invalid attendance row', 400);
  await expect('Unsupported biometric table', device.upload('synthetic rejection probe', { table: 'BIODATA' }), 'Unsupported upload table', 400);
  await expect('Oversized request', device.upload('x'.repeat(MAX_BODY_BYTES + 1)), 'Payload too large', 413);
  if (wrongDevice) await expect('Invalid credential', wrongDevice.upload(records[0]), 'Device not authorized', 403);
  if (secondDevice) {
    await expect('Second device with the same employee PIN', secondDevice.upload(records[0]), 'OK: 1');
  }
  return steps;
}

export const sampleAttendance = [
  '0001\t2026-12-09 08:01:35\t0\t1\t0',
  '0002\t2026-12-08 08:05:12\t0\t1\t0\t0\t0',
  '90000001\t2026-12-07 23:59:59\t1\t15',
];

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const url = env.ADMS_SIM_URL ?? 'http://127.0.0.1:4198';
  const testOrigin = env.ADMS_SIM_TEST_ORIGIN;
  const serial = env.ADMS_SIM_SERIAL ?? 'SIM-001';
  const device = simulatedDevice({ url, testOrigin, serial, token: env.ADMS_SIM_TOKEN });
  const wrongDevice = env.ADMS_SIM_TOKEN && simulatedDevice({ url, testOrigin, serial, token: 'f'.repeat(64) });
  const secondDevice = env.ADMS_SIM_SECOND_SERIAL && simulatedDevice({
    url, testOrigin, serial: env.ADMS_SIM_SECOND_SERIAL, token: env.ADMS_SIM_SECOND_TOKEN,
  });
  const polls = Number(env.ADMS_SIM_POLLS ?? 1);
  const intervalSeconds = Number(env.ADMS_SIM_POLL_SECONDS ?? 60);
  if (!Number.isInteger(polls) || polls < 1 || ![30, 60, 120].includes(intervalSeconds)) {
    throw new Error('Use at least one poll and a 30, 60 or 120 second interval');
  }
  const records = env.ADMS_SIM_RECORDS_FILE
    ? parseAttendance(await readFile(env.ADMS_SIM_RECORDS_FILE, 'utf8')) : sampleAttendance;
  if (env.ADMS_SIM_EXPECT_STATUS) {
    const expected = Number(env.ADMS_SIM_EXPECT_STATUS);
    assert.ok([403, 429, 503].includes(expected), 'Use 403, 429 or 503 for a negative upload probe');
    assert.ok(records.length, 'Supply at least one attendance row');
    const reply = await device.upload(records[0]);
    await reply.body?.cancel();
    assert.equal(reply.status, expected, 'Negative upload probe');
    if (expected === 429) assert.ok(reply.headers.has('retry-after'), 'Expected Retry-After for a rate-limited upload');
    console.log(`OK negative upload probe, HTTP ${expected}, ${reply.headers.get('content-type') ?? 'no media type'}`);
  } else {
    for (const step of await simulate(device, records, { polls, intervalSeconds, wrongDevice, secondDevice })) {
      console.log(`OK ${step}`);
    }
  }
}
