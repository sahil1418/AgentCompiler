-- Phase 1 triggers and grants (SPEC §9.8, §16.4, §16.7). Each one names the failure it prevents.

-- 1. Refund amount and consistency (SPEC §8.2.1, D5).
-- Prevents: a refund whose amount isn't quantity × unit price (the AI never supplies money, and neither
-- may a bug), and a refund whose item, order and payment don't belong together. Composite foreign keys
-- already keep all three in the same workspace; this checks they are the same order.
CREATE OR REPLACE FUNCTION refunds_check_before_insert() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  item_order_id uuid;
  item_price integer;
  payment_order_id uuid;
BEGIN
  SELECT order_id, unit_price_paise INTO item_order_id, item_price
    FROM order_items WHERE id = NEW.order_item_id AND workspace_id = NEW.workspace_id;
  SELECT order_id INTO payment_order_id
    FROM payments WHERE id = NEW.payment_id AND workspace_id = NEW.workspace_id;

  IF item_order_id IS DISTINCT FROM NEW.order_id OR payment_order_id IS DISTINCT FROM NEW.order_id THEN
    RAISE EXCEPTION 'refund item, order and payment do not belong together'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_same_order';
  END IF;
  IF NEW.amount_paise <> NEW.quantity * item_price THEN
    RAISE EXCEPTION 'refund amount % must equal quantity % × unit price %', NEW.amount_paise, NEW.quantity, item_price
      USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_amount_matches_units';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER refunds_check_before_insert
  BEFORE INSERT ON refunds
  FOR EACH ROW EXECUTE FUNCTION refunds_check_before_insert();
--> statement-breakpoint

-- 2. Refund totals (SPEC §8.2.1 rule 2).
-- Prevents: refunding more units than were bought, or more money than was paid, even across runs.
-- The UPDATEs below hit the CHECKs on order_items and payments, so an over-refund fails the whole
-- transaction, including the refund insert itself.
CREATE OR REPLACE FUNCTION refunds_apply_after_insert() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE order_items
     SET refunded_quantity = refunded_quantity + NEW.quantity
   WHERE id = NEW.order_item_id AND workspace_id = NEW.workspace_id;
  UPDATE payments
     SET refunded_paise = refunded_paise + NEW.amount_paise,
         status = CASE WHEN refunded_paise + NEW.amount_paise = amount_paise
                       THEN 'refunded' ELSE 'partially_refunded' END
   WHERE id = NEW.payment_id AND workspace_id = NEW.workspace_id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER refunds_apply_after_insert
  AFTER INSERT ON refunds
  FOR EACH ROW EXECUTE FUNCTION refunds_apply_after_insert();
--> statement-breakpoint

-- 3. Rows that must never change.
-- Prevents: rewriting history (audit entries; a refund's amount or item after it was paid out).
-- Grants already deny UPDATE/DELETE to app_user; the trigger also stops the owner role and any
-- future code path. Refund rows may still be deleted by cascade when a demo workspace is cleaned up.
CREATE OR REPLACE FUNCTION reject_change() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '% on % is not allowed: rows are immutable', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER audit_log_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION reject_change();
--> statement-breakpoint
CREATE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();
--> statement-breakpoint
CREATE TRIGGER refunds_no_update
  BEFORE UPDATE ON refunds
  FOR EACH ROW EXECUTE FUNCTION reject_change();
--> statement-breakpoint

-- 4. Demo isolation (SPEC §9.8).
-- Prevents: a demo user gaining access to a real workspace, or a real user being put in a demo
-- workspace (where identities can be switched without a password).
CREATE OR REPLACE FUNCTION memberships_demo_isolation() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  user_demo_ws uuid;
  ws_kind text;
BEGIN
  SELECT demo_workspace_id INTO user_demo_ws FROM users WHERE id = NEW.user_id;
  SELECT kind INTO ws_kind FROM workspaces WHERE id = NEW.workspace_id;
  IF user_demo_ws IS NOT NULL AND user_demo_ws <> NEW.workspace_id THEN
    RAISE EXCEPTION 'a demo user can only belong to its own demo workspace'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'memberships_demo_isolation';
  END IF;
  IF user_demo_ws IS NULL AND ws_kind = 'demo' THEN
    RAISE EXCEPTION 'a non-demo user cannot join a demo workspace'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'memberships_demo_isolation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER memberships_demo_isolation
  BEFORE INSERT OR UPDATE ON memberships
  FOR EACH ROW EXECUTE FUNCTION memberships_demo_isolation();
--> statement-breakpoint

-- 5. Grants for the app role, now covering the phase 1 tables (replaces the phase 0 version).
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

  -- Append-only for the app: read and insert, never change or delete.
  REVOKE UPDATE, DELETE, TRUNCATE ON privilege_probe FROM app_user;
  REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM app_user;
  -- Refunds are never changed; deletes come only from workspace cascade (run by the FK as the owner).
  REVOKE UPDATE, DELETE, TRUNCATE ON refunds FROM app_user;
END;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION apply_app_grants() FROM PUBLIC;
--> statement-breakpoint
SELECT apply_app_grants();
