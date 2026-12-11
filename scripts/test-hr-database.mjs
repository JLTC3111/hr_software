import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import process from 'node:process';
import { verifyAttendanceRest } from '../tests/helpers/attendanceRest.js';
import { verifyAdmsRest } from '../tests/helpers/admsRest.js';
import { summarizeAttendance } from '../src/utils/attendanceRules.js';

// This runner can only target the disposable local audit container. It never
// reads .env, a linked Supabase project, or a production connection string.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const container = 'hr-audit-postgres-20260922';
const database = `hr_regression_${process.pid}`;
const psql = (db, sql) => {
  const result = spawnSync('docker', ['exec', '-i', container, 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', db], {
    input: sql, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(result.stderr || result.error?.message || result.stdout);
  return result.stdout.trim();
};

let created = false;
let productionCreated = false;
const productionDatabase = `${database}_production`;
let forwardCreated = false;
const forwardDatabase = `${database}_forward`;
const attendanceMigration = '20260925093907_exclude_approved_leave_from_worked_days.sql';
const timeClockReadMigration = '20260926130934_optimize_time_clock_read_policy.sql';
const bulkAttendanceMigration = '20261118153302_enforce_bulk_attendance_eligibility.sql';
const securityForward = '20261208040028_restrict_time_tracking_summary_access.sql';
const leaveForward = '20261208040151_repair_approved_leave_transactions.sql';
const admsMigration = '20261209031148_adms_raw_ingestion.sql';
const sqlFile = file => readFileSync(path.join(root, file), 'utf8');
const applyMigration = (db, file) => psql(db, `BEGIN;\n${sqlFile(`supabase/migrations/${file}`)}\nCOMMIT;`);
const readOnly = (db, file) => JSON.parse(psql(db, `BEGIN READ ONLY;\n${sqlFile(file)}\nCOMMIT;`));
const releaseCatalog = db => readOnly(db, 'supabase/maintenance/verify_hr_adms_catalog.sql');
const replayAttendance = db => applyMigration(db, attendanceMigration);
const summaryFingerprint = db => psql(db, `SELECT jsonb_agg(to_jsonb(s)-'updated_at' ORDER BY employee_id,year,month) FROM public.time_tracking_summary s;`);
const runAttendanceCases = db => {
  console.log(psql(db, sqlFile('tests/database/attendance-regressions.sql')));
  const before = summaryFingerprint(db);
  const rows = psql(db, 'SELECT jsonb_agg(t ORDER BY id) FROM public.time_entries t;');
  replayAttendance(db);
  if (summaryFingerprint(db) !== before || psql(db, 'SELECT jsonb_agg(t ORDER BY id) FROM public.time_entries t;') !== rows) {
    throw new Error('Attendance migration replay changed attendance or summary values');
  }
  console.log('Verified accidental replay preserves rows and calculated values');
  const migration = sqlFile(`supabase/migrations/${attendanceMigration}`);
  psql(db, `BEGIN;\n${migration}\n${migration}\nCOMMIT;`);
  if (summaryFingerprint(db) !== before || psql(db, 'SELECT jsonb_agg(t ORDER BY id) FROM public.time_entries t;') !== rows) {
    throw new Error('Repeated migration within one transaction changed data');
  }
  console.log('Verified two replays in one transaction preserve rows and calculated values');
};
const concurrentSession = db => {
  const child = spawn('docker', ['exec', '-i', container, 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', db]);
  let output = '', errors = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { errors += data; });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve(output) : reject(new Error(errors)));
  });
  return { child, done, output: () => output };
};
const waitFor = async predicate => {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Concurrent database test timed out');
    await new Promise(resolve => setTimeout(resolve, 40));
  }
};
const runConcurrencyCases = async (db, throughBulkRpc = false) => {
  const auth = `SET SESSION AUTHORIZATION authenticator; SET ROLE authenticated;
    SET request.jwt.claims='{"role":"authenticated","sub":"90000000-0000-0000-0000-000000000003"}';`;
  for (const [index, approvalFirst] of [false, true].entries()) {
    const date = `2029-10-0${index + 1}`;
    const fill = throughBulkRpc
      ? `SELECT jsonb_array_length(public.create_bulk_time_entries('[{"employee_id":"att-b","date":"${date}","clock_in":"09:00","clock_out":"17:00","hours":8,"hour_type":"regular","status":"approved","notes":"Standard hours filled by admin: race"}]') -> 'data');`
      : `WITH inserted AS (INSERT INTO public.time_entries(employee_id,date,clock_in,clock_out,hours,hour_type,status,notes)
        VALUES('att-b','${date}','09:00','17:00',8,'regular','approved','Standard hours filled by admin: race') RETURNING id) SELECT count(*) FROM inserted;`;
    const approve = `INSERT INTO public.leave_requests(employee_id,leave_type,start_date,end_date,status,reason)
      VALUES('att-b','annual','${date}','${date}','approved','race');`;
    const first = concurrentSession(db), second = concurrentSession(db);
    try {
      first.child.stdin.write(`${auth} BEGIN; SET LOCAL statement_timeout='15s'; ${approvalFirst ? approve : fill} SELECT 'READY';\n`);
      await waitFor(() => first.output().includes('READY'));
      second.child.stdin.end(`${auth} SET statement_timeout='15s'; SET application_name='attendance_race_waiter'; ${approvalFirst ? fill : approve}\n`);
      await waitFor(() => psql(db, `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND application_name='attendance_race_waiter' AND wait_event='advisory');`) === 't');
      first.child.stdin.end('COMMIT;\n');
      const [, result] = await Promise.all([first.done, second.done]);
      if (approvalFirst && result.trim() !== '0') throw new Error('Guard reported a skipped row as inserted');
      psql(db, `SELECT attendance_audit.assert(
        NOT EXISTS(SELECT 1 FROM public.time_entries WHERE employee_id='att-b' AND date='${date}')
        AND (SELECT leave_days=${index + 1} AND total_hours=0 AND days_worked=0 FROM public.time_tracking_summary WHERE employee_id='att-b' AND year=2029 AND month=10),
        'DB${41 + index} ${approvalFirst ? 'approval then fill' : 'fill then approval'} concurrency closes at READ COMMITTED');`);
    } finally {
      first.child.stdin.end(); second.child.stdin.end();
      await Promise.allSettled([first.done, second.done]);
    }
  }
  console.log(`2 two-session READ COMMITTED race cases passed (${throughBulkRpc ? 'bulk RPC' : 'table writes'})`);
};
const runBulkAttendanceCases = async db => {
  console.log(psql(db, sqlFile('tests/database/bulk-attendance.sql')));
  const auth = `SET SESSION AUTHORIZATION authenticator; SET ROLE authenticated;
    SET request.jwt.claims='{"role":"authenticated","sub":"90000000-0000-0000-0000-000000000006"}';`;
  const day = psql(db, "SELECT (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;");
  const statusChange = concurrentSession(db), bulkWrite = concurrentSession(db);
  try {
    statusChange.child.stdin.write(`${auth} BEGIN; SET LOCAL statement_timeout='15s';
      UPDATE public.employees SET status='Inactive' WHERE id='bulk-race'; SELECT 'READY';\n`);
    await waitFor(() => statusChange.output().includes('READY'));
    bulkWrite.child.stdin.end(`${auth} SET statement_timeout='15s'; SET application_name='bulk_status_waiter';
      SELECT public.create_bulk_time_entries(jsonb_build_array(
        attendance_audit.bulk_entry('bulk-race', date '${day}'),
        attendance_audit.bulk_entry('bulk-race', date '${day}' - 1)
      ));\n`);
    await waitFor(() => psql(db, `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
      AND application_name='bulk_status_waiter' AND cardinality(pg_blocking_pids(pid))>0);`) === 't');
    statusChange.child.stdin.end('COMMIT;\n');
    const [, output] = await Promise.all([statusChange.done, bulkWrite.done]);
    const result = JSON.parse(output);
    if (result.data.length !== 1 || result.data[0].date === day || result.excluded.length !== 1
        || result.excluded[0].date !== day || result.excluded[0].reason !== 'inactive') {
      throw new Error('Bulk insert did not recheck the committed status change by attendance date');
    }
    psql(db, `SELECT attendance_audit.assert(
      NOT EXISTS(SELECT 1 FROM public.time_entries WHERE employee_id='bulk-race' AND date='${day}'),
      'No attendance is inserted for the newly inactive date');`);
    console.log('Concurrent status change excludes the inactive date and preserves the prior active date');
  } finally {
    statusChange.child.stdin.end(); bulkWrite.child.stdin.end();
    await Promise.allSettled([statusChange.done, bulkWrite.done]);
  }
};

