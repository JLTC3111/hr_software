-- Adopt the September leave calculation and transactional reconciliation.
-- Historical cleanup is a separate, explicitly scoped maintenance operation.
SET LOCAL lock_timeout = '5s';

DO $prerequisite$
BEGIN
  IF pg_catalog.to_regprocedure('private.recompute_time_tracking_summary(text,integer,integer)') IS NULL
    OR has_table_privilege('anon', 'public.time_tracking_summary', 'SELECT')
    OR has_function_privilege('anon', 'public.update_time_tracking_summary(text,integer,integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Apply the scoped attendance summary access migration first';
  END IF;
END;
$prerequisite$;

CREATE OR REPLACE FUNCTION private.calculate_time_tracking_summary(p_employee_id text, p_month integer, p_year integer)
RETURNS TABLE (
  days_worked integer, leave_days numeric, regular_hours numeric,
  overtime_hours numeric, holiday_overtime_hours numeric, total_hours numeric, attendance_rate numeric
)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''
AS $totals$
  WITH period AS (
    SELECT make_date(p_year, p_month, 1) AS first_day,
      (make_date(p_year, p_month, 1) + interval '1 month')::date AS next_month
  ), covered AS (
    SELECT DISTINCT d::date AS day
    FROM period p
    JOIN public.leave_requests lr ON lr.start_date < p.next_month AND lr.end_date >= p.first_day
    CROSS JOIN LATERAL generate_series(
      greatest(lr.start_date, p.first_day)::timestamp,
      least(lr.end_date, p.next_month - 1)::timestamp, interval '1 day'
    ) d
    WHERE lr.employee_id = p_employee_id AND lr.status = 'approved'
      AND extract(isodow FROM d) BETWEEN 1 AND 5
  ), entries AS (
    SELECT te.date, te.hours, te.status, lower(coalesce(te.hour_type, 'regular')) AS hour_type,
      EXISTS (SELECT 1 FROM covered WHERE day = te.date) AS on_leave
    FROM period p
    JOIN public.time_entries te ON te.date >= p.first_day AND te.date < p.next_month
    WHERE te.employee_id = p_employee_id AND te.status IN ('pending', 'approved')
  ), leave_dates AS (
    SELECT day FROM covered
    UNION
    SELECT date FROM entries
    WHERE hour_type IN ('on_leave', 'vacation', 'sick_leave') AND status = 'approved'
  ), work AS (
    SELECT (SELECT count(*) FROM leave_dates) AS leave_count,
      count(DISTINCT date) FILTER (WHERE NOT on_leave) AS worked_count,
      coalesce(sum(hours) FILTER (
        WHERE NOT on_leave AND hour_type NOT IN ('weekend', 'bonus', 'overtime', 'holiday')
      ), 0) AS regular,
      coalesce(sum(hours) FILTER (WHERE hour_type IN ('weekend', 'bonus', 'overtime')), 0) AS overtime,
      coalesce(sum(hours) FILTER (WHERE hour_type = 'holiday'), 0) AS holiday
    FROM entries
    WHERE hour_type NOT IN ('on_leave', 'vacation', 'sick_leave')
  ), logged AS (
    SELECT coalesce(sum(ol.hours) FILTER (WHERE ol.overtime_type IS DISTINCT FROM 'holiday'), 0) AS overtime,
      coalesce(sum(ol.hours) FILTER (WHERE ol.overtime_type = 'holiday'), 0) AS holiday
    FROM period p
    JOIN public.overtime_logs ol ON ol.date >= p.first_day AND ol.date < p.next_month
    WHERE ol.employee_id = p_employee_id AND ol.status IN ('pending', 'approved')
  )
  SELECT w.worked_count::integer, w.leave_count::numeric(4,1), w.regular::numeric(6,1),
    (w.overtime + l.overtime)::numeric(6,1), (w.holiday + l.holiday)::numeric(6,1),
    (w.regular + w.overtime + l.overtime + w.holiday + l.holiday)::numeric(6,1),
    least((w.worked_count + w.leave_count) / 22::numeric * 100, 100)::numeric(5,2)
  FROM work w CROSS JOIN logged l;
$totals$;

REVOKE ALL ON FUNCTION private.calculate_time_tracking_summary(text, integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.recompute_time_tracking_summary(p_employee_id text, p_month integer, p_year integer)
RETURNS void
LANGUAGE sql SECURITY INVOKER SET search_path = ''
AS $refresh$
  INSERT INTO public.time_tracking_summary AS summary (
    employee_id, month, year, days_worked, leave_days, regular_hours,
    overtime_hours, holiday_overtime_hours, total_hours, attendance_rate
  )
  SELECT p_employee_id, p_month, p_year, t.*
  FROM private.calculate_time_tracking_summary(p_employee_id, p_month, p_year) t
  ON CONFLICT (employee_id, month, year) DO UPDATE SET
    days_worked = excluded.days_worked,
    leave_days = excluded.leave_days,
    regular_hours = excluded.regular_hours,
    overtime_hours = excluded.overtime_hours,
    holiday_overtime_hours = excluded.holiday_overtime_hours,
    total_hours = excluded.total_hours,
    attendance_rate = excluded.attendance_rate,
    updated_at = CURRENT_TIMESTAMP
  WHERE (summary.days_worked, summary.leave_days, summary.regular_hours, summary.overtime_hours,
         summary.holiday_overtime_hours, summary.total_hours, summary.attendance_rate)
    IS DISTINCT FROM
        (excluded.days_worked, excluded.leave_days, excluded.regular_hours, excluded.overtime_hours,
         excluded.holiday_overtime_hours, excluded.total_hours, excluded.attendance_rate);
$refresh$;

REVOKE ALL ON FUNCTION private.recompute_time_tracking_summary(text, integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;

-- Keep the existing leave and overtime trigger bindings. Approved-range
-- changes belong to the same transaction as exact generated-row cleanup.
CREATE OR REPLACE FUNCTION public.trigger_update_summary()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $trigger$
DECLARE
  old_row jsonb;
  new_row jsonb;
  old_approved boolean;
  new_approved boolean;
  affected record;
BEGIN
  IF TG_OP <> 'INSERT' THEN old_row := pg_catalog.to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN new_row := pg_catalog.to_jsonb(NEW); END IF;

  IF TG_TABLE_NAME = 'leave_requests' THEN
    old_approved := (old_row ->> 'status') IS NOT DISTINCT FROM 'approved';
    new_approved := (new_row ->> 'status') IS NOT DISTINCT FROM 'approved';
    IF NOT (old_approved OR new_approved) OR (
      old_approved AND new_approved AND
      (old_row ->> 'employee_id', old_row ->> 'start_date', old_row ->> 'end_date')
      IS NOT DISTINCT FROM
      (new_row ->> 'employee_id', new_row ->> 'start_date', new_row ->> 'end_date')
    ) THEN
      RETURN NULL;
    END IF;

    -- Production's older table guard checks UPDATE only. An employee must
    -- not be able to supply approved coverage directly or move/remove it.
    IF current_user = 'authenticated' AND (
      (old_row IS NOT NULL AND NOT private.can_manage_employee(old_row ->> 'employee_id'))
      OR (new_row IS NOT NULL AND NOT private.can_manage_employee(new_row ->> 'employee_id'))
    ) THEN
      RAISE EXCEPTION 'Approved leave changes require time management permission' USING ERRCODE = '42501';
    END IF;
  END IF;

  FOR affected IN
    SELECT DISTINCT row_data ->> 'employee_id' AS employee_id
    FROM (VALUES (old_row), (new_row)) r(row_data)
    WHERE row_data ->> 'employee_id' IS NOT NULL ORDER BY 1
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('hr.attendance:' || affected.employee_id, 0));
  END LOOP;

  IF TG_TABLE_NAME = 'leave_requests' THEN
    IF new_approved THEN
      DELETE FROM public.time_entries te
      WHERE te.employee_id = new_row ->> 'employee_id'
        AND te.date BETWEEN (new_row ->> 'start_date')::date AND (new_row ->> 'end_date')::date
        AND extract(isodow FROM te.date) BETWEEN 1 AND 5
        AND te.hour_type = 'regular' AND te.clock_in = time '09:00' AND te.clock_out = time '17:00'
        AND te.notes LIKE 'Standard hours filled by admin:%';
    END IF;

    FOR affected IN
      WITH coverage AS (
        SELECT r.row_data ->> 'employee_id' AS employee_id, d::date AS day
        FROM (VALUES (old_row), (new_row)) r(row_data)
        CROSS JOIN LATERAL pg_catalog.generate_series(
          (r.row_data ->> 'start_date')::timestamp,
          (r.row_data ->> 'end_date')::timestamp, interval '1 day'
        ) d
        WHERE r.row_data ->> 'status' = 'approved' AND extract(isodow FROM d) BETWEEN 1 AND 5
      ), changed AS (
        SELECT employee_id, day FROM coverage GROUP BY employee_id, day HAVING count(*) = 1
      )
      SELECT DISTINCT c.employee_id, pg_catalog.date_trunc('month', c.day)::date AS month_start
      FROM changed c
      WHERE NOT EXISTS (
        SELECT 1 FROM public.leave_requests lr
        WHERE lr.employee_id = c.employee_id AND lr.status = 'approved'
          AND lr.id::text <> coalesce(new_row ->> 'id', old_row ->> 'id')
          AND c.day BETWEEN lr.start_date AND lr.end_date
      )
      ORDER BY 1, 2
    LOOP
      PERFORM public.update_time_tracking_summary(affected.employee_id,
        extract(month FROM affected.month_start)::integer, extract(year FROM affected.month_start)::integer);
    END LOOP;
  ELSE
    FOR affected IN
      WITH contributions AS (
        SELECT row_data ->> 'employee_id' AS employee_id, (row_data ->> 'date')::date AS day,
          row_data ->> 'hours' AS hours, coalesce(row_data ->> 'overtime_type', 'regular') AS overtime_type
        FROM (VALUES (old_row), (new_row)) r(row_data)
        WHERE row_data ->> 'status' IN ('pending', 'approved')
      ), changed AS (
        SELECT employee_id, day, hours, overtime_type FROM contributions
        GROUP BY employee_id, day, hours, overtime_type HAVING count(*) = 1
      )
      SELECT DISTINCT employee_id, pg_catalog.date_trunc('month', day)::date AS month_start
      FROM changed ORDER BY 1, 2
    LOOP
      PERFORM public.update_time_tracking_summary(affected.employee_id,
        extract(month FROM affected.month_start)::integer, extract(year FROM affected.month_start)::integer);
    END LOOP;
  END IF;
  RETURN NULL;
END;
$trigger$;

CREATE OR REPLACE FUNCTION public.skip_generated_hours_on_approved_leave()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $guard$
BEGIN
  IF NEW.hour_type = 'regular' AND NEW.clock_in = time '09:00' AND NEW.clock_out = time '17:00'
     AND NEW.notes LIKE 'Standard hours filled by admin:%' AND extract(isodow FROM NEW.date) BETWEEN 1 AND 5 THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('hr.attendance:' || NEW.employee_id, 0));
    IF EXISTS (
      SELECT 1 FROM public.leave_requests lr
      WHERE lr.employee_id = NEW.employee_id AND lr.status = 'approved' AND NEW.date BETWEEN lr.start_date AND lr.end_date
    ) THEN
      RETURN NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;

REVOKE EXECUTE ON FUNCTION public.skip_generated_hours_on_approved_leave() FROM PUBLIC, anon;
CREATE OR REPLACE TRIGGER time_entries_skip_bulk_fill_on_leave
  BEFORE INSERT ON public.time_entries FOR EACH ROW
  EXECUTE FUNCTION public.skip_generated_hours_on_approved_leave();
