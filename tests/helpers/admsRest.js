import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { createAdmsLocalServer } from '../../scripts/adms-local.mjs';
import { sampleAttendance, simulate, simulatedDevice } from '../../scripts/adms-simulator.mjs';
import { MAX_BATCH_ROWS, MAX_BODY_BYTES } from '../../server/adms/protocol.js';

const digest = value => createHash('sha256').update(value).digest('hex');

const start = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
};

export async function verifyAdmsRest(db, psql, { binding, jwt, request }) {
  const service = jwt(0, { role: 'service_role', exp: Math.floor(Date.now() / 1000) + 600 });
  const token = randomBytes(32).toString('hex');
  const secondToken = randomBytes(32).toString('hex');
  const disabledToken = randomBytes(32).toString('hex');
  const revokedToken = randomBytes(32).toString('hex');
  const hrState = () => psql(db, `SELECT md5(jsonb_build_array(
    (SELECT jsonb_agg(t ORDER BY id) FROM public.time_entries t),
    (SELECT jsonb_agg(t ORDER BY employee_id,year,month) FROM public.time_tracking_summary t),
    (SELECT jsonb_agg(t ORDER BY id) FROM public.leave_requests t),
    (SELECT jsonb_agg(t ORDER BY id) FROM public.overtime_logs t),
    (SELECT jsonb_agg(t ORDER BY id) FROM public.performance_reviews t))::text);`);
  const before = hrState();
  psql(db, `INSERT INTO adms_private.devices
    (serial, name, customer_ref, site_ref, token_sha256, enabled, revoked_at, echo_attlog_stamp)
    VALUES
      ('SIM-001', 'Simulator 1', 'customer-a', 'site-a', '${digest(token)}', true, NULL, true),
      ('SIM-002', 'Simulator 2', 'customer-b', 'site-b', '${digest(secondToken)}', true, NULL, false),
      ('SIM-DISABLED', 'Disabled simulator', 'customer-a', 'site-a', '${digest(disabledToken)}', false, NULL, false),
      ('SIM-REVOKED', 'Revoked simulator', 'customer-a', 'site-a', '${digest(revokedToken)}', true, now(), false);
    INSERT INTO adms_private.devices (serial, name, customer_ref, site_ref, pilot_ip, enabled)
    VALUES ('PILOT', 'IP-bound device', 'customer-c', 'pilot', '192.0.2.10', true);`);

  assert.equal(psql(db, `SELECT bool_and(
    NOT has_schema_privilege(r.role, 'adms_private', 'USAGE')
    AND NOT has_table_privilege(r.role,'adms_private.attendance_events','SELECT,INSERT,UPDATE,DELETE')
    AND NOT has_table_privilege(r.role,'adms_private.devices','SELECT,UPDATE')
    AND NOT has_table_privilege(r.role,'adms_private.receipts','SELECT,INSERT'))
    FROM unnest(ARRAY['anon','authenticated','service_role']) AS r(role);`), 't');
  for (const role of ['anon', 'authenticated']) {
    const denied = await request('/rpc/adms_exchange', role === 'anon' ? undefined : jwt(1), {
      p_action: 'poll', p_serial: 'SIM-001', p_token_hash: digest(token),
    });
    assert.equal(denied.status, role === 'anon' ? 401 : 403);
    assert.equal((await denied.json()).code, '42501');
  }
  const privateRead = await fetch(`http://${binding}/attendance_events`, {
    headers: { Authorization: `Bearer ${service}`, 'Accept-Profile': 'adms_private' },
  });
  assert.equal(privateRead.status, 406);
  await privateRead.body?.cancel();
  const ipRequest = (serial, source) => request('/rpc/adms_exchange', service, {
    p_action: 'poll', p_serial: serial, p_source: source,
  }).then(response => response.json());
  assert.deepEqual(await ipRequest('PILOT', '192.0.2.10'), { result: 'ok' });
  assert.deepEqual(await ipRequest('PILOT', '192.0.2.11'), { result: 'forbidden' });
  assert.deepEqual(await ipRequest('SIM-002', '192.0.2.10'), { result: 'forbidden' });
  assert.throws(() => psql(db, `INSERT INTO adms_private.devices (serial,name,customer_ref,site_ref,pilot_ip)
    VALUES ('PILOT-IP-DUP','Same egress','customer-c','pilot','192.0.2.10');`), /duplicate key/);

  // Local Supabase normally strips /rest/v1 at its gateway. Use the same wire
  // contract against the disposable PostgREST instance in this suite.
  let outage = false;
  let upstreamRequests = 0;
  let upstreamBytes = 0;
  const gateway = createServer((req, res) => {
    assert.equal(req.url, '/rest/v1/rpc/adms_exchange');
    if (outage) return res.writeHead(503).end();
    upstreamRequests++;
    const upstream = httpRequest(`http://${binding}/rpc/adms_exchange`, { method: req.method, headers: req.headers }, remote => {
      res.writeHead(remote.statusCode, remote.headers);
      remote.on('data', bytes => { upstreamBytes += bytes.length; });
      remote.pipe(res);
    });
    upstream.on('error', () => res.writeHead(503).end());
    req.pipe(upstream);
  });
  const http = createAdmsLocalServer();
  const overrides = { ADMS_MODE: 'local', ADMS_SUPABASE_SERVER_KEY: service, ADMS_SUPABASE_URL: await start(gateway) };
  const previousEnv = Object.fromEntries([...Object.keys(overrides), 'VERCEL_ENV', 'VERCEL_TARGET_ENV', 'VERCEL']
    .map(key => [key, process.env[key]]));
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  delete process.env.VERCEL;
  Object.assign(process.env, overrides);
  try {
    const url = await start(http);
    const device = simulatedDevice({ url, serial: 'SIM-001', token });
    const secondDevice = simulatedDevice({ url, serial: 'SIM-002', token: secondToken });
    const other = (serial, credential = token) => simulatedDevice({ url, serial, token: credential });
    const count = () => Number(psql(db, 'SELECT count(*) FROM adms_private.attendance_events;'));
    const stamp = () => psql(db, "SELECT committed_stamp FROM adms_private.devices WHERE serial='SIM-001';");
    const expect = async (response, status, body) => {
      assert.equal(response.status, status);
      const result = await response.text();
      if (body) assert.equal(result, body);
    };

    const simulation = await simulate(device, sampleAttendance, { wrongDevice: other('SIM-001', secondToken), secondDevice });
    assert.equal(simulation.length, 14);
    assert.equal(count(), 4);
    assert.equal(stamp(), '20');
    assert.equal(psql(db, `SELECT count(*) FROM adms_private.receipts
      WHERE retry_of_id IS NOT NULL AND outcome='committed' AND duplicate_count=3;`), '3');
    const stored = JSON.parse(psql(db, `SELECT jsonb_agg(jsonb_build_array(e.employee_pin,e.device_timestamp,
        e.occurred_at AT TIME ZONE 'UTC',e.raw_row,e.punch_status,e.verification_method,e.work_code) ORDER BY e.occurred_at)
      FROM adms_private.attendance_events e JOIN adms_private.devices d ON d.id=e.device_id
      WHERE d.serial='SIM-001';`));
    assert.deepEqual(stored, [
      ['90000001', '2026-12-07 23:59:59', '2026-12-07T16:59:59', sampleAttendance[2], 1, 15, null],
      ['0002', '2026-12-08 08:05:12', '2026-12-08T01:05:12', sampleAttendance[1], 0, 1, '0'],
      ['0001', '2026-12-09 08:01:35', '2026-12-09T01:01:35', sampleAttendance[0], 0, 1, '0'],
    ]);
    await expect(await device.upload(sampleAttendance[0], { stamp: '99999' }), 200, 'OK: 1');
    assert.equal(stamp(), '20');
    const handshake = await device.send('cdata', { query: { options: 'all' } });
    assert.match(await handshake.text(), /\nATTLOGStamp=20\n/);
    const secondInit = await secondDevice.send('cdata', { query: { options: 'all' } });
    assert.match(await secondInit.text(), /\nATTLOGStamp=None\n/);

    const early = '0003\t2025-12-08 12:00:00\t0\t1\t0';
    const sameSecond = early.replace(/\t0$/, '\t1');
    const future = '0003\t2070-01-01 00:00:00\t0\t1\t9';
    const successes = await Promise.all([device.upload(early), device.upload(early)]);
    for (const success of successes) await expect(success, 200, 'OK: 1');
    assert.equal(count(), 5);
    await expect(await device.upload(`${sameSecond}\n${future}\n`, { stamp: '19' }), 200, 'OK: 2');
    assert.equal(count(), 7);
    assert.equal(stamp(), '20');
    assert.equal(psql(db, "SELECT count(*) FROM adms_private.attendance_events WHERE ingestion_status='clock_ahead' AND device_timestamp='2070-01-01 00:00:00';"), '1');

    // A valid row in the same invalid batch is never acknowledged or inserted.
    const pending = '0200\t2026-10-01 08:00:00\t23\t31';
    await expect(await device.upload(`${pending}\n0012\t2026-02-30 12:00:00\t0\t1`, { stamp: '500' }), 400);
    assert.equal(count(), 7);
    assert.equal(stamp(), '20');
    assert.equal(psql(db, "SELECT count(*) FROM adms_private.receipts WHERE outcome='rejected' AND rejected_count=2;"), '1');
    psql(db, `CREATE FUNCTION adms_private.test_failure() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
      IF NEW.employee_pin='0201' THEN RAISE EXCEPTION 'injected test failure'; END IF; RETURN NEW; END;$$;
      CREATE TRIGGER adms_test_failure BEFORE INSERT ON adms_private.attendance_events
      FOR EACH ROW EXECUTE FUNCTION adms_private.test_failure();`);
    const failureBatch = `${pending}\n0201\t2026-10-01 12:00:00\t1\t1`;
    await expect(await device.upload(failureBatch, { stamp: '500' }), 503, 'Service unavailable');
    assert.equal(count(), 7);
    assert.equal(stamp(), '20');
    assert.equal(psql(db, "SELECT count(*) FROM adms_private.receipts WHERE outcome='failed' AND failure_code='P0001';"), '1');
    psql(db, 'DROP TRIGGER adms_test_failure ON adms_private.attendance_events; DROP FUNCTION adms_private.test_failure();');
    outage = true;
    await expect(await device.upload(failureBatch, { stamp: '500' }), 503, 'Service unavailable');
    outage = false;
    assert.equal(count(), 7);
    await expect(await device.upload(failureBatch, { stamp: '500' }), 200, 'OK: 2');
    assert.equal(count(), 9);
    assert.equal(stamp(), '500');
    assert.equal(psql(db, `SELECT count(*) FROM adms_private.receipts r JOIN adms_private.receipts f ON f.id=r.retry_of_id
      WHERE f.outcome='failed' AND r.outcome='committed' AND r.accepted_count=2;`), '1');

    for (const [serial, credential] of [
      ['SIM-UNKNOWN', token], ['SIM-DISABLED', disabledToken], ['SIM-REVOKED', revokedToken],
      ['SIM-002', token], ['PILOT', token],
    ]) {
      await expect(await other(serial, credential).upload(pending), 403, 'Device not authorized');
    }
    // Revoke a known, previously active credential and then reuse that credential.
    psql(db, "UPDATE adms_private.devices SET revoked_at=now() WHERE serial='SIM-002';");
    await expect(await secondDevice.upload(pending), 403);
    await expect(await device.upload('not biometric data', { table: 'ATTPHOTO' }), 400, 'Unsupported upload table');
    await expect(await device.upload('not biometric data', { table: 'BIODATA' }), 400, 'Unsupported upload table');
    await expect(await device.upload('FP PIN=123\tTMP=sample'), 400);
    await expect(await device.upload('{"record":1}', { type: 'application/json' }), 415);
    await expect(await device.upload(Buffer.from([0xc0, 0x80])), 400, 'Invalid UTF-8');
    await expect(await device.upload(Buffer.alloc(MAX_BODY_BYTES + 1)), 413);
    await expect(await device.upload(Array(MAX_BATCH_ROWS + 1).fill(pending).join('\n')), 413);
    await expect(await device.send('cdata', { method: 'PUT' }), 405);
    const headers = { 'X-ADMS-Token': token };
    for (const route of ['cdata?SN=SIM-001&SN=SIM-002&options=all', 'cdata?SN=%C0&options=all', 'ping?SN=SIM-001&bogus=x']) {
      await expect(await fetch(`${url}/iclock/${route}`, { headers }), 400);
    }
    await expect(await fetch(`${url}/iclock/fdata`, { headers }), 404);
    await expect(await device.send('devicecmd', { method: 'POST', body: 'ID=123&Return=0&CMD=DATA&tmp=anything' }), 400);
    await expect(await device.send('getrequest', { query: { INFO: 'Ver 2.2.14,0,0,0,192.0.2.1' } }), 200, 'OK');
    assert.equal(psql(db, "SELECT push_version || '|' || firmware_version FROM adms_private.devices WHERE serial='SIM-001';"), '2.2.14|Ver 2.2.14');
    assert.equal(psql(db, `SELECT last_successful_upload_at >= last_seen_at FROM adms_private.devices WHERE serial='SIM-001';`), 't');

    psql(db, "UPDATE adms_private.devices SET last_seen_at = now() - interval '1 minute' WHERE serial='SIM-001';");
    const seen = () => psql(db, "SELECT last_seen_at FROM adms_private.devices WHERE serial='SIM-001';");
    const recentSeen = seen();
    await expect(await device.send('getrequest'), 200, 'OK');
    assert.equal(seen(), recentSeen);

    const nextToken = randomBytes(32).toString('hex');
    psql(db, `UPDATE adms_private.devices SET token_sha256='${digest(nextToken)}' WHERE serial='SIM-001';`);
    const rotated = other('SIM-001', nextToken);
    await expect(await device.send('getrequest'), 403);
    await expect(await rotated.send('getrequest'), 200, 'OK');

    const pollWrites = JSON.parse(psql(db, `BEGIN;
      SET LOCAL ROLE service_role;
      SELECT public.adms_exchange('poll','SIM-001',p_token_hash=>'${digest(nextToken)}');
      RESET ROLE;
      SELECT jsonb_object_agg(relname, jsonb_build_array(n_tup_ins,n_tup_upd,n_tup_del))
      FROM pg_stat_xact_user_tables WHERE schemaname='adms_private';
      ROLLBACK;`).split('\n').at(-1));
    assert.deepEqual(pollWrites, { attendance_events: [0, 0, 0], devices: [0, 1, 0], receipts: [0, 0, 0] });
    const requestsBefore = upstreamRequests;
    const bytesBefore = upstreamBytes;
    const pollLatency = [];
    for (let index = 0; index < 24; index++) {
      const startedAt = performance.now();
      await expect(await rotated.send('getrequest'), 200, 'OK');
      pollLatency.push(performance.now() - startedAt);
    }
    pollLatency.sort((a, b) => a - b);
    assert.equal(upstreamRequests - requestsBefore, pollLatency.length);
    assert.equal(seen(), recentSeen);
    const p95 = pollLatency[Math.ceil(pollLatency.length * 0.95) - 1];
    console.log(`ADMS poll sample ${pollLatency.length}: 1 RPC and 1 device row update per poll, ${(upstreamBytes - bytesBefore) / pollLatency.length} B RPC body, p50=${pollLatency[11].toFixed(1)} ms, p95=${p95.toFixed(1)} ms (loopback)`);

    const rpcSignature = 'public.adms_exchange(text,text,inet,text,text,text,bigint,text[],integer)';
    psql(db, `REVOKE EXECUTE ON FUNCTION ${rpcSignature} FROM service_role;`);
    try {
      await expect(await rotated.upload(pending), 503, 'Service unavailable');
      assert.equal(count(), 9);
      assert.equal(stamp(), '500');
    } finally {
      psql(db, `GRANT EXECUTE ON FUNCTION ${rpcSignature} TO service_role;`);
    }
    await expect(await rotated.upload(pending), 200, 'OK: 1');
    assert.equal(count(), 9);
    process.env.ADMS_MODE = 'off';
    await expect(await rotated.upload(pending), 404);
    process.env.ADMS_MODE = 'local';

    // Prime a test device just below the shared limit. The remaining requests contend in PostgreSQL.
    const intoMinute = Date.now() % 60_000;
    if (intoMinute > 57_000) await sleep(60_100 - intoMinute);
    psql(db, "UPDATE adms_private.devices SET rate_minute=date_trunc('minute',now()), rate_count=119 WHERE serial='SIM-001';");
    const flood = await Promise.all(Array.from({ length: 8 }, () => rotated.send('getrequest')));
    assert.equal(flood.filter(response => response.status === 200).length, 1);
    assert.equal(flood.filter(response => response.status === 429 && response.headers.has('retry-after')).length, 7);
    await Promise.all(flood.map(response => response.body?.cancel()));

    process.env.VERCEL_ENV = 'production';
    await expect(await rotated.upload(pending), 404);
    await expect(await fetch(`${url}/api/adms/cdata?SN=SIM-001&options=all`, { headers }), 404);
    assert.equal(count(), 9);
    assert.equal(hrState(), before);
    console.log(`${simulation.length} ADMS simulator steps passed against HTTP and PostgREST`);
    console.log('ADMS storage, authorization, duplicate concurrency, checkpoint, transaction rollback, rate limit and HR isolation verified');
    console.log('ADMS token rotation, unique IP binding, emergency RPC revocation and feature disable verified');
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await Promise.all([http, gateway].map(server => new Promise(resolve => server.close(resolve))));
  }
}