const verifyAdmsRestore = db => {
  const restoreDb = `${db}_adms_restore`;
  const fingerprint = dbName => psql(dbName, `SELECT md5(jsonb_build_array(
    (SELECT jsonb_agg(d ORDER BY id) FROM adms_private.devices d),
    (SELECT jsonb_agg(e ORDER BY id) FROM adms_private.attendance_events e),
    (SELECT jsonb_agg(r ORDER BY id) FROM adms_private.receipts r))::text);`);
  const before = fingerprint(db);
  const dump = spawnSync('docker', ['exec', container, 'pg_dump', '-Fc', '-n', 'adms_private', '-U', 'postgres', db]);
  assert.equal(dump.status, 0, dump.stderr.toString());
  assert.ok(dump.stdout.length > 0);
  psql('postgres', `CREATE DATABASE ${restoreDb};`);
  try {
    const restore = spawnSync('docker', ['exec', '-i', container, 'pg_restore', '--single-transaction', '-U', 'postgres',
      '-d', restoreDb], { input: dump.stdout });
    assert.equal(restore.status, 0, restore.stderr.toString());
    assert.equal(fingerprint(restoreDb), before);
    assert.equal(psql(restoreDb, `SELECT
      NOT has_schema_privilege('anon','adms_private','USAGE')
      AND NOT has_table_privilege('authenticated','adms_private.attendance_events','SELECT')
      AND EXISTS (SELECT FROM pg_constraint WHERE conrelid='adms_private.attendance_events'::regclass
        AND contype='u' AND convalidated);`), 't');
  } finally {
    psql('postgres', `DROP DATABASE ${restoreDb};`);
  }
  console.log('ADMS private schema backup restored into a new local database with identical rows, grants and deduplication constraint');
};

