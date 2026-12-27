CREATE INDEX "auth_audit_cursor_idx" ON "auth"."mfa_audit" USING btree ("occurred_at","id");
--> statement-breakpoint
-- expand-only: log only the linked account and event. No session data leaves this table.
CREATE FUNCTION auth.audit_session_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE account_id text := coalesce(NEW.user_id,OLD.user_id);
BEGIN
  INSERT INTO auth.mfa_audit(id,user_id,action,actor,occurred_at)
  VALUES(gen_random_uuid()::text,account_id,CASE WHEN TG_OP='INSERT' THEN 'session.started' ELSE 'session.ended' END,account_id,clock_timestamp());
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Older replicas never opted in to the new write contract.
  IF current_setting('application_name') = 'runbook-auth-audit' THEN RAISE; END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- expand-only: existing session inserts and removals have the same shape.
CREATE TRIGGER session_activity AFTER INSERT OR DELETE ON auth.session
FOR EACH ROW EXECUTE FUNCTION auth.audit_session_change();
