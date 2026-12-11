-- Run with a privileged read-only connection. Returns catalog metadata only.
WITH roles AS (
  SELECT unnest(ARRAY['anon','authenticated','service_role'])::name AS role_name
), signatures(signature) AS (
  VALUES ('public.update_time_tracking_summary(text,integer,integer)'),
    ('private.refresh_time_tracking_summary(text,integer,integer)'),
    ('private.recompute_time_tracking_summary(text,integer,integer)'),
    ('private.calculate_time_tracking_summary(text,integer,integer)'),
    ('public.trigger_update_summary()'),
    ('public.skip_generated_hours_on_approved_leave()'),
    ('private.current_employee_id()'),
    ('private.can_manage_employee(text)'),
    ('icue_support.is_customer()'),
    ('public.check_orphaned_time_entries()'),
    ('public.clean_orphaned_records()'),
    ('public.create_bulk_time_entries(jsonb)'),
    ('private.validate_workload_task_lifecycle()'),
    ('public.set_workload_task_status(bigint[],text)'),
    ('private.broadcast_workload_task_change()'),
    ('public.adms_exchange(text,text,inet,text,text,text,bigint,text[],integer)')
), functions AS (
  SELECT s.signature, p.oid IS NOT NULL AS present, p.prosecdef AS definer, p.proconfig AS settings,
    md5(pg_get_functiondef(p.oid)) AS definition_md5,
    EXISTS (SELECT FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_execute,
    (SELECT jsonb_object_agg(role_name, has_function_privilege(role_name, p.oid, 'EXECUTE')) FROM roles) AS execute
  FROM signatures s LEFT JOIN pg_proc p ON p.oid = to_regprocedure(s.signature)
), table_names(relation) AS (
  VALUES ('public.time_tracking_summary'), ('public.monthly_attendance_summary'),
    ('adms_private.devices'), ('adms_private.attendance_events'), ('adms_private.receipts')
), relations AS (
  SELECT t.relation, c.oid, c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls, c.reloptions AS options,
    (SELECT jsonb_object_agg(role_name, jsonb_build_object(
      'select', has_table_privilege(role_name, c.oid, 'SELECT'),
      'insert', has_table_privilege(role_name, c.oid, 'INSERT'),
      'update', has_table_privilege(role_name, c.oid, 'UPDATE'),
      'delete', has_table_privilege(role_name, c.oid, 'DELETE'),
      'column_select', has_any_column_privilege(role_name, c.oid, 'SELECT'),
      'column_insert', has_any_column_privilege(role_name, c.oid, 'INSERT'),
      'column_update', has_any_column_privilege(role_name, c.oid, 'UPDATE')
    )) FROM roles) AS access,
    ARRAY(SELECT n.privilege_type FROM aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) n
      WHERE n.grantee = 0 ORDER BY n.privilege_type) AS public_access
  FROM table_names t LEFT JOIN pg_class c ON c.oid = to_regclass(t.relation)
), columns AS (
  SELECT r.relation, a.attnum AS position, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
    a.attnotnull AS required, a.attidentity AS identity, pg_get_expr(d.adbin, d.adrelid) AS default_expression
  FROM relations r JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE r.relation LIKE 'adms_private.%'
), constraints AS (
  SELECT r.relation, c.conname AS name, c.convalidated AS validated, pg_get_constraintdef(c.oid) AS definition
  FROM relations r JOIN pg_constraint c ON c.conrelid = r.oid
  WHERE r.relation LIKE 'adms_private.%'
    OR (r.relation = 'public.time_tracking_summary' AND c.contype = 'f' AND c.confrelid = 'public.employees'::regclass)
), indexes AS (
  SELECT r.relation, pg_get_indexdef(i.indexrelid) AS definition, i.indisvalid AS valid
  FROM relations r JOIN pg_index i ON i.indrelid = r.oid WHERE r.relation LIKE 'adms_private.%'
), triggers AS (
  SELECT t.tgname AS name, t.tgenabled AS enabled, pg_get_triggerdef(t.oid) AS definition
  FROM pg_trigger t
  WHERE NOT t.tgisinternal AND t.tgrelid IN ('public.time_entries'::regclass, 'public.leave_requests'::regclass,
    'public.overtime_logs'::regclass, to_regclass('public.workload_tasks'))
    AND (t.tgname LIKE '%summary%' OR t.tgname IN ('time_entries_skip_bulk_fill_on_leave',
      'workload_task_lifecycle_validation','workload_task_broadcast_change'))
), policies AS (
  SELECT schemaname AS schema_name, tablename AS table_name, policyname AS name, permissive, roles, cmd,
    md5(jsonb_build_array(qual, with_check)::text) AS condition_md5
  FROM pg_policies
  WHERE schemaname = 'adms_private'
    OR (schemaname = 'public' AND tablename = 'time_tracking_summary')
    OR (schemaname = 'public' AND tablename IN ('employees','time_entries','leave_requests','overtime_logs')
      AND (permissive = 'RESTRICTIVE' OR policyname = 'time_entries_scoped_select'))
    OR (schemaname = 'realtime' AND tablename = 'messages' AND policyname = 'workload_task_broadcast_select')
)
SELECT jsonb_build_object(
  'postgres_version', current_setting('server_version_num'),
  'functions', (SELECT jsonb_agg(to_jsonb(f) ORDER BY signature) FROM functions f),
  'tables', (SELECT jsonb_agg(to_jsonb(r) - 'oid' ORDER BY relation) FROM relations r),
  'adms_schema_usage', (SELECT jsonb_object_agg(role_name, has_schema_privilege(role_name, n.oid, 'USAGE'))
    FROM roles LEFT JOIN pg_namespace n ON n.nspname = 'adms_private'),
  'adms_schema_public_access', ARRAY(SELECT a.privilege_type FROM pg_namespace n
    CROSS JOIN LATERAL aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
    WHERE n.nspname = 'adms_private' AND a.grantee = 0 ORDER BY a.privilege_type),
  'adms_columns', (SELECT jsonb_agg(to_jsonb(c) ORDER BY relation, position) FROM columns c),
  'constraints', (SELECT jsonb_agg(to_jsonb(c) ORDER BY relation, name) FROM constraints c),
  'adms_indexes', (SELECT jsonb_agg(to_jsonb(i) ORDER BY relation, definition) FROM indexes i),
  'triggers', (SELECT jsonb_agg(to_jsonb(t) ORDER BY name, definition) FROM triggers t),
  'policies', (SELECT jsonb_agg(to_jsonb(p) ORDER BY schema_name, table_name, name) FROM policies p)
) AS release_catalog;