const runForwardCases = async (db, freshCatalog) => {
  psql(db, sqlFile('tests/database/attendance-forward-boundary.sql'));
  const dataState = () => psql(db, `SELECT jsonb_build_array(
    (SELECT jsonb_agg(t ORDER BY id) FROM public.time_entries t),
    (SELECT jsonb_agg(t ORDER BY id) FROM public.time_tracking_summary t));`);
  const before = dataState();
  assert.equal(psql(db, "SELECT has_table_privilege('anon','public.time_tracking_summary','SELECT');"), 't');
  assert.throws(() => applyMigration(db, leaveForward), /Apply the scoped attendance summary access migration first/);
  applyMigration(db, securityForward);
  assert.equal(dataState(), before, 'Security migration must make no record changes');
  assert.equal(psql(db, `SELECT NOT has_table_privilege('anon','public.time_tracking_summary','SELECT')
    AND NOT has_table_privilege('authenticated','public.time_tracking_summary','UPDATE')
    AND NOT (SELECT prosecdef FROM pg_proc WHERE oid='public.update_time_tracking_summary(text,integer,integer)'::regprocedure)
    AND EXISTS (SELECT 1 FROM pg_policies WHERE tablename='time_tracking_summary' AND policyname='customer_boundary_select');`), 't');
  psql(db, `SET SESSION AUTHORIZATION authenticator; SET ROLE authenticated;
    SET request.jwt.claims='{"role":"authenticated","sub":"90000000-0000-0000-0000-000000000001"}';
    INSERT INTO public.time_entries(employee_id,date,clock_in,clock_out,hours) VALUES('att-a','2028-05-03','09:00','17:00',8);
    SELECT attendance_audit.assert((SELECT total_hours=8 FROM public.time_tracking_summary WHERE employee_id='att-a' AND year=2028 AND month=5),
      'Source writes still update the summary with only the security phase applied');`);

  const rollback = psql(db, `SELECT pg_get_functiondef('private.recompute_time_tracking_summary(text,integer,integer)'::regprocedure)
    || ';' || pg_get_functiondef('public.trigger_update_summary()'::regprocedure) || ';';`);
  const beforeLeave = dataState();
  applyMigration(db, leaveForward);
  applyMigration(db, securityForward);
  applyMigration(db, leaveForward);
  assert.equal(dataState(), beforeLeave, 'Replaying the forward migrations must not backfill historical rows');
  console.log(psql(db, sqlFile('tests/database/attendance-forward.sql')));
  await runConcurrencyCases(db, true);
  for (const [employeeId, month, year, endDate] of [['att-a', 11, 2026, '2026-11-30'], ['att-b', 1, 2027, '2027-01-31']]) {
    const fixture = JSON.parse(psql(db, `SELECT jsonb_build_object(
      'timeEntries', (SELECT coalesce(jsonb_agg(t), '[]') FROM public.time_entries t WHERE employee_id='${employeeId}'),
      'leaveRequests', (SELECT coalesce(jsonb_agg(t), '[]') FROM public.leave_requests t WHERE employee_id='${employeeId}'),
      'overtimeLogs', (SELECT coalesce(jsonb_agg(t), '[]') FROM public.overtime_logs t WHERE employee_id='${employeeId}'),
      'summary', (SELECT to_jsonb(s) FROM public.time_tracking_summary s WHERE employee_id='${employeeId}' AND month=${month} AND year=${year}));`));
    const rendered = summarizeAttendance({ ...fixture, employeeId, startDate: `${endDate.slice(0, 7)}-01`, endDate });
    for (const field of ['days_worked', 'leave_days', 'regular_hours', 'overtime_hours', 'holiday_overtime_hours', 'total_hours', 'attendance_rate']) {
      assert.equal(rendered[field], fixture.summary[field], `${employeeId} ${endDate} ${field}`);
    }
  }
  console.log('Stored summaries match the shared dashboard and report calculation for reviewed fixtures');
  const beforeAdms = dataState();
  applyMigration(db, admsMigration);
  assert.equal(dataState(), beforeAdms, 'ADMS migration isolates existing attendance data');
  await verifyAttendanceRest(container, db, psql, context => verifyAdmsRest(db, psql, context));
  verifyAdmsRestore(db);

  const forwardCatalog = releaseCatalog(db);
  const admsFunction = catalog => catalog.functions.find(row => row.signature.startsWith('public.adms_exchange('));
  assert.deepEqual(admsFunction(forwardCatalog), admsFunction(freshCatalog));
  assert.deepEqual(admsFunction(forwardCatalog).execute, { anon: false, authenticated: false, service_role: true });
  assert.equal(admsFunction(forwardCatalog).public_execute, false);
  for (const key of ['adms_schema_usage', 'adms_schema_public_access', 'adms_columns', 'adms_indexes']) {
    assert.deepEqual(forwardCatalog[key], freshCatalog[key], key);
  }
  assert.ok(forwardCatalog.constraints.some(row => row.relation === 'public.time_tracking_summary'
    && row.validated && row.definition.includes('ON DELETE CASCADE')));
  if (process.env.HR_VERIFY_CATALOG_FILE) {
    writeFileSync(process.env.HR_VERIFY_CATALOG_FILE, JSON.stringify({ freshCatalog, forwardCatalog }, null, 2), { flag: 'wx', mode: 0o600 });
  }
  console.log('Read-only release catalog verified on both migration paths, including summary cascade and ADMS routine privileges');

  psql(db, `INSERT INTO public.time_entries (employee_id,date,clock_in,clock_out,hours,hour_type,status)
    VALUES ('att-a','2025-10-06','09:00','16:30',7.5,'regular','approved');
    UPDATE public.time_tracking_summary SET total_hours=NULL WHERE employee_id='att-a' AND year=2025 AND month=10;
    INSERT INTO public.time_tracking_summary
      (employee_id,year,month,days_worked,leave_days,regular_hours,overtime_hours,holiday_overtime_hours,total_hours,attendance_rate)
    VALUES ('att-b',2025,11,0,0,0,0,0,NULL,0), ('att-b',2025,12,0,0,NULL,0,0,NULL,0);`);
  const beforePreview = dataState();
  const preview = readOnly(db, 'supabase/maintenance/preview_historical_attendance_2025.sql');
  assert.equal(dataState(), beforePreview, 'Historical preview must execute in a read-only transaction');
  assert.deepEqual(preview.review.map(row => [row.month_start, row.finding, row.before.total_hours, row.expected.total_hours]), [
    ['2025-10-01', 'source_comparison_difference', null, 7.5],
    ['2025-11-01', 'legacy_null_consistent_with_zero_hours', null, 0],
    ['2025-12-01', 'no_counted_source_for_null', null, 0],
  ]);
  assert.ok(preview.review.every(row => !('employee_id' in row)));
  console.log('Read-only historical preview verified NULL classifications and expected values in isolated fixtures');

  const audit = JSON.parse(psql(db, sqlFile('supabase/maintenance/audit_approved_leave.sql')));
  assert.ok(audit.by_month.some(month => month.month_start === '2026-09-01' && month.generated_rows === 1));
  const script = sqlFile('supabase/maintenance/repair_approved_leave.sql');
  const scope = `\\set from_month 2026-09-01\n\\set through_month 2026-10-01\n\\set employee_ids '["att-a"]'\n`;
  const beforeRepair = dataState();
  const dryRun = psql(db, scope + script);
  const plan = dryRun.match(/^Plan ([\da-f]{32})$/m)?.[1];
  assert.ok(plan, dryRun);
  assert.match(dryRun, /Dry run/);
  assert.equal(dataState(), beforeRepair);
  const backup = `/tmp/${db}-attendance.json`;
  const approval = `\\set apply true\n\\set approved_plan ${plan}\n`;
  const readBackup = () => spawnSync('docker', ['exec', container, 'cat', backup], { encoding: 'utf8' });
  try {
    assert.throws(() => psql(db, scope + '\\set apply true\n\\set approved_plan invalid\n' + script), /Plan differs/);
    assert.throws(() => psql(db, scope + approval + `\\set backup_file /nonexistent${backup}\n` + script), /No such file/);
    assert.equal(dataState(), beforeRepair, 'A rejected plan or backup failure must roll back');
    psql(db, scope + approval + `\\set backup_file ${backup}\n` + script);
    const saved = JSON.parse(readBackup().stdout);
    assert.equal(saved.plan, plan);
    assert.deepEqual(saved.generated.map(row => row.notes), ['Standard hours filled by admin: Exact', 'Standard hours filled by admin: Last date']);
    assert.equal(saved.summaries.length, 2);
    assert.equal(psql(db, `SELECT count(*)=2 FROM public.time_entries WHERE employee_id='att-a' AND notes IN ('Manual 09-17','Standard hours filled by admin: Overtime');`), 't');
    const afterRepair = dataState();
    assert.match(psql(db, scope + approval + script), /No changes required/);
    assert.equal(dataState(), afterRepair);
    console.log('Historical audit, dry run, approval digest, backup, reconciliation and safe replay verified');
  } finally {
    spawnSync('docker', ['exec', container, 'rm', '-f', backup], { stdio: 'ignore' });
  }

  psql(db, `BEGIN;
    DROP TRIGGER time_entries_skip_bulk_fill_on_leave ON public.time_entries;
    ${rollback}
    DROP FUNCTION private.calculate_time_tracking_summary(text,integer,integer);
    DROP FUNCTION public.skip_generated_hours_on_approved_leave();
    COMMIT;`);
  assert.equal(psql(db, `SELECT NOT has_table_privilege('anon','public.time_tracking_summary','SELECT')
    AND NOT has_function_privilege('anon','public.update_time_tracking_summary(text,integer,integer)','EXECUTE');`), 't');
  console.log('Business rollback retained summary and RPC access restrictions');
};

