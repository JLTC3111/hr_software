-- Exercise the forward fix without applying the historical backfill first.
INSERT INTO public.time_entries (employee_id,date,clock_in,clock_out,hours,hour_type,status,notes) VALUES
 ('att-a','2026-11-30','09:00','17:00',8,'regular','approved','Standard hours filled by admin: Fixture'),
 ('att-a','2026-12-01','09:00','17:00',8,'regular','approved','Standard hours filled by admin: Fixture'),
 ('att-a','2026-11-30','08:00','14:00',6,'regular','pending','Live punch'),
 ('att-a','2026-11-30','18:00','20:00',2,'overtime','approved','Premium fixture'),
 ('att-a','2026-12-01','18:00','20:00',2,'bonus','approved','Premium fixture'),
 ('att-a','2026-12-01','20:00','21:00',1,'holiday','approved','Premium fixture'),
 ('att-a','2026-12-02','09:00','17:00',8,'regular','approved','Manual exact'),
 ('att-a','2026-12-05','09:00','17:00',8,'weekend','approved','Weekend fixture');
INSERT INTO public.overtime_logs (employee_id,date,hours,overtime_type,status,reason) VALUES
 ('att-a','2026-11-30',1,'holiday','pending','Counted log'),
 ('att-a','2026-12-01',50,'regular','rejected','Excluded log');

SET SESSION AUTHORIZATION authenticator;
SET ROLE authenticated;
SET request.jwt.claims = '{"role":"authenticated","sub":"90000000-0000-0000-0000-000000000001"}';
SELECT attendance_audit.denied($sql$INSERT INTO public.leave_requests(employee_id,leave_type,start_date,end_date,status)
  VALUES ('att-a','annual','2026-11-30','2026-12-01','approved')$sql$, 'Employee cannot insert approved coverage directly');
INSERT INTO public.leave_requests (employee_id,leave_type,start_date,end_date,status,reason)
 VALUES ('att-a','annual','2026-11-30','2026-12-01','pending','Forward cross-month');
SELECT attendance_audit.assert((SELECT count(*) = 2 FROM public.time_entries WHERE notes = 'Standard hours filled by admin: Fixture')
 AND (SELECT leave_days = 0 FROM public.time_tracking_summary WHERE employee_id='att-a' AND year=2026 AND month=11),
 'Pending submission leaves generated rows and totals intact');

SET request.jwt.claims = '{"role":"authenticated","sub":"90000000-0000-0000-0000-000000000003"}';
UPDATE public.leave_requests SET status='rejected' WHERE reason='Forward cross-month';
SELECT attendance_audit.assert((SELECT count(*) = 2 FROM public.time_entries WHERE notes = 'Standard hours filled by admin: Fixture'),
 'Rejection preserves both generated rows');
UPDATE public.leave_requests SET status='approved' WHERE reason='Forward cross-month';
SELECT attendance_audit.assert(NOT EXISTS(SELECT 1 FROM public.time_entries WHERE notes='Standard hours filled by admin: Fixture')
 AND EXISTS(SELECT 1 FROM public.time_entries WHERE notes='Live punch')
 AND (SELECT leave_days=1 AND days_worked=0 AND regular_hours=0 AND total_hours=3 FROM public.time_tracking_summary
      WHERE employee_id='att-a' AND year=2026 AND month=11)
 AND (SELECT leave_days=1 AND days_worked=2 AND regular_hours=8 AND total_hours=19 FROM public.time_tracking_summary
      WHERE employee_id='att-a' AND year=2026 AND month=12), 'Approval splits Nov/Dec, cleans only generated work, preserves counted premium entries and logs');

SET request.jwt.claims = '{"role":"authenticated","sub":"90000000-0000-0000-0000-000000000001"}';
SELECT attendance_audit.denied($sql$UPDATE public.leave_requests SET end_date='2026-12-02' WHERE reason='Forward cross-month'$sql$,
  'Employee cannot extend approved coverage through the table API');
SELECT attendance_audit.denied($sql$DELETE FROM public.leave_requests WHERE reason='Forward cross-month'$sql$,
  'Employee cannot delete approved coverage');
SET request.jwt.claims = '{"role":"service_role","sub":"90000000-0000-0000-0000-000000000001"}';
SELECT attendance_audit.denied($sql$SELECT public.update_time_tracking_summary('att-outside',11,2026)$sql$,
  'An authenticated SQL role cannot elevate a refresh by changing the claim');

SET request.jwt.claims = '{"role":"authenticated","sub":"90000000-0000-0000-0000-000000000003"}';
INSERT INTO public.leave_requests (employee_id,leave_type,start_date,end_date,status,reason)
 VALUES ('att-a','annual','2026-12-01','2026-12-06','approved','Overlap and weekend');
