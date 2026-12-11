import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';

export async function verifyAttendanceRest(container, database, psql, verifyMore) {
  const name = `hr-attendance-rest-${process.pid}`;
  const login = `hr_attendance_rest_${process.pid}`;
  const password = randomBytes(24).toString('hex');
  const secret = randomBytes(32).toString('hex');
  const docker = (...args) => {
    const result = spawnSync('docker', args, { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr || result.error?.message || 'Local Docker command failed');
    return result.stdout.trim();
  };
  const jwt = (number, claims = {}) => {
    const encode = object => Buffer.from(JSON.stringify(object)).toString('base64url');
    const payload = {
      role: 'authenticated', sub: `90000000-0000-0000-0000-${String(number).padStart(12, '0')}`,
      exp: Math.floor(Date.now() / 1000) + 120, ...claims,
    };
    const data = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}`;
    return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
  };

  psql('postgres', `CREATE ROLE ${login} LOGIN NOINHERIT PASSWORD '${password}'; GRANT anon, authenticated, service_role TO ${login};`);
  try {
    docker('network', 'create', name);
    docker('network', 'connect', name, container);
    docker('run', '--detach', '--rm', '--name', name, '--network', name, '--publish', '127.0.0.1::3000',
      '--env', `PGRST_DB_URI=postgres://${login}:${password}@${container}:5432/${database}`,
      '--env', 'PGRST_DB_ANON_ROLE=anon', '--env', 'PGRST_DB_SCHEMAS=public',
      '--env', `PGRST_JWT_SECRET=${secret}`, 'postgrest/postgrest:v14.16');
    const binding = docker('port', name, '3000/tcp');
    assert.match(binding, /^127\.0\.0\.1:\d+$/);
    const request = (path, token, body, method = body ? 'POST' : 'GET') => fetch(`http://${binding}${path}`, {
      method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(4000),
      headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body && { 'Content-Type': 'application/json' }) },
    });
    const summary = '/time_tracking_summary?select=employee_id&year=eq.2026&month=eq.11';
    const rpc = '/rpc/update_time_tracking_summary';
    const payload = employeeId => ({ p_employee_id: employeeId, p_month: 11, p_year: 2026 });
    const rows = async (path, token) => {
      const result = await request(path, token);
      assert.equal(result.status, 200, path);
      return result.json();
    };
    const denied = async (path, token, body, method) => {
      const result = await request(path, token, body, method);
      assert.equal(result.status, token ? 403 : 401, path);
      assert.equal((await result.json()).code, '42501');
    };
    const refreshed = async (employeeId, token) => {
      const result = await request(rpc, token, payload(employeeId));
      assert.equal(result.status, 204, await result.text());
    };

    let listening = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      const response = await request(summary, jwt(1)).catch(() => null);
      if (response?.ok) { listening = true; break; }
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.ok(listening, 'Disposable PostgREST endpoint did not start');

    await denied(summary);
    await denied(rpc, undefined, payload('att-a'));
    await denied('/monthly_attendance_summary?select=employee_id');
    assert.deepEqual(await rows(summary, jwt(1)), [{ employee_id: 'att-a' }]);
    assert.deepEqual(await rows(`${summary}&employee_id=eq.att-outside`, jwt(1)), []);
    assert.deepEqual(await rows(`${summary}&employee_id=eq.att-a`, jwt(3)), [{ employee_id: 'att-a' }]);
    assert.deepEqual(await rows(`${summary}&employee_id=eq.att-outside`, jwt(3)), []);
    assert.deepEqual(await rows(`${summary}&employee_id=eq.att-outside`, jwt(11)), [{ employee_id: 'att-outside' }]);
    assert.deepEqual(await rows(summary, jwt(5)), []);
    assert.deepEqual(await rows(summary, jwt(12)), []);
    assert.deepEqual(await rows(summary, jwt(1, { is_anonymous: true })), []);
    assert.deepEqual(await rows(`${summary}&employee_id=eq.att-outside`, jwt(0, { role: 'service_role' })), [{ employee_id: 'att-outside' }]);
    assert.deepEqual(await rows('/monthly_attendance_summary?select=employee_id&year=eq.2026&month=eq.11&employee_id=eq.att-outside', jwt(1)), []);
    assert.deepEqual(await rows('/monthly_attendance_summary?select=employee_id&year=eq.2026&month=eq.11&employee_id=eq.att-outside', jwt(11)), [{ employee_id: 'att-outside' }]);
    const privateRpc = await request('/rpc/refresh_time_tracking_summary', jwt(1), payload('att-a'));
    assert.equal(privateRpc.status, 404);
    await denied(`${summary}&employee_id=eq.att-a`, jwt(1), { total_hours: 999 }, 'PATCH');
    await denied(rpc, jwt(1), payload('att-outside'));
    await denied(rpc, jwt(3), payload('att-outside'));
    await denied(rpc, jwt(5), payload('att-inactive'));
    await denied(rpc, jwt(12), payload('att-a'));
    await denied(rpc, jwt(1, { is_anonymous: true }), payload('att-a'));
    await refreshed('att-a', jwt(1));
    await refreshed('att-a', jwt(3));
    await refreshed('att-outside', jwt(11));
    await refreshed('att-outside', jwt(0, { role: 'service_role' }));
    console.log('25 local PostgREST checks passed for summary, legacy view, and RPC across HR roles');
    await verifyMore?.({ binding, jwt, request });
  } finally {
    for (const args of [['rm', '-f', name], ['network', 'disconnect', name, container], ['network', 'rm', name]]) {
      spawnSync('docker', args, { stdio: 'ignore' });
    }
    psql('postgres', `DROP ROLE ${login};`);
  }
}
