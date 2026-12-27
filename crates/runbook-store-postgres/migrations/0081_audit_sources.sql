CREATE TABLE runbook.audit_import (
    source text PRIMARY KEY, position text NOT NULL, imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    complete boolean NOT NULL DEFAULT false
);
CREATE INDEX org_audit_project ON runbook.org_audit(org_id,project_id,occurred_at DESC,id DESC);
CREATE INDEX org_audit_action ON runbook.org_audit(org_id,action,occurred_at DESC,id DESC);

-- The same projection is used for a live insert and historical replay. Keep
-- opaque provider fields, source details and credential identifiers out.
-- expand-only: reads the source and adds a row only to the new index.
CREATE FUNCTION runbook.project_audit(src text, r jsonb, physical text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    k text := coalesce(r->>'id',r->>'revision',r->>'sequence',physical);
    kind text := 'system';
    actor text := coalesce(r->>'actor_id',r->>'actor',r->>'sponsor');
    object_type text := 'organization';
    target text;
    event text := 'audit.other';
    action_name text := r->>'action';
    stamp timestamptz;
    before_value text;
    after_value text;
BEGIN
    IF src='git_audit' AND action_name='replay_receipt' THEN RETURN; END IF;
    BEGIN
        stamp := coalesce((r->>'occurred_at')::timestamptz,
          to_timestamp(coalesce(r->>'occurred_at_ms',r->>'at_ms',r->>'time_ms')::double precision/1000));
    EXCEPTION WHEN OTHERS THEN stamp:=NULL;
    END;
    IF stamp IS NULL OR stamp>clock_timestamp()+interval '1 day' THEN stamp:=clock_timestamp(); END IF;
    IF stamp < statement_timestamp()-interval '400 days' THEN RETURN; END IF;
    IF src='git_audit' THEN
        target:=r->>'runbook_id';
        object_type:=CASE WHEN target IS NULL THEN 'project' ELSE 'runbook' END;
        target:=coalesce(target,r->>'project_id');
        IF r->>'disposition'='app_publish' THEN
            BEGIN
                action_name:=replace(r->>'details','\u0000','\ufffd')::jsonb->>'event';
            EXCEPTION WHEN OTHERS THEN action_name:=NULL;
            END;
            IF action_name IN ('project.publish_policy_changed','project.function_capacity_changed','runbook.publish_applied',
             'runbook.publish_proposed','runbook.publish_approved','runbook.publish_rejected','runbook.publish_stale',
             'runbook.publish_withdrawn','runbook.archived','runbook.restored','runbook.duplicated') THEN event:=action_name; END IF;
        ELSIF action_name IN ('policy_changed','accepted','unchanged','approved','published','rejected','superseded',
          'target_changed','detached','detached_published','proposal_created','proposal_updated','delivery_intent',
          'delivery_reported','proposal_merged','proposal_closed','proposal_superseded') THEN event:='git.'||action_name;
        END IF;
    ELSIF src='org_security_audit' THEN event:='security.changed';
    ELSIF src='owner_recovery_audit' THEN
        event:='owner.recovered'; object_type:='person'; target:=r->>'user_id';
        before_value:=r->>'from_role'; after_value:='owner';
    ELSIF src='cli_signin_audit' THEN
        k:=encode(sha256(convert_to((r->>'grant_id')||':'||action_name,'UTF8')),'hex');
        object_type:='person'; target:=r->>'user_id';
        IF action_name IN ('issued','redeemed','revoked') THEN event:='cli.'||action_name; END IF;
    ELSIF src='schedule_audit' THEN
        target:=r->>'runbook_id'; object_type:='runbook';
        event:=CASE WHEN (r->>'paused')::boolean THEN 'schedule.paused' ELSE 'schedule.resumed' END;
    ELSIF src='runner_group_access_audit' THEN
        target:=r->>'group_id'; object_type:='group'; event:='runner.access_changed'; after_value:=r->>'all_projects';
    ELSIF src IN ('runner_join_token_audit','runner_vault_identity_audit') THEN
        target:=r->>'install_id'; object_type:='installation';
        IF src='runner_join_token_audit' THEN event:='runner.join_changed'; ELSE event:='vault.trust_changed'; END IF;
    ELSIF src='function_invocation_read_audit' THEN
        object_type:='invocation'; target:=r->>'invocation_id'; event:='function.'||action_name; after_value:=r->>'allowed';
    ELSIF src='function_webhook_audit' THEN object_type:='webhook'; event:='webhook.review';
    ELSIF src='runner_config_policy_audit' THEN event:='runner.configuration_changed';
    END IF;
    IF actor LIKE 'human:%' OR actor LIKE 'agent:%' THEN
        kind:=CASE WHEN actor LIKE 'agent:%' THEN 'agent' ELSE 'person' END;
        actor:=split_part(actor,':',2);
    END IF;
    IF actor !~ '^usr_[[:alnum:]]{26}$' THEN actor:=NULL; END IF;
    IF lower(r->>'actor_kind')='agent' THEN kind:='agent';
    ELSIF lower(r->>'actor_kind') IN ('service','git_sync') THEN kind:='service'; actor:=NULL;
    ELSIF actor IS NOT NULL AND kind='system' THEN kind:='person'; END IF;
    INSERT INTO runbook.org_audit(org_id,project_id,occurred_at,actor_kind,actor_id,action,target_kind,target_id,old_value,new_value,source,source_key)
    VALUES(r->>'org_id',r->>'project_id',stamp,kind,actor,event,object_type,target,before_value,after_value,src,k)
    ON CONFLICT (org_id,source,source_key) DO NOTHING;
END
$$;
-- expand-only: only upgraded writers opt into strict projection errors.
CREATE FUNCTION runbook.audit_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF current_setting('runbook.importing',true)='on' THEN RETURN NULL; END IF;
    -- Only legacy writers need a best-effort subtransaction.
    IF current_setting('runbook.strict_audit',true)='on' THEN
        PERFORM runbook.project_audit(TG_TABLE_NAME,to_jsonb(NEW),NEW.xmin::text||':'||NEW.ctid::text);
    ELSE
        BEGIN
            PERFORM runbook.project_audit(TG_TABLE_NAME,to_jsonb(NEW),NEW.xmin::text||':'||NEW.ctid::text);
        EXCEPTION WHEN OTHERS THEN RETURN NULL;
        END;
    END IF;
    RETURN NULL;
END
$$;
-- expand-only: old writers ignore incompatible projections and preserve the original audit row.
CREATE TRIGGER project_git_audit AFTER INSERT ON runbook.git_audit FOR EACH ROW EXECUTE FUNCTION runbook.audit_insert();
-- expand-only: old writers ignore incompatible projections and preserve the original audit row.
CREATE TRIGGER project_org_security_audit AFTER INSERT ON runbook.org_security_audit FOR EACH ROW EXECUTE FUNCTION runbook.audit_insert();
-- expand-only: old writers ignore incompatible projections and preserve the original audit row.
CREATE TRIGGER project_owner_recovery_audit AFTER INSERT ON runbook.owner_recovery_audit FOR EACH ROW EXECUTE FUNCTION runbook.audit_insert();
-- expand-only: old writers ignore incompatible projections and preserve the original audit row.
CREATE TRIGGER project_runner_join_token_audit AFTER INSERT ON runbook.runner_join_token_audit FOR EACH ROW EXECUTE FUNCTION runbook.audit_insert();
-- expand-only: old writers ignore incompatible projections and preserve the original audit row.
CREATE TRIGGER project_runner_vault_identity_audit AFTER INSERT ON runbook.runner_vault_identity_audit FOR EACH ROW EXECUTE FUNCTION runbook.audit_insert();
-- expand-only: old writers ignore incompatible projections and preserve the original audit row.
CREATE TRIGGER project_runner_group_access_audit AFTER INSERT ON runbook.runner_group_access_audit FOR EACH ROW EXECUTE FUNCTION runbook.audit_insert();
-- expand-only: old writers ignore incompatible projections and preserve the original audit row.
CREATE TRIGGER project_schedule_audit AFTER INSERT ON runbook.schedule_audit FOR EACH ROW EXECUTE FUNCTION runbook.audit_insert();
-- expand-only: old writers ignore incompatible projections and preserve the original audit row.
CREATE TRIGGER project_function_invocation_read_audit AFTER INSERT ON runbook.function_invocation_read_audit FOR EACH ROW EXECUTE FUNCTION runbook.audit_insert();
-- expand-only: old writers ignore incompatible projections and preserve the original audit row.
CREATE TRIGGER project_function_webhook_audit AFTER INSERT ON runbook.function_webhook_audit FOR EACH ROW EXECUTE FUNCTION runbook.audit_insert();
-- expand-only: old writers ignore incompatible projections and preserve the original audit row.
CREATE TRIGGER project_cli_signin_audit AFTER INSERT ON runbook.cli_signin_audit FOR EACH ROW EXECUTE FUNCTION runbook.audit_insert();

-- expand-only: fixed actions for sources without an existing audit log.
CREATE FUNCTION runbook.activity_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    actor text := nullif(current_setting('runbook.directory_actor',true),'');
    object_type text := 'execution';
    target text;
    project text;
    event text;
    credential text;
BEGIN
    IF current_setting('runbook.importing',true)='on' THEN RETURN NULL; END IF;
    IF TG_TABLE_NAME='credential' THEN
        IF TG_OP='UPDATE' AND NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at THEN RETURN NULL; END IF;
        object_type:='credential';
        credential:=CASE WHEN replace(NEW.payload,'\u0000','\ufffd')::jsonb->'principal' ? 'Service' THEN 'service'
          WHEN replace(NEW.payload,'\u0000','\ufffd')::jsonb->'principal' ? 'GitSync' THEN 'git'
          WHEN replace(NEW.payload,'\u0000','\ufffd')::jsonb #>> '{principal,User,actor}'='Agent' THEN 'agent' ELSE 'personal' END;
        event:=CASE WHEN TG_OP='INSERT' THEN 'credential.issued' ELSE 'credential.revoked' END;
        IF TG_OP='INSERT' THEN actor:=replace(NEW.payload,'\u0000','\ufffd')::jsonb #>> '{management,created_by}'; END IF;
    ELSE
        project:=NEW.project_id;
        IF TG_TABLE_NAME='project' THEN
            target:=project; object_type:='project';
            event:=CASE WHEN TG_OP='INSERT' THEN 'project.created'
              WHEN NEW.archived<>OLD.archived THEN CASE WHEN NEW.archived THEN 'project.archived' ELSE 'project.restored' END
              WHEN NEW.title<>OLD.title OR NEW.slug<>OLD.slug THEN 'project.updated' END;
        ELSE
            target:=NEW.execution_id;
            IF TG_TABLE_NAME='tombstone' AND replace(NEW.body,'\u0000','\ufffd')::jsonb->>'reason'
                NOT IN ('retention.live_expired','retention','test.expired') THEN event:='execution.deleted';
            ELSIF TG_TABLE_NAME='archive_run' AND actor IS NOT NULL THEN event:='execution.archived';
            END IF;
        END IF;
    END IF;
    IF event IS NULL THEN RETURN NULL; END IF;
    IF actor !~ '^usr_[[:alnum:]]{26}$' THEN actor:=NULL; END IF;
    -- Only legacy writers need a best-effort subtransaction.
    IF current_setting('runbook.strict_audit',true)='on' THEN
        INSERT INTO runbook.org_audit(org_id,project_id,actor_kind,actor_id,credential_kind,action,target_kind,target_id)
    VALUES(NEW.org_id,project,coalesce(nullif(current_setting('runbook.actor_kind',true),''),CASE WHEN actor IS NULL THEN 'system' ELSE 'person' END),
        actor,coalesce(credential,nullif(current_setting('runbook.credential_kind',true),'')),event,object_type,target);
    ELSE
        BEGIN
            INSERT INTO runbook.org_audit(org_id,project_id,actor_kind,actor_id,credential_kind,action,target_kind,target_id)
    VALUES(NEW.org_id,project,coalesce(nullif(current_setting('runbook.actor_kind',true),''),CASE WHEN actor IS NULL THEN 'system' ELSE 'person' END),
        actor,coalesce(credential,nullif(current_setting('runbook.credential_kind',true),'')),event,object_type,target);
        EXCEPTION WHEN OTHERS THEN RETURN NULL;
        END;
    END IF;
    RETURN NULL;
END
$$;
-- expand-only: previous writers keep their own transaction when a projection fails.
CREATE TRIGGER activity_credential AFTER INSERT OR UPDATE OF revoked_at ON runbook.credential FOR EACH ROW EXECUTE FUNCTION runbook.activity_insert();
-- expand-only: previous writers keep their own transaction when a projection fails.
CREATE TRIGGER activity_project AFTER INSERT OR UPDATE ON runbook.project FOR EACH ROW EXECUTE FUNCTION runbook.activity_insert();
-- expand-only: previous writers keep their own transaction when a projection fails.
CREATE TRIGGER activity_archive_run AFTER INSERT ON runbook.archive_run FOR EACH ROW EXECUTE FUNCTION runbook.activity_insert();
-- expand-only: previous writers keep their own transaction when a projection fails.
CREATE TRIGGER activity_tombstone AFTER INSERT OR UPDATE OF body ON runbook.tombstone FOR EACH ROW EXECUTE FUNCTION runbook.activity_insert();
