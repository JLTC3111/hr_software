-- Apply in one short transaction. Preserve the deployed calculation until the
-- separate leave migration. No existing summaries are refreshed in this phase.
SET LOCAL lock_timeout = '5s';

DO $migration$
BEGIN
  IF pg_catalog.to_regprocedure('private.recompute_time_tracking_summary(text,integer,integer)') IS NULL THEN
    IF pg_catalog.to_regprocedure('private.refresh_time_tracking_summary(text,integer,integer)') IS NOT NULL THEN
      RAISE EXCEPTION 'Inspect the existing private summary wrapper before replacing it';
    END IF;
    ALTER FUNCTION public.update_time_tracking_summary(text, integer, integer) SET SCHEMA private;
    ALTER FUNCTION private.update_time_tracking_summary(text, integer, integer) RENAME TO recompute_time_tracking_summary;
    ALTER FUNCTION private.recompute_time_tracking_summary(text, integer, integer) SECURITY INVOKER;
  END IF;
END;
$migration$;

REVOKE ALL ON FUNCTION private.recompute_time_tracking_summary(text, integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;

-- Only this private entry point bypasses RLS to write the derived table. It
-- calculates values from trusted rows after authorizing the original caller.
CREATE OR REPLACE FUNCTION private.refresh_time_tracking_summary(p_employee_id text, p_month integer, p_year integer)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $refresh$
DECLARE
  caller_role text := coalesce(nullif(pg_catalog.current_setting('role', true), 'none'), session_user);
BEGIN
  IF caller_role = 'authenticated' THEN
    IF (SELECT auth.uid()) IS NULL
       OR (SELECT auth.jwt() ->> 'is_anonymous') = 'true'
       OR NOT coalesce(p_employee_id = (SELECT private.current_employee_id())
                       OR private.can_manage_employee(p_employee_id), false) THEN
      RAISE EXCEPTION 'Attendance summary is outside the current user scope' USING ERRCODE = '42501';
    END IF;
    -- The shared production project has a restrictive customer boundary on
    -- the source and summary tables. Mirror it before bypassing RLS.
    IF pg_catalog.to_regprocedure('icue_support.is_customer()') IS NOT NULL THEN
      IF (SELECT icue_support.is_customer()) THEN
        RAISE EXCEPTION 'Attendance summary is outside the current user scope' USING ERRCODE = '42501';
      END IF;
    END IF;
  ELSIF caller_role NOT IN ('postgres', 'supabase_admin', 'service_role') THEN
    RAISE EXCEPTION 'Attendance summary is outside the current user scope' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('hr.attendance:' || p_employee_id, 0));
  IF EXISTS (SELECT 1 FROM public.employees WHERE id = p_employee_id) THEN
    PERFORM private.recompute_time_tracking_summary(p_employee_id, p_month, p_year);
  END IF;
END;
$refresh$;

REVOKE ALL ON FUNCTION private.refresh_time_tracking_summary(text, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.refresh_time_tracking_summary(text, integer, integer) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.update_time_tracking_summary(p_employee_id text, p_month integer, p_year integer)
RETURNS void
LANGUAGE sql SECURITY INVOKER SET search_path = ''
AS $rpc$
  SELECT private.refresh_time_tracking_summary(p_employee_id, p_month, p_year);
$rpc$;

REVOKE ALL ON FUNCTION public.update_time_tracking_summary(text, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_time_tracking_summary(text, integer, integer) TO authenticated, service_role;

-- Keep the shared project's restrictive policies. Replace only the permissive
-- summary policies and use the existing HR identity and manager relationships.
ALTER TABLE public.time_tracking_summary ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow all to read summary" ON public.time_tracking_summary;
DROP POLICY IF EXISTS "Allow authenticated to insert summary" ON public.time_tracking_summary;
DROP POLICY IF EXISTS "Allow authenticated to update summary" ON public.time_tracking_summary;
DROP POLICY IF EXISTS compat_authenticated_delete ON public.time_tracking_summary;
DROP POLICY IF EXISTS summary_scoped_read ON public.time_tracking_summary;
CREATE POLICY summary_scoped_read ON public.time_tracking_summary FOR SELECT TO authenticated
  USING (
    (SELECT auth.jwt() ->> 'is_anonymous') IS DISTINCT FROM 'true'
    AND (employee_id = (SELECT private.current_employee_id()) OR private.can_manage_employee(employee_id))
  );

REVOKE ALL ON TABLE public.time_tracking_summary FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.time_tracking_summary TO authenticated;

-- Legacy invoker entry points need no anonymous access either. Authorized
-- reads of the approved-only view continue to use its original source RLS.
REVOKE ALL ON TABLE public.monthly_attendance_summary FROM PUBLIC, anon;
DO $legacy$
BEGIN
  IF pg_catalog.to_regprocedure('public.check_orphaned_time_entries()') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.check_orphaned_time_entries() FROM PUBLIC, anon;
  END IF;
  IF pg_catalog.to_regprocedure('public.clean_orphaned_records()') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.clean_orphaned_records() FROM PUBLIC, anon;
  END IF;
END;
$legacy$;

NOTIFY pgrst, 'reload schema';
