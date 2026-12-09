-- Phase 1/5 runtime guarantees (SPEC §14.1, §16.3, §16.7). Each one names the failure it prevents.

-- 1. Active version must belong to the same agent and workspace.
-- Prevents: activating another agent's (or another workspace's) version. Declared here because
-- agents and agent_versions reference each other.
ALTER TABLE agents ADD CONSTRAINT agents_active_version_fk
  FOREIGN KEY (workspace_id, id, active_version_id)
  REFERENCES agent_versions (workspace_id, agent_id, id);
--> statement-breakpoint

-- 2. A refund made by a tool call points at that tool call, in the same workspace.
-- Prevents: a refund being attributed to another workspace's tool call.
ALTER TABLE refunds ADD CONSTRAINT refunds_tool_call_fk
  FOREIGN KEY (workspace_id, tool_call_id) REFERENCES tool_calls (workspace_id, id) ON DELETE CASCADE;
--> statement-breakpoint

-- 3. Versions and version events never change (SPEC §14.1, D22 in SPEC §22).
-- Prevents: rewriting what an agent version is, or the history of what was activated and why.
-- The only delete allowed is the cascade from deleting the whole workspace (demo and eval-sandbox
-- cleanup, SPEC §10.11): by the time the cascade reaches these rows, the workspace row is gone.
CREATE OR REPLACE FUNCTION reject_change_unless_workspace_deleted() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM workspaces WHERE id = OLD.workspace_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION '% on % is not allowed: rows are immutable', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER agent_versions_immutable
  BEFORE UPDATE OR DELETE ON agent_versions
  FOR EACH ROW EXECUTE FUNCTION reject_change_unless_workspace_deleted();
--> statement-breakpoint
CREATE TRIGGER agent_versions_no_truncate
  BEFORE TRUNCATE ON agent_versions
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();
--> statement-breakpoint
CREATE TRIGGER agent_version_events_immutable
  BEFORE UPDATE OR DELETE ON agent_version_events
  FOR EACH ROW EXECUTE FUNCTION reject_change_unless_workspace_deleted();
--> statement-breakpoint
CREATE TRIGGER agent_version_events_no_truncate
  BEFORE TRUNCATE ON agent_version_events
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();
--> statement-breakpoint

-- 4. Fault injection only in demo and eval-sandbox workspaces (SPEC §9.8, B8).
-- Prevents: making real tool calls fail in a standard workspace.
CREATE OR REPLACE FUNCTION fault_injections_sandbox_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM workspaces WHERE id = NEW.workspace_id AND kind IN ('demo', 'eval_sandbox')
  ) THEN
    RAISE EXCEPTION 'fault injection is only allowed in demo and eval sandbox workspaces'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fault_injections_sandbox_only';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER fault_injections_sandbox_only
  BEFORE INSERT OR UPDATE ON fault_injections
  FOR EACH ROW EXECUTE FUNCTION fault_injections_sandbox_only();
--> statement-breakpoint

-- 5. Grants for the app role, now covering the runtime tables (replaces the earlier version).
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

  -- Append-only for the app: read and insert, never change or delete. Workspace cleanup still works,
  -- because foreign-key cascades run with the table owner's rights.
  REVOKE UPDATE, DELETE, TRUNCATE ON privilege_probe FROM app_user;
  REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM app_user;
  REVOKE UPDATE, DELETE, TRUNCATE ON refunds FROM app_user;
  REVOKE UPDATE, DELETE, TRUNCATE ON agent_versions FROM app_user;
  REVOKE UPDATE, DELETE, TRUNCATE ON agent_version_events FROM app_user;
END;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION apply_app_grants() FROM PUBLIC;
--> statement-breakpoint
SELECT apply_app_grants();
