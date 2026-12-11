import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { deviceOptions, parseAttendance, parseQuery, ProtocolError, readText, validateCommandReply } from '../server/adms/protocol.js';
import { admsHandler } from '../server/adms/handler.js';
import { simulatedDevice, simulatorOrigin } from '../scripts/adms-simulator.mjs';

test('ADMS handshake enables ATTLOG and advertises retries, timezone and idle polling', () => {
  const version = parseQuery('init', '/iclock/cdata?SN=SERIAL01&options=all&pushver=2.2.14&language=83&pushcommkey=0');
  assert.deepEqual(version, { serial: 'SERIAL01', pushVersion: '2.2.14', firmware: undefined, stamp: undefined });
  const wire = deviceOptions(version.serial, 60, null).split('\n');
  assert.equal(wire[0], 'GET OPTION FROM: SERIAL01');
  assert.equal(wire.filter(line => line.startsWith('TransFlag=')).join(), 'TransFlag=TransData AttLog');
  for (const setting of ['Delay=60', 'ErrorDelay=60', 'TimeZone=7', 'Realtime=1', 'ATTLOGStamp=None']) {
    assert.ok(wire.includes(setting), setting);
  }
  assert.match(deviceOptions(version.serial, 120, '9007199254740993'), /\nATTLOGStamp=9007199254740993\n/);
});

test('ATTLOG validates date boundaries and preserves tab fields and leading zeroes', () => {
  const a = '0007\t2024-02-29 00:00:00\t-1\t604\t007\t0\t-2';
  const b = '0010\t2026-01-01 00:00:00\t1\t9\t';
  assert.deepEqual(parseAttendance(`${a}\r\n${b}\n`), [a, b]);
  for (const invalid of [a.replace('2024', '2025'), a.replace('00:00:00', '24:00:00'), a.replace('2024', '0000'),
    `${a}\t0`, `${a}\r`, `${a}\n\n`, a.replace('007\t0', 'payload\t0')]) {
    assert.throws(() => parseAttendance(invalid), ProtocolError);
  }
  assert.equal(parseAttendance(Array(500).fill(a).join('\n')).length, 500);
  assert.throws(() => parseAttendance(Array(501).fill(a).join('\n')), { status: 413 });
});

test('ADMS validates strict query keys, encodings and integer stamps', () => {
  assert.equal(parseQuery('upload', '/api/adms/cdata?table=ATTLOG&SN=S&Stamp=9007199254740993').stamp, '9007199254740993');
  assert.equal(parseQuery('poll', '/iclock/getrequest?SN=S&INFO=Ver%202.2.14,0,1').firmware, 'Ver 2.2.14');
  for (const input of ['SN=S&table=ATTLOG&Stamp=-1', 'SN=S&table=ATTLOG&Stamp=1e5', 'SN=S&table=ATTLOG&Stamp=1234567890123456789',
    'SN=S&SN=T&table=ATTLOG', 'SN=S%00&table=ATTLOG', 'SN=%ZZ&table=ATTLOG', 'SN=S&table=OPTIONS', 'SN=S&table=ATTLOG&options=all']) {
    assert.throws(() => parseQuery('upload', `/iclock/cdata?${input}`), { status: 400 });
  }
});

test('ADMS accepts command result rows and rejects mixed metadata or payloads', () => {
  validateCommandReply('ID=info8487&Return=0&CMD=DATA\r\nID=4711&Return=-1&CMD=SET%20OPTION');
  for (const input of ['ID=x&Return=NaN&CMD=DATA', 'ID=x&ID=y&Return=0&CMD=DATA',
    'ID=x&Return=0&CMD=INFO\nphoto=ignored', 'ID=x&Return=0&CMD=DATA&template=ignored']) {
    assert.throws(() => validateCommandReply(input), { status: 400 });
  }
});

