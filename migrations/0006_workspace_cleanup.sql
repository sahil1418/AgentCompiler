-- Workspace cleanup without giving the app delete rights (SPEC §10.11, D22 in SPEC §22).
--
-- The app connects as app_user, which must not be able to delete workspaces: a workspace delete cascades
-- to agent versions and version events, which allow deletion only once their workspace is gone. So the
-- only way to delete a workspace is this one owner-owned function, which decides by itself, from
-- database time, which workspaces have expired, and only ever picks demo or eval-sandbox workspaces.

-- 1. A workspace's kind and expiry never change after it is created.
-- Prevents: app_user turning a standard workspace into an expired demo one so that cleanup deletes it.
CREATE OR REPLACE FUNCTION workspaces_kind_expiry_immutable() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.kind IS DISTINCT FROM OLD.kind OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'a workspace''s kind and expires_at cannot change after it is created'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER workspaces_kind_expiry_immutable
  BEFORE UPDATE ON workspaces
  FOR EACH ROW EXECUTE FUNCTION workspaces_kind_expiry_immutable();
--> statement-breakpoint

-- 1b. Pin the search_path of every trigger function.
-- Prevents: cleanup failing (or resolving the wrong table) when a cascade from the SECURITY DEFINER
-- cleanup function fires these triggers. They would otherwise inherit its locked-down search_path
-- (pg_catalog, pg_temp) and fail with "relation does not exist".
ALTER FUNCTION refunds_check_before_insert() SET search_path = public, pg_catalog;
--> statement-breakpoint
ALTER FUNCTION refunds_apply_after_insert() SET search_path = public, pg_catalog;
--> statement-breakpoint
ALTER FUNCTION reject_change() SET search_path = public, pg_catalog;
--> statement-breakpoint
ALTER FUNCTION memberships_demo_isolation() SET search_path = public, pg_catalog;
--> statement-breakpoint
ALTER FUNCTION reject_change_unless_workspace_deleted() SET search_path = public, pg_catalog;
--> statement-breakpoint
ALTER FUNCTION fault_injections_sandbox_only() SET search_path = public, pg_catalog;
--> statement-breakpoint
ALTER FUNCTION workspaces_kind_expiry_immutable() SET search_path = public, pg_catalog;
--> statement-breakpoint

-- 2. The cleanup function. No parameters: the caller can't choose what gets deleted.
-- SECURITY DEFINER runs it as the owner (who may delete); the fixed search_path and schema-qualified
-- names stop a caller from substituting their own tables or functions.
-- At most 100 workspaces per call, so one call stays short; the worker calls again if it returns 100.
CREATE OR REPLACE FUNCTION cleanup_expired_workspaces() RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  w record;
  deleted integer := 0;
BEGIN
  FOR w IN
    SELECT id, kind, expires_at
      FROM public.workspaces
     WHERE kind IN ('demo', 'eval_sandbox')
       AND expires_at IS NOT NULL
       AND expires_at <= now()
     ORDER BY expires_at
     LIMIT 100
     FOR UPDATE SKIP LOCKED
  LOOP
    DELETE FROM public.workspaces WHERE id = w.id;
    -- No workspace attached: the workspace no longer exists, but the cleanup itself stays on record.
    INSERT INTO public.audit_log (workspace_id, actor_type, actor_id, action, target_type, target_id, details)
    VALUES (NULL, 'system', 'cleanup', 'workspace_deleted', 'workspace', w.id::text,
            pg_catalog.jsonb_build_object('kind', w.kind, 'expired_at', w.expires_at));
    deleted := deleted + 1;
  END LOOP;
  RETURN deleted;
END;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION cleanup_expired_workspaces() FROM PUBLIC;
--> statement-breakpoint

-- 3. Grants (replaces the earlier version): app_user may no longer delete workspaces directly,
-- and may call the cleanup function.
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

  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'drizzle') THEN
    GRANT USAGE ON SCHEMA drizzle TO app_user;
    GRANT SELECT ON ALL TABLES IN SCHEMA drizzle TO app_user;
  END IF;

  -- Append-only for the app: read and insert, never change or delete. Workspace cleanup still removes
  -- demo rows, because it runs as the owner (SECURITY DEFINER) and foreign-key cascades run as the owner.
  REVOKE UPDATE, DELETE, TRUNCATE ON privilege_probe FROM app_user;
  REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM app_user;
  REVOKE UPDATE, DELETE, TRUNCATE ON refunds FROM app_user;
  REVOKE UPDATE, DELETE, TRUNCATE ON agent_versions FROM app_user;
  REVOKE UPDATE, DELETE, TRUNCATE ON agent_version_events FROM app_user;
  -- Workspaces are deleted only by cleanup_expired_workspaces().
  REVOKE DELETE, TRUNCATE ON workspaces FROM app_user;
  GRANT EXECUTE ON FUNCTION cleanup_expired_workspaces() TO app_user;
END;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION apply_app_grants() FROM PUBLIC;
--> statement-breakpoint
SELECT apply_app_grants();
