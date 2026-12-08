-- Read-only production audit. Outputs counts and totals by month. Employee IDs,
-- notes and original rows stay in the database. Uses the September rollup rules.
WITH approved AS (
  SELECT lr.employee_id, lr.start_date, lr.end_date
  FROM public.leave_requests lr
  WHERE lr.status = 'approved' AND lr.start_date <= lr.end_date
), covered AS (
  SELECT a.employee_id, d::date AS day, count(*) AS requests
  FROM approved a
  CROSS JOIN LATERAL generate_series(
    greatest(a.start_date, date '2000-01-01')::timestamp,
    least(a.end_date, date '2100-12-31')::timestamp, interval '1 day'
  ) d
  WHERE extract(isodow FROM d) BETWEEN 1 AND 5
  GROUP BY a.employee_id, d::date
), periods AS (
  SELECT employee_id, date_trunc('month', day)::date AS month_start FROM covered
  UNION
  -- Include a legacy start month even when it contains zero approved weekdays.
  SELECT employee_id, date_trunc('month', start_date)::date FROM approved
  WHERE start_date BETWEEN date '2000-01-01' AND date '2100-12-31'
  UNION
  -- Catch stale leave credits after a request was edited, revoked or deleted.
  SELECT employee_id, make_date(year, month, 1) FROM public.time_tracking_summary WHERE leave_days > 0
), entries AS (
  SELECT p.employee_id, p.month_start, te.date, te.hours, te.status,
    lower(coalesce(te.hour_type, 'regular')) AS hour_type, c.day IS NOT NULL AS on_leave,
    coalesce(c.day IS NOT NULL AND te.hour_type = 'regular'
      AND te.clock_in = time '09:00' AND te.clock_out = time '17:00'
      AND te.notes LIKE 'Standard hours filled by admin:%', false) AS generated_on_leave
  FROM periods p
  JOIN public.time_entries te ON te.employee_id = p.employee_id
    AND te.date >= p.month_start AND te.date < p.month_start + interval '1 month'
  LEFT JOIN covered c ON c.employee_id = te.employee_id AND c.day = te.date
), leave_dates AS (
  SELECT employee_id, day FROM covered
  UNION
  SELECT employee_id, date FROM entries
  WHERE status = 'approved' AND hour_type IN ('on_leave', 'vacation', 'sick_leave')
), expected AS (
  SELECT p.employee_id, p.month_start,
    (SELECT count(*) FROM leave_dates ld WHERE ld.employee_id = p.employee_id
      AND ld.day >= p.month_start AND ld.day < p.month_start + interval '1 month')::numeric(4,1) AS leave_days,
    w.days_worked, w.regular::numeric(6,1) AS regular_hours,
    (w.overtime + l.overtime)::numeric(6,1) AS overtime_hours,
    (w.holiday + l.holiday)::numeric(6,1) AS holiday_overtime_hours,
    (w.regular + w.overtime + l.overtime + w.holiday + l.holiday)::numeric(6,1) AS total_hours,
    w.generated_rows, w.approved_generated_rows, w.preserved_regular_rows, w.preserved_premium_rows
  FROM periods p
  JOIN public.employees e ON e.id = p.employee_id
  CROSS JOIN LATERAL (
    SELECT count(DISTINCT date) FILTER (WHERE NOT on_leave AND counted) AS days_worked,
      coalesce(sum(hours) FILTER (WHERE NOT on_leave AND counted AND NOT premium), 0) AS regular,
      coalesce(sum(hours) FILTER (WHERE counted AND hour_type IN ('weekend', 'bonus', 'overtime')), 0) AS overtime,
      coalesce(sum(hours) FILTER (WHERE counted AND hour_type = 'holiday'), 0) AS holiday,
      count(*) FILTER (WHERE generated_on_leave) AS generated_rows,
      count(*) FILTER (WHERE generated_on_leave AND status = 'approved') AS approved_generated_rows,
      count(*) FILTER (WHERE on_leave AND counted AND NOT premium AND NOT generated_on_leave) AS preserved_regular_rows,
      count(*) FILTER (WHERE on_leave AND counted AND premium) AS preserved_premium_rows
    FROM (
      SELECT en.*, status IN ('pending', 'approved')
        AND hour_type NOT IN ('on_leave', 'vacation', 'sick_leave') AS counted,
        hour_type IN ('weekend', 'bonus', 'overtime', 'holiday') AS premium
      FROM entries en WHERE en.employee_id = p.employee_id AND en.month_start = p.month_start
    ) rows
  ) w
  CROSS JOIN LATERAL (
    SELECT coalesce(sum(hours) FILTER (WHERE overtime_type IS DISTINCT FROM 'holiday'), 0) AS overtime,
      coalesce(sum(hours) FILTER (WHERE overtime_type = 'holiday'), 0) AS holiday
    FROM public.overtime_logs ol WHERE ol.employee_id = p.employee_id
      AND ol.date >= p.month_start AND ol.date < p.month_start + interval '1 month'
      AND ol.status IN ('pending', 'approved')
  ) l
), compared AS (
  SELECT ex.*, s.id IS NULL AS summary_missing,
    s.leave_days AS before_leave, s.days_worked AS before_worked,
    s.regular_hours AS before_regular, s.total_hours AS before_hours,
    (s.days_worked, s.leave_days, s.regular_hours, s.overtime_hours, s.holiday_overtime_hours, s.total_hours, s.attendance_rate)
      IS DISTINCT FROM
    (ex.days_worked, ex.leave_days, ex.regular_hours, ex.overtime_hours, ex.holiday_overtime_hours, ex.total_hours,
     least((ex.days_worked + ex.leave_days) / 22::numeric * 100, 100)::numeric(5,2)) AS summary_differs
  FROM expected ex
  LEFT JOIN public.time_tracking_summary s ON s.employee_id = ex.employee_id
    AND s.year = extract(year FROM ex.month_start) AND s.month = extract(month FROM ex.month_start)
), effects AS (
  SELECT * FROM compared WHERE summary_differs OR generated_rows > 0
    OR preserved_regular_rows > 0 OR preserved_premium_rows > 0
), monthly AS (
  SELECT month_start, count(DISTINCT employee_id) FILTER (WHERE summary_differs OR generated_rows > 0) AS affected_employees,
    count(*) FILTER (WHERE summary_differs) AS differing_summaries,
    count(*) FILTER (WHERE summary_missing) AS missing_summaries,
    count(*) FILTER (WHERE before_leave IS DISTINCT FROM leave_days) AS leave_day_mismatches,
    count(*) FILTER (WHERE before_worked IS DISTINCT FROM days_worked) AS worked_day_mismatches,
    count(*) FILTER (WHERE before_hours IS DISTINCT FROM total_hours) AS total_hour_mismatches,
    sum(generated_rows) AS generated_rows, sum(approved_generated_rows) AS approved_generated_rows,
    sum(preserved_regular_rows) AS preserved_regular_rows, sum(preserved_premium_rows) AS preserved_premium_rows,
    sum(before_leave) AS before_leave, sum(leave_days) AS expected_leave,
    sum(before_worked) AS before_worked, sum(days_worked) AS expected_worked,
    sum(before_regular) AS before_regular, sum(regular_hours) AS expected_regular,
    sum(before_hours) AS before_hours, sum(total_hours) AS expected_hours
  FROM effects GROUP BY month_start
)
SELECT jsonb_build_object(
  'audited_month_from', (SELECT min(month_start) FROM periods),
  'audited_month_through', (SELECT max(month_start) FROM periods),
  'audited_employee_months', (SELECT count(*) FROM compared),
  'approved_requests', (SELECT count(*) FROM approved),
  'cross_month_requests', (SELECT count(*) FROM approved WHERE date_trunc('month', start_date) <> date_trunc('month', end_date)),
  'overlapping_approved_weekdays', (SELECT count(*) FROM covered WHERE requests > 1),
  'approved_requests_without_employee', (SELECT count(*) FROM approved a WHERE NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = a.employee_id)),
  'affected_employees', (SELECT count(DISTINCT employee_id) FROM effects WHERE summary_differs OR generated_rows > 0),
  'by_month', coalesce((SELECT jsonb_agg(to_jsonb(m) ORDER BY m.month_start) FROM monthly m), '[]'::jsonb)
) AS attendance_reconciliation;
