-- 263: least privilege for SECURITY DEFINER trigger functions in schema public.
--
-- A trigger function is never called directly. PostgreSQL checks EXECUTE only when a trigger is CREATED, never when it fires,
-- so existing triggers keep firing for every role that may write the table after this migration. EXECUTE held by any other role
-- (PUBLIC by default, plus the platform's default grants) only lets that role attach the function to a table it owns, such as its
-- own temporary table, and run it with the function owner's privileges. After this migration only the function's owner holds
-- EXECUTE on these functions.
--
-- Known targets in the migration set: public.sync_work_order_vendor_cost() (115) and public.guard_inspection_room_state() (223).
-- The loop also covers any other SECURITY DEFINER trigger function in public that a live database may hold. It is idempotent,
-- changes no function body, owner or trigger, and ends with a post-condition that fails the migration if any non-owner EXECUTE
-- remains.

DO $$
DECLARE
  v_fn record;
  v_grantee text;
BEGIN
  FOR v_fn IN
    SELECT p.oid, p.oid::pg_catalog.regprocedure::pg_catalog.text AS sig, p.proowner
      FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'public'::pg_catalog.regnamespace
       AND p.prosecdef
       AND p.prorettype = 'pg_catalog.trigger'::pg_catalog.regtype
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_fn.sig);
    FOR v_grantee IN
      SELECT DISTINCT pg_catalog.quote_ident(r.rolname)
        FROM pg_catalog.pg_proc p2, pg_catalog.aclexplode(p2.proacl) a
        JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
       WHERE p2.oid = v_fn.oid AND a.grantee <> v_fn.proowner
    LOOP
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %s', v_fn.sig, v_grantee);
    END LOOP;
  END LOOP;

  IF EXISTS (
    SELECT 1
      FROM pg_catalog.pg_proc p, pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
     WHERE p.pronamespace = 'public'::pg_catalog.regnamespace
       AND p.prosecdef
       AND p.prorettype = 'pg_catalog.trigger'::pg_catalog.regtype
       AND a.privilege_type = 'EXECUTE'
       AND a.grantee <> p.proowner
  ) THEN
    RAISE EXCEPTION '263: a SECURITY DEFINER trigger function in public still grants EXECUTE to a role other than its owner';
  END IF;
END
$$;
