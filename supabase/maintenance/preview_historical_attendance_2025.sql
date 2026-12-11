-- SELECT-only comparison of October–December 2025. Keep raw identifiers and
-- notes inside PostgreSQL. Uses the same calculator and cleanup predicate as
-- repair_approved_leave.sql, which remains the approval-gated apply path.
WITH months(month_start, month_number) AS (
  VALUES (date '2025-10-01', 10), (date '2025-11-01', 11), (date '2025-12-01', 12)
), periods AS (
  SELECT s.employee_id, m.month_start, m.month_number
    FROM public.time_tracking_summary s JOIN months m ON s.year = 2025 AND s.month = m.month_number
  UNION
  SELECT te.employee_id, m.month_start, m.month_number FROM months m
    JOIN public.time_entries te ON te.date >= m.month_start AND te.date < m.month_start + interval '1 month'
    WHERE te.status IN ('pending', 'approved')
  UNION
  SELECT ol.employee_id, m.month_start, m.month_number FROM months m
    JOIN public.overtime_logs ol ON ol.date >= m.month_start AND ol.date < m.month_start + interval '1 month'
    WHERE ol.status IN ('pending', 'approved')
  UNION
  SELECT lr.employee_id, m.month_start, m.month_number FROM months m
    JOIN public.leave_requests lr ON lr.start_date < m.month_start + interval '1 month' AND lr.end_date >= m.month_start
    WHERE lr.status = 'approved'
), compared AS (
  SELECT p.employee_id, p.month_start, s.id IS NOT NULL AS has_summary, s.total_hours AS stored_hours,
    to_jsonb(s) - ARRAY['id','employee_id','month','year','created_at','updated_at'] AS before,
    to_jsonb(t) AS expected, g.generated_rows,
    (coalesce(s.leave_days, 0) > 0 OR g.approved_in_period) AS leave_repair_scope
  FROM periods p
  JOIN public.employees e ON e.id = p.employee_id
  LEFT JOIN public.time_tracking_summary s ON s.employee_id = p.employee_id AND s.year = 2025 AND s.month = p.month_number
  CROSS JOIN LATERAL private.calculate_time_tracking_summary(p.employee_id, p.month_number, 2025) t
  CROSS JOIN LATERAL (
    WITH approved AS (
      SELECT start_date, end_date FROM public.leave_requests
      WHERE employee_id = p.employee_id AND status = 'approved'
        AND start_date < p.month_start + interval '1 month' AND end_date >= p.month_start
    )
    SELECT EXISTS (SELECT FROM approved) AS approved_in_period,
      (SELECT count(*) FROM public.time_entries te WHERE te.employee_id = p.employee_id
        AND te.date >= p.month_start AND te.date < p.month_start + interval '1 month'
        AND extract(isodow FROM te.date) BETWEEN 1 AND 5
        AND te.hour_type = 'regular' AND te.clock_in = time '09:00' AND te.clock_out = time '17:00'
        AND te.notes LIKE 'Standard hours filled by admin:%'
        AND EXISTS (SELECT FROM approved a WHERE te.date BETWEEN a.start_date AND a.end_date)) AS generated_rows
  ) g
), classified AS (
  SELECT c.*, CASE
    WHEN has_summary AND before = expected THEN 'matches'
    WHEN NOT has_summary AND expected @> '{"total_hours":0,"days_worked":0,"leave_days":0}' THEN 'no_summary_or_counted_activity'
    WHEN NOT has_summary THEN 'missing_summary'
    WHEN stored_hours IS NULL AND expected @> '{"total_hours":0}'
      AND before - 'total_hours' = expected - 'total_hours' THEN 'legacy_null_consistent_with_zero_hours'
    WHEN stored_hours IS NULL AND expected @> '{"total_hours":0,"days_worked":0,"leave_days":0}'
      AND generated_rows = 0 THEN 'no_counted_source_for_null'
    ELSE 'source_comparison_difference'
  END AS finding
  FROM compared c
), identified AS (
  SELECT c.*, dense_rank() OVER (ORDER BY employee_id) AS employee_ref FROM classified c
), monthly AS (
  SELECT m.month_start, count(i.employee_id) FILTER (WHERE i.has_summary) AS summaries,
    count(i.employee_id) FILTER (WHERE i.has_summary AND i.stored_hours IS NULL) AS null_totals,
    count(i.employee_id) FILTER (WHERE i.finding IN ('source_comparison_difference','missing_summary')) AS source_differences,
    count(i.employee_id) FILTER (WHERE i.finding = 'legacy_null_consistent_with_zero_hours') AS legacy_null_matches_zero,
    count(i.employee_id) FILTER (WHERE i.finding = 'no_counted_source_for_null') AS nulls_without_counted_source,
    coalesce(sum(i.generated_rows), 0) AS eligible_generated_rows
  FROM months m LEFT JOIN identified i USING (month_start) GROUP BY m.month_start
)
SELECT jsonb_build_object(
  'by_month', (SELECT jsonb_agg(to_jsonb(m) ORDER BY month_start) FROM monthly m),
  'review', coalesce((SELECT jsonb_agg(to_jsonb(i) - ARRAY['employee_id','stored_hours','has_summary']
    ORDER BY month_start, employee_ref) FROM identified i
    WHERE generated_rows > 0 OR finding NOT IN ('matches','no_summary_or_counted_activity')), '[]'::jsonb)
) AS historical_preview;
