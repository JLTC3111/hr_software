-- psql only. See the deployment runbook for parameters and approval.
\set ON_ERROR_STOP on
\if :{?apply}
\else
  \set apply false
\endif

BEGIN ISOLATION LEVEL REPEATABLE READ;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL TIME ZONE 'UTC';

\if :apply
  -- Prevent an approval, a fill or another attendance write from changing
  -- the reviewed plan while it is being backed up and applied.
  LOCK TABLE public.leave_requests, public.overtime_logs, public.time_entries,
    public.time_tracking_summary IN SHARE ROW EXCLUSIVE MODE;
\endif

CREATE TEMP TABLE attendance_repair_scope ON COMMIT DROP AS
SELECT :'from_month'::date AS from_month, :'through_month'::date AS through_month,
  :'employee_ids'::jsonb AS employee_ids;

DO $validate$
BEGIN
  IF pg_catalog.to_regprocedure('private.calculate_time_tracking_summary(text,integer,integer)') IS NULL
    OR has_table_privilege('anon', 'public.time_tracking_summary', 'SELECT')
    OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.time_entries'::regclass
      AND tgname = 'time_entries_skip_bulk_fill_on_leave' AND tgenabled IN ('O', 'A')) THEN
    RAISE EXCEPTION 'Apply and verify both attendance migrations before reconciliation';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_temp.attendance_repair_scope s
    WHERE s.from_month < date '2000-01-01' OR s.through_month > date '2100-12-01'
      OR s.from_month > s.through_month
      OR extract(day FROM s.from_month) <> 1 OR extract(day FROM s.through_month) <> 1
      OR jsonb_typeof(s.employee_ids) IS DISTINCT FROM 'array'
  ) THEN
    RAISE EXCEPTION 'Use valid inclusive month starts and a JSON array of employee IDs';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_temp.attendance_repair_scope s
      CROSS JOIN LATERAL jsonb_array_elements(s.employee_ids))
    OR EXISTS (SELECT 1 FROM pg_temp.attendance_repair_scope s
      CROSS JOIN LATERAL jsonb_array_elements(s.employee_ids) member(value)
      WHERE jsonb_typeof(member.value) <> 'string'
        OR NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = member.value #>> '{}')) THEN
    RAISE EXCEPTION 'Supply a nonempty list of existing employee IDs';
  END IF;
END;
$validate$;

CREATE TEMP TABLE attendance_repair_generated ON COMMIT DROP AS
SELECT te.id, te.employee_id, te.date, to_jsonb(te) AS original_row
FROM public.time_entries te CROSS JOIN pg_temp.attendance_repair_scope s
WHERE s.employee_ids ? te.employee_id
  AND te.date >= s.from_month AND te.date < s.through_month + interval '1 month'
  AND extract(isodow FROM te.date) BETWEEN 1 AND 5
  AND te.hour_type = 'regular' AND te.clock_in = time '09:00' AND te.clock_out = time '17:00'
  AND te.notes LIKE 'Standard hours filled by admin:%'
  AND EXISTS (SELECT 1 FROM public.leave_requests lr WHERE lr.employee_id = te.employee_id
    AND lr.status = 'approved' AND te.date BETWEEN lr.start_date AND lr.end_date);

CREATE TEMP TABLE attendance_repair_months ON COMMIT DROP AS
WITH periods AS (
  SELECT DISTINCT employee_id, m::date AS month_start
  FROM pg_temp.attendance_repair_scope s
  CROSS JOIN LATERAL jsonb_array_elements_text(s.employee_ids) employee_id
  CROSS JOIN LATERAL generate_series(s.from_month::timestamp, s.through_month::timestamp, interval '1 month') m
), changes AS (
  SELECT p.*, to_jsonb(s) AS original_row, to_jsonb(t) AS expected
  FROM periods p
  LEFT JOIN public.time_tracking_summary s ON s.employee_id = p.employee_id
    AND s.month = extract(month FROM p.month_start) AND s.year = extract(year FROM p.month_start)
  CROSS JOIN LATERAL private.calculate_time_tracking_summary(p.employee_id,
    extract(month FROM p.month_start)::integer, extract(year FROM p.month_start)::integer) t
  WHERE s.leave_days > 0 OR EXISTS (
    SELECT 1 FROM public.leave_requests lr WHERE lr.employee_id = p.employee_id AND lr.status = 'approved'
      AND lr.start_date < p.month_start + interval '1 month' AND lr.end_date >= p.month_start
  )
)
SELECT * FROM changes
WHERE (original_row - ARRAY['id', 'employee_id', 'month', 'year', 'created_at', 'updated_at']) IS DISTINCT FROM expected;

SELECT id AS generated_entry_id, employee_id, date
FROM pg_temp.attendance_repair_generated ORDER BY employee_id, date, id;

SELECT employee_id, month_start,
  original_row - ARRAY['id', 'employee_id', 'month', 'year', 'created_at', 'updated_at'] AS current_totals,
  expected AS expected_totals
FROM pg_temp.attendance_repair_months ORDER BY employee_id, month_start;

SELECT md5(jsonb_build_array(
    (SELECT to_jsonb(s) FROM pg_temp.attendance_repair_scope s),
    (SELECT jsonb_agg(to_jsonb(g) ORDER BY id) FROM pg_temp.attendance_repair_generated g),
    (SELECT jsonb_agg(to_jsonb(m) ORDER BY employee_id, month_start) FROM pg_temp.attendance_repair_months m)
  )::text) AS plan_digest,
  EXISTS (SELECT 1 FROM pg_temp.attendance_repair_generated UNION ALL SELECT 1 FROM pg_temp.attendance_repair_months) AS has_changes
\gset
\echo Plan :plan_digest

\if :apply
  \if :has_changes
    SELECT :'approved_plan' = :'plan_digest' AS same_plan \gset
    \if :same_plan
    \else
      DO $$ BEGIN RAISE EXCEPTION 'Plan differs from the approved dry run'; END $$;
    \endif
    \if :{?backup_file}
    \else
      DO $$ BEGIN RAISE EXCEPTION 'Supply a private backup file before applying the plan'; END $$;
    \endif
    SELECT left(:'backup_file', 1) = '/' AND right(:'backup_file', 5) = '.json' AS valid_backup_file \gset
    \if :valid_backup_file
    \else
      DO $$ BEGIN RAISE EXCEPTION 'Use an absolute path to a private JSON backup file'; END $$;
    \endif

    -- Save complete originals outside the database before executing writes.
    \pset format unaligned
    \pset tuples_only on
    SELECT jsonb_build_object('plan', :'plan_digest',
      'generated', coalesce((SELECT jsonb_agg(original_row ORDER BY id) FROM pg_temp.attendance_repair_generated), '[]'::jsonb),
      'summaries', coalesce((SELECT jsonb_agg(to_jsonb(m) ORDER BY employee_id, month_start) FROM pg_temp.attendance_repair_months m), '[]'::jsonb))
    \g :backup_file
    \pset tuples_only off
    \pset format aligned

    DO $repair$
    DECLARE
      affected record;
      deleted bigint;
    BEGIN
      DELETE FROM public.time_entries te USING pg_temp.attendance_repair_generated g
      WHERE te.id = g.id AND to_jsonb(te) = g.original_row;
      GET DIAGNOSTICS deleted = ROW_COUNT;
      IF deleted <> (SELECT count(*) FROM pg_temp.attendance_repair_generated) THEN
        RAISE EXCEPTION 'Deleted rows differ from the plan';
      END IF;

      FOR affected IN SELECT * FROM pg_temp.attendance_repair_months ORDER BY employee_id, month_start LOOP
        PERFORM public.update_time_tracking_summary(affected.employee_id,
          extract(month FROM affected.month_start)::integer, extract(year FROM affected.month_start)::integer);
      END LOOP;

      IF EXISTS (
        SELECT 1 FROM pg_temp.attendance_repair_months m
        LEFT JOIN public.time_tracking_summary s ON s.employee_id = m.employee_id
          AND s.month = extract(month FROM m.month_start) AND s.year = extract(year FROM m.month_start)
        WHERE (to_jsonb(s) - ARRAY['id', 'employee_id', 'month', 'year', 'created_at', 'updated_at']) IS DISTINCT FROM m.expected
      ) OR EXISTS (
        SELECT 1 FROM public.time_entries te JOIN pg_temp.attendance_repair_generated g ON g.id = te.id
      ) THEN
        RAISE EXCEPTION 'Post-repair reconciliation failed';
      END IF;
      RAISE NOTICE 'Reconciled % summaries and removed % generated entries',
        (SELECT count(*) FROM pg_temp.attendance_repair_months), deleted;
    END;
    $repair$;
    COMMIT;
  \else
    \echo No changes required.
    ROLLBACK;
  \endif
\else
  \echo Dry run. No stored rows changed.
  ROLLBACK;
\endif
