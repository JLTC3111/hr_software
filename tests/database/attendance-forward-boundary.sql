-- Represent the additional restrictive boundary on the shared production DB.
CREATE SCHEMA icue_support;
CREATE FUNCTION icue_support.is_customer() RETURNS boolean LANGUAGE sql STABLE SET search_path = ''
AS $$ SELECT auth.uid() = '90000000-0000-0000-0000-000000000012'::uuid $$;
GRANT USAGE ON SCHEMA icue_support TO authenticated;
CREATE POLICY customer_boundary_select ON public.time_tracking_summary AS RESTRICTIVE
  FOR SELECT TO authenticated USING (NOT coalesce((SELECT icue_support.is_customer()), false));

INSERT INTO auth.users (id,email) VALUES
 ('90000000-0000-0000-0000-000000000011','attendance-admin@example.test'),
 ('90000000-0000-0000-0000-000000000012','attendance-customer@example.test');
INSERT INTO public.hr_users (id,email,first_name,role,department,is_active,employee_id) VALUES
 ('90000000-0000-0000-0000-000000000011','attendance-admin@example.test','Admin','admin','Beta',true,NULL),
 ('90000000-0000-0000-0000-000000000012','attendance-customer@example.test','Customer','manager','Alpha',true,NULL);
INSERT INTO public.time_entries (employee_id,date,clock_in,clock_out,hours,hour_type,status,notes) VALUES
 ('att-outside','2026-11-10','09:00','17:00',8,'regular','approved','Manual fixture'),
 ('att-inactive','2026-11-10','09:00','17:00',8,'regular','approved','Manual fixture');
