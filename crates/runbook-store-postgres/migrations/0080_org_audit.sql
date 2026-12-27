-- Session families and OAuth consents issued before this boundary stay invalid
-- across reactivation. The auth service owns the session rows.
CREATE TABLE runbook.session_cutoff (
    org_id text NOT NULL, user_id text NOT NULL, cutoff_ms bigint NOT NULL,
    PRIMARY KEY (org_id,user_id)
);
CREATE TABLE runbook.org_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    org_id text NOT NULL, project_id text, occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    actor_kind text NOT NULL DEFAULT 'system' CHECK(actor_kind IN ('person','agent','service','system')),
    credential_kind text, target_kind text NOT NULL DEFAULT 'organization',
    actor_id text, action text NOT NULL, target_id text,
    old_value text, new_value text, source text, source_key text,
    UNIQUE(org_id,source,source_key)
);
CREATE INDEX org_audit_page ON runbook.org_audit(org_id,occurred_at DESC,id DESC);
CREATE INDEX org_audit_actor ON runbook.org_audit(org_id,actor_id,occurred_at DESC,id DESC);
CREATE INDEX org_audit_target ON runbook.org_audit(org_id,target_id,occurred_at DESC,id DESC);
CREATE INDEX org_audit_expiry ON runbook.org_audit(occurred_at);

-- expand-only: new audit functions touch only new rows and preserve legacy writes.
CREATE FUNCTION runbook.protect_org_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_LEVEL='ROW' AND NEW IS NULL AND OLD.occurred_at < statement_timestamp()-interval '400 days'
        AND current_setting('runbook.pruning',true)='on' THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'audit is append only';
END
$$;
-- expand-only: legacy projections skip failed appends. Immutability applies only to the new audit table.
CREATE TRIGGER immutable_audit BEFORE UPDATE OR DELETE ON runbook.org_audit
    FOR EACH ROW EXECUTE FUNCTION runbook.protect_org_audit();
-- expand-only: legacy projections skip failed appends. Immutability applies only to the new audit table.
CREATE TRIGGER no_truncate_audit BEFORE TRUNCATE ON runbook.org_audit
    FOR EACH STATEMENT EXECUTE FUNCTION runbook.protect_org_audit();

-- Only fixed fields from typed membership rows. Never serialize a record.
-- expand-only: new audit functions touch only new rows and preserve legacy writes.
CREATE FUNCTION runbook.directory_audit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    actor text := nullif(current_setting('runbook.directory_actor',true),'');
    event text;
    target text;
    before_value text;
    after_value text;
    project text;
BEGIN
    IF current_setting('runbook.importing',true)='on' THEN RETURN NULL; END IF;
    IF TG_TABLE_NAME='org_user' THEN
        target := NEW.user_id;
        IF TG_OP='INSERT' THEN
            event := 'member.created'; after_value := NEW.org_role;
        ELSIF OLD.org_role <> NEW.org_role THEN
            event := 'member.role'; before_value := OLD.org_role; after_value := NEW.org_role;
        ELSIF OLD.active <> NEW.active THEN
            event := CASE WHEN NEW.active THEN 'member.activated' ELSE 'member.suspended' END;
            before_value := OLD.active; after_value := NEW.active;
        ELSE RETURN NULL;
        END IF;
    ELSIF TG_TABLE_NAME='invitation' THEN
        IF TG_OP='UPDATE' AND OLD.state=NEW.state THEN RETURN NULL; END IF;
        event := 'invitation.' || NEW.state; target := NEW.invitation_id;
        actor := coalesce(actor,NEW.accepted_by,CASE WHEN TG_OP='INSERT' THEN NEW.invited_by END);
        after_value := NEW.role;
    ELSIF TG_TABLE_NAME='project_member' THEN
        event := 'project.membership'; target := coalesce(NEW.user_id,OLD.user_id);
        project := coalesce(NEW.project_id,OLD.project_id);
        IF OLD.role IN ('viewer','operator','editor','admin') THEN before_value := OLD.role; END IF;
        IF NEW.role IN ('viewer','operator','editor','admin') THEN after_value := NEW.role; END IF;
        IF before_value IS NOT DISTINCT FROM after_value THEN RETURN NULL; END IF;
    ELSE
        event := 'team.membership'; target := coalesce(NEW.user_id,OLD.user_id);
        before_value := OLD.team_id; after_value := NEW.team_id;
    END IF;
    -- Only legacy writers need a best-effort subtransaction.
    IF current_setting('runbook.strict_audit',true)='on' THEN
        INSERT INTO runbook.org_audit(actor_kind,credential_kind,target_kind,org_id,project_id,actor_id,action,target_id,old_value,new_value)
    VALUES(coalesce(nullif(current_setting('runbook.actor_kind',true),''),CASE WHEN actor IS NULL THEN 'system' ELSE 'person' END),
        nullif(current_setting('runbook.credential_kind',true),''),
        CASE WHEN TG_TABLE_NAME='invitation' THEN 'invitation' ELSE 'person' END,
        coalesce(NEW.org_id,OLD.org_id),project,actor,event,target,before_value,after_value);
    ELSE
        BEGIN
            INSERT INTO runbook.org_audit(actor_kind,credential_kind,target_kind,org_id,project_id,actor_id,action,target_id,old_value,new_value)
    VALUES(coalesce(nullif(current_setting('runbook.actor_kind',true),''),CASE WHEN actor IS NULL THEN 'system' ELSE 'person' END),
        nullif(current_setting('runbook.credential_kind',true),''),
        CASE WHEN TG_TABLE_NAME='invitation' THEN 'invitation' ELSE 'person' END,
        coalesce(NEW.org_id,OLD.org_id),project,actor,event,target,before_value,after_value);
        EXCEPTION WHEN OTHERS THEN RETURN NULL;
        END;
    END IF;
    RETURN NULL;
END
$$;
-- expand-only: legacy projections skip failed appends. Immutability applies only to the new audit table.
CREATE TRIGGER member_audit AFTER INSERT OR UPDATE OF active,org_role ON runbook.org_user
    FOR EACH ROW EXECUTE FUNCTION runbook.directory_audit();
-- expand-only: legacy projections skip failed appends. Immutability applies only to the new audit table.
CREATE TRIGGER invitation_audit AFTER INSERT OR UPDATE OF state ON runbook.invitation
    FOR EACH ROW EXECUTE FUNCTION runbook.directory_audit();
-- expand-only: legacy projections skip failed appends. Immutability applies only to the new audit table.
CREATE TRIGGER project_member_audit AFTER INSERT OR UPDATE OR DELETE ON runbook.project_member
    FOR EACH ROW EXECUTE FUNCTION runbook.directory_audit();
-- expand-only: legacy projections skip failed appends. Immutability applies only to the new audit table.
CREATE TRIGGER team_member_audit AFTER INSERT OR DELETE ON runbook.team_member
    FOR EACH ROW EXECUTE FUNCTION runbook.directory_audit();
