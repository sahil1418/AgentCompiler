-- Grants for the restricted app role (SPEC §16.7, D19).
--
-- Why: the app's own queries run as app_user, which owns nothing. Tables that must never change
-- (agent_versions, agent_version_events, audit_log from phase 1 on) get no UPDATE/DELETE for app_user,
-- so even a bug in our query code cannot rewrite history. Migrations run as the owner role.
--
-- apply_app_grants() is the single place that defines what app_user may do. Every later migration
-- that adds tables replaces this function (CREATE OR REPLACE) and calls it again. It is also called
-- by `npm run db:create-app-role`, so the order "migrate, then create role" works as well as the reverse.
-- If app_user doesn't exist yet (e.g. in CI), it does nothing.
CREATE OR REPLACE FUNCTION apply_app_grants() RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    RAISE NOTICE 'app_user does not exist yet; grants skipped';
    RETURN;
  END IF;

  GRANT USAGE ON SCHEMA public TO app_user;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user;

  -- /readyz reads the migration journal to check that migrations are current.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'drizzle') THEN
    GRANT USAGE ON SCHEMA drizzle TO app_user;
    GRANT SELECT ON ALL TABLES IN SCHEMA drizzle TO app_user;
  END IF;

  -- Append-only tables: app_user may read and insert, never change or delete.
  REVOKE UPDATE, DELETE, TRUNCATE ON privilege_probe FROM app_user;
END;
$$;
--> statement-breakpoint
-- Only the owner (who runs migrations) should call this.
REVOKE EXECUTE ON FUNCTION apply_app_grants() FROM PUBLIC;
--> statement-breakpoint
SELECT apply_app_grants();
