-- ezlogs-nextjs: remove what `npx ezlogs-nextjs install-triggers` added (0.4.35).
--
-- Drops the ezlogs_audit / ezlogs_audit_bulk triggers on every table, the
-- ezlogs_audit_log table (the changes not yet sent go with it) and the
-- ezlogs_* functions the install made. Nothing of your app's own tables or
-- rows is changed. Safe to run again. Run it with the role that installed
-- the triggers (the tables' owner).
--
-- It runs as one transaction, and a table whose trigger it dropped stays
-- locked until it ends. So it waits at most 100 ms for each table's lock and
-- stops at the first table it cannot lock in that time: your app's queries on
-- the tables already done wait only that long. The busy table and the tables
-- after it are left as they are, with the log table and the functions their
-- triggers write with, so they keep working; running this again carries on.
-- A WARNING names the busy table: a long or idle transaction on it (or on one
-- of its partitions) holds every run up until it ends.
DO $$
DECLARE
  r record;
  busy text;
BEGIN
  PERFORM set_config('lock_timeout', '100ms', true);

  -- A partitioned table's trigger first: the copies on its partitions go
  -- with it (dropping a copy on its own is refused).
  FOR r IN
    SELECT t.tgname, t.tgrelid::regclass AS rel
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_proc f ON f.oid = t.tgfoid
     WHERE t.tgname IN ('ezlogs_audit', 'ezlogs_audit_bulk') AND NOT t.tgisinternal
       AND f.pronamespace = 'public'::regnamespace
       AND f.proname IN ('ezlogs_audit_trigger', 'ezlogs_audit_overflow')
     ORDER BY c.relkind <> 'p', c.relispartition
  LOOP
    BEGIN
      EXECUTE format('DROP TRIGGER IF EXISTS %I ON %s', r.tgname, r.rel);
    EXCEPTION
      WHEN lock_not_available THEN
        busy := r.rel::text;
        EXIT;
      WHEN dependent_objects_still_exist OR undefined_object OR undefined_table THEN
        NULL;   -- already gone with its parent's
    END;
  END LOOP;

  IF busy IS NOT NULL THEN
    RAISE WARNING 'ezlogs: % was busy; it and the tables not reached yet were left as they were (run this again)', busy;
    RETURN;
  END IF;

  BEGIN
    DROP TABLE IF EXISTS public.ezlogs_audit_log;
  EXCEPTION WHEN lock_not_available THEN
    RAISE WARNING 'ezlogs: ezlogs_audit_log was busy, left as it was (run this again)';
    RETURN;
  END;

  -- Every version's functions, each overload, by name: only these names.
  FOR r IN
    SELECT p.oid::regprocedure AS fn
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proname IN ('ezlogs_audit_trigger', 'ezlogs_audit_overflow', 'ezlogs_track', 'ezlogs_untrack',
                         'ezlogs_is_sensitive_key', 'ezlogs_patterns_version', 'ezlogs_strip_sensitive',
                         'ezlogs_is_one_time_code_column', 'ezlogs_strip_sensitive_row',
                         'ezlogs_statement_tag', 'ezlogs_request_correlation_id', 'ezlogs_cap_values',
                         'ezlogs_cap_row')
  LOOP
    EXECUTE format('DROP FUNCTION IF EXISTS %s', r.fn);
  END LOOP;
END $$;

-- What is left: nothing once it finished.
SELECT count(*)::int AS ezlogs_left
  FROM (SELECT 1 FROM pg_trigger t JOIN pg_proc f ON f.oid = t.tgfoid
         WHERE t.tgname IN ('ezlogs_audit', 'ezlogs_audit_bulk') AND NOT t.tgisinternal
           AND f.pronamespace = 'public'::regnamespace
           AND f.proname IN ('ezlogs_audit_trigger', 'ezlogs_audit_overflow')
        UNION ALL SELECT 1 WHERE to_regclass('public.ezlogs_audit_log') IS NOT NULL) left_over;