test('ADMS body reader applies the byte limit to chunked requests and decodes UTF-8 strictly', async () => {
  const body = (chunks, headers = {}) => Object.assign(Readable.from(chunks), { headers });
  assert.equal(await readText(body([Buffer.from([0xef]), Buffer.from([0xbb, 0xbf, 0x30])]), false), '0');
  await assert.rejects(readText(body([Buffer.from([0xed, 0xa0, 0x80])]), false), { status: 400 });
  await assert.rejects(readText(body([Buffer.alloc(65_536), Buffer.from('a')]), false), { status: 413 });
  await assert.rejects(readText(body([], { 'content-type': 'text/plain; charset=gbk' }), false), { status: 415 });
  await assert.rejects(readText(body([], { 'content-type': 'application/json' }), false), { status: 415 });
});

test('Pilot accepts only its HTTPS preview host and trusts only the Vercel IP header', async t => {
  const env = {
    ADMS_MODE: 'pilot', VERCEL: '1', VERCEL_ENV: 'preview', ADMS_PILOT_HOST: 'adms-pilot.example.test',
    ADMS_PILOT_IPS: '192.0.2.10', ADMS_SUPABASE_URL: 'https://pilot-fixture.supabase.co',
    ADMS_SUPABASE_SERVER_KEY: 'sb_secret_test_only',
  };
  const headers = { host: env.ADMS_PILOT_HOST, 'x-forwarded-proto': 'https', 'x-vercel-forwarded-for': '192.0.2.10' };
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.href, 'https://pilot-fixture.supabase.co/rest/v1/rpc/adms_exchange');
    assert.equal(options.headers.apikey, 'sb_secret_test_only');
    assert.deepEqual(JSON.parse(options.body), { p_action: 'poll', p_serial: 'DEVICE', p_source: '192.0.2.10' });
    return Response.json({ result: 'ok' });
  });
  const call = async (headerOverrides, envOverrides) => {
    const request = { method: 'GET', url: '/iclock/getrequest?SN=DEVICE', headers: { ...headers, ...headerOverrides } };
    const response = { writeHead: status => { response.status = status; }, end: body => { response.body = body; } };
    await admsHandler({ GET: 'poll' }, { ...env, ...envOverrides })(request, response);
    return [response.status, response.body];
  };
  assert.deepEqual(await call(), [200, 'OK']);
  assert.equal((await call({ 'x-vercel-forwarded-for': '192.0.2.11', 'x-forwarded-for': '192.0.2.10' }))[0], 403);
  assert.equal((await call({ 'x-vercel-forwarded-for': '192.0.2.10, 192.0.2.11' }))[0], 403);
  assert.equal((await call({ 'x-forwarded-proto': 'http' }))[0], 403);
  assert.equal((await call({ host: 'other.example.test' }))[0], 404);
  assert.equal((await call({}, { VERCEL_ENV: 'production' }))[0], 404);
  assert.equal((await call({}, { VERCEL_TARGET_ENV: 'production' }))[0], 404);
  assert.equal((await call({}, { ADMS_SUPABASE_URL: 'https://idkfmgdfzcsydrqnjcla.supabase.co' }))[0], 503);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test('ADMS simulator disallows production and requires explicit authorization for remote tests', () => {
  assert.equal(simulatorOrigin('http://127.0.0.1:4198'), 'http://127.0.0.1:4198');
  assert.equal(simulatorOrigin('https://pilot.example.test', 'https://pilot.example.test'), 'https://pilot.example.test');
  assert.throws(() => simulatorOrigin('https://pilot.example.test'));
  assert.throws(() => simulatorOrigin('https://hr.icue.vn', 'https://hr.icue.vn'));
  assert.throws(() => simulatorOrigin('https://hr-software-virid.vercel.app', 'https://hr-software-virid.vercel.app'));
  assert.throws(() => simulatorOrigin('https://hr-software-git-main-jltc3111s-projects.vercel.app', 'https://hr-software-git-main-jltc3111s-projects.vercel.app'));
  assert.throws(() => simulatorOrigin('http://pilot.example.test', 'http://pilot.example.test'));
  assert.throws(() => simulatedDevice({ url: 'https://pilot.example.test', testOrigin: 'https://pilot.example.test',
    serial: 'SIM-001', token: 'f'.repeat(64) }), /limited to loopback/);
});