SELECT attendance_audit.assert((SELECT leave_days=4 AND regular_hours=0 AND days_worked=1 AND total_hours=11
 FROM public.time_tracking_summary WHERE employee_id='att-a' AND year=2026 AND month=12)
 AND EXISTS(SELECT 1 FROM public.time_entries WHERE notes='Manual exact')
 AND EXISTS(SELECT 1 FROM public.time_entries WHERE notes='Weekend fixture'), 'Overlapping weekdays count once while manual exact and weekend rows are preserved');
UPDATE public.leave_requests SET start_date='2026-12-02',end_date='2026-12-02' WHERE reason='Overlap and weekend';
SELECT attendance_audit.assert((SELECT leave_days=2 FROM public.time_tracking_summary WHERE employee_id='att-a' AND year=2026 AND month=12),
 'Editing one approval recalculates dates still covered by the other');
UPDATE public.leave_requests SET status='pending' WHERE reason='Forward cross-month';
SELECT attendance_audit.assert((SELECT leave_days=0 AND days_worked=1 AND total_hours=9 FROM public.time_tracking_summary
 WHERE employee_id='att-a' AND year=2026 AND month=11), 'Revocation re-enables existing work without creating generated rows');
DELETE FROM public.leave_requests WHERE reason='Overlap and weekend';
SELECT attendance_audit.assert((SELECT leave_days=0 AND regular_hours=8 AND total_hours=19 FROM public.time_tracking_summary
 WHERE employee_id='att-a' AND year=2026 AND month=12), 'Deleting or revoking approval releases the old dates');

INSERT INTO public.time_entries (employee_id,date,clock_in,clock_out,hours,hour_type,status,notes)
 VALUES ('att-b','2026-11-27','09:00','17:00',8,'regular','approved','Standard hours filled by admin: single day');
INSERT INTO public.leave_requests (employee_id,leave_type,start_date,end_date,status,reason)
 VALUES ('att-b','annual','2026-11-27','2026-11-27','approved','Single weekday');
SELECT attendance_audit.assert(NOT EXISTS(SELECT 1 FROM public.time_entries WHERE notes='Standard hours filled by admin: single day')
 AND (SELECT leave_days=1 AND days_worked=0 AND total_hours=0 FROM public.time_tracking_summary
      WHERE employee_id='att-b' AND year=2026 AND month=11), 'Single-day approval removes generated hours and refreshes its month');

INSERT INTO public.leave_requests (employee_id,leave_type,start_date,end_date,status,reason)
 VALUES ('att-b','annual','2026-12-31','2027-02-01','approved','Three months');
SELECT attendance_audit.assert((SELECT array_agg(leave_days ORDER BY year,month)=ARRAY[1,21,1]::numeric[]
 FROM public.time_tracking_summary WHERE employee_id='att-b' AND ((year=2026 AND month=12) OR (year=2027 AND month IN (1,2)))),
 'Three-month leave is attributed to each month across the year boundary');
INSERT INTO public.time_entries(employee_id,date,clock_in,clock_out,hours,hour_type,status,notes)
 SELECT 'att-b','2027-02-01','09:00','17:00',8,'regular','approved','Standard hours filled by admin: repeated guard' FROM generate_series(1,2);
SELECT attendance_audit.assert(NOT EXISTS(SELECT 1 FROM public.time_entries WHERE notes='Standard hours filled by admin: repeated guard'),
 'Repeated standard fills cannot regenerate covered weekdays');
UPDATE public.leave_requests SET status='approved',reason='Three months replay' WHERE reason='Three months';
SELECT attendance_audit.assert((SELECT leave_days=21 FROM public.time_tracking_summary WHERE employee_id='att-b' AND year=2027 AND month=1),
 'Repeating an approved write keeps existing coverage');

SET request.jwt.claims = '{"role":"authenticated","sub":"90000000-0000-0000-0000-000000000011"}';
INSERT INTO public.employees (id,name,email) VALUES ('att-delete','Delete Fixture','attendance-delete@example.test');
INSERT INTO public.time_entries (employee_id,date,clock_in,clock_out,hours,status) VALUES ('att-delete','2026-11-10','09:00','17:00',8,'approved');
SELECT attendance_audit.assert(EXISTS(SELECT 1 FROM public.time_tracking_summary WHERE employee_id='att-delete'), 'Admin writes create the derived summary');
DELETE FROM public.employees WHERE id='att-delete';
SELECT attendance_audit.assert(NOT EXISTS(SELECT 1 FROM public.time_tracking_summary WHERE employee_id='att-delete'), 'Employee delete cascades to summary without a direct write grant');
RESET ROLE;
RESET SESSION AUTHORIZATION;

SELECT count(*) || ' forward approval and data-safety assertions passed' FROM attendance_audit.results;