try {
  psql('postgres', `CREATE DATABASE ${database};`);
  created = true;
  psql(database, readFileSync(path.join(root, 'tests/database/platform.sql'), 'utf8'));
  const migrations = readdirSync(path.join(root, 'supabase/migrations')).filter(file => file.endsWith('.sql')).sort();
  for (const migration of migrations) {
    const taskMigration = migration.includes('enforce_workload_task_lifecycle');
    const workloadFingerprint = "SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM public.workload_tasks t WHERE id IN (739998,739999);";
    let historicalTasks;
    if (taskMigration) {
      psql(database, `INSERT INTO public.employees(id,name,email) VALUES ('legacy-tasks','Legacy Tasks','legacy-tasks@example.test');
        INSERT INTO public.workload_tasks(id,employee_id,title,status,completion_date) VALUES
        (739998,'legacy-tasks','Missing date','completed',NULL), (739999,'legacy-tasks','Future date','completed','2099-01-01');`);
      historicalTasks = psql(database, workloadFingerprint);
    }
    if (migration.includes('enforce_hr_access')) {
      psql(database, readFileSync(path.join(root, 'tests/database/upgrade-fixture.sql'), 'utf8'));
      let legacyGuardWorked = false;
      try {
        psql(database, `BEGIN;\n${readFileSync(path.join(root, 'supabase/migrations', migration), 'utf8')}\nCOMMIT;`);
      } catch (error) {
        if (!error.message.includes('Map existing legacy interviews')) throw error;
        legacyGuardWorked = true;
      }
      if (!legacyGuardWorked) throw new Error('Repair accepted unmapped legacy interviews');
      if (psql(database, "SELECT public FROM storage.buckets WHERE id = 'employee-documents'") !== 't') {
        throw new Error('Rejected upgrade did not roll back');
      }
      psql(database, 'DELETE FROM public.interview_schedules WHERE id = 801;');
      console.log('Verified legacy-interview guard rolls back without discarding records');
    }
    psql(database, `BEGIN;\n${readFileSync(path.join(root, 'supabase/migrations', migration), 'utf8')}\nCOMMIT;`);
    console.log(`Replayed ${migration}`);
    if (taskMigration && psql(database, workloadFingerprint) !== historicalTasks) throw new Error('Workload migration modified legacy tasks');
  }
  console.log(psql(database, readFileSync(path.join(root, 'tests/database/hr-access.sql'), 'utf8')));
  console.log(psql(database, sqlFile('tests/database/translation-comments.sql')));
  console.log(psql(database, sqlFile('tests/database/audit-fixes.sql')));
  console.log(psql(database, sqlFile('tests/database/time-clock-read-policy.sql')));
  console.log(psql(database, sqlFile('tests/database/workload-task-lifecycle.sql')));
  const freshCatalog = releaseCatalog(database);

  // Separate databases keep the original access regressions independent from
  // attendance fixtures. Production has not received the access-hardening
  // migration; reproduce its captured functions, ACLs, policies and bindings.
  psql('postgres', `CREATE DATABASE ${productionDatabase};`);
  productionCreated = true;
  psql(productionDatabase, sqlFile('tests/database/platform.sql'));
  psql(productionDatabase, sqlFile('supabase/migrations/20260922065611_audited_hr_baseline.sql'));
  const snapshot = JSON.parse(sqlFile('tests/database/attendance-production-catalog.json'));
  const quote = value => '"' + String(value).replaceAll('"', '""') + '"';
  for (const fn of [...snapshot.functions, ...snapshot.catalog.helpers]) psql(productionDatabase, fn.definition);
  for (const table of snapshot.catalog.tables) {
    psql(productionDatabase, `REVOKE ALL ON public.${quote(table.name)} FROM PUBLIC,anon,authenticated,service_role;`);
    for (const acl of table.acl) {
      const role = acl.split('=')[0];
      if (role !== 'postgres') psql(productionDatabase, `GRANT ALL ON public.${quote(table.name)} TO ${role ? quote(role) : 'PUBLIC'};`);
    }
  }
  for (const trigger of snapshot.catalog.triggers) psql(productionDatabase,
    `DROP TRIGGER IF EXISTS ${quote(trigger.name)} ON public.${quote(trigger.table)}; ${trigger.definition};`);
  // Assert matching RLS policies before using this as the audit replay target.
  const policies = JSON.parse(psql(productionDatabase, `SELECT json_agg(p) FROM pg_policies p WHERE schemaname='public' AND tablename IN ('employees','time_entries','leave_requests','overtime_logs','time_tracking_summary');`));
  const sorted = rows => JSON.stringify(rows.map(row => JSON.stringify(Object.fromEntries(Object.entries(row).sort()))).sort());
  if (sorted(policies) !== sorted(snapshot.catalog.policies)) throw new Error('Baseline RLS differs from captured production catalog');
  psql(productionDatabase, sqlFile(`supabase/migrations/${timeClockReadMigration}`));
  psql(productionDatabase, `
    INSERT INTO public.employees(id,name,email,status)
      VALUES('bulk-audit-legacy','Legacy Inactive','bulk-legacy@example.test','Inactive');
    INSERT INTO public.time_entries(employee_id,date,clock_in,clock_out,hours,hour_type,status,notes)
      VALUES('bulk-audit-legacy','2024-01-04','09:00','17:00',8,'regular','approved','Standard hours filled by admin: legacy');
  `);
  const legacyEntry = "SELECT to_jsonb(t) FROM public.time_entries t WHERE employee_id='bulk-audit-legacy';";
  const legacyBefore = psql(productionDatabase, legacyEntry);
  psql(productionDatabase, sqlFile(`supabase/migrations/${bulkAttendanceMigration}`));
  if (!legacyBefore || psql(productionDatabase, legacyEntry) !== legacyBefore) {
    throw new Error('Bulk eligibility migration modified stored legacy attendance');
  }
  console.log(psql(productionDatabase, sqlFile('tests/database/time-clock-read-policy.sql')));
  psql(productionDatabase, sqlFile('tests/database/attendance-fixture.sql'));
  psql('postgres', `CREATE DATABASE ${forwardDatabase} TEMPLATE ${productionDatabase};`);
  forwardCreated = true;
  replayAttendance(productionDatabase);
  if (psql(productionDatabase, `SELECT prosecdef FROM pg_proc WHERE oid='public.update_time_tracking_summary(text,integer,integer)'::regprocedure`) !== 'f') {
    throw new Error('Production INVOKER was elevated');
  }
  console.log('Production catalog replay: SECURITY INVOKER');
  runAttendanceCases(productionDatabase);
  await runConcurrencyCases(productionDatabase);
  await runBulkAttendanceCases(productionDatabase);

  // Reuse the first disposable DB after resetting it, to test the undeployed
  // hardened wrapper before consolidation as a distinct upgrade path.
  psql('postgres', `DROP DATABASE ${database}; CREATE DATABASE ${database};`);
  psql(database, sqlFile('tests/database/platform.sql'));
  for (const migration of migrations.filter(file => file !== attendanceMigration && file < securityForward)) {
    psql(database, `BEGIN;\n${sqlFile(`supabase/migrations/${migration}`)}\nCOMMIT;`);
  }
  psql(database, sqlFile('tests/database/attendance-fixture.sql'));
  replayAttendance(database);
  console.log('Repository access-hardening replay: existing effective DEFINER retained');
  runAttendanceCases(database);
  await runConcurrencyCases(database);
  await runBulkAttendanceCases(database);
  await runForwardCases(forwardDatabase, freshCatalog);
} finally {
  if (forwardCreated) psql('postgres', `DROP DATABASE ${forwardDatabase};`);
  if (productionCreated) psql('postgres', `DROP DATABASE ${productionDatabase};`);
  if (created) psql('postgres', `DROP DATABASE ${database};`);
}
