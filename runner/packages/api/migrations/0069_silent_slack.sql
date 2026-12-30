-- Keep a text-free fence for gateway requests still in flight at claim close.
CREATE TABLE silent_slack_steps (step_run_id text PRIMARY KEY);
GRANT INSERT, SELECT ON silent_slack_steps TO rb_api;

CREATE FUNCTION skip_silent_detail() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT FROM public.silent_slack_steps WHERE step_run_id = NEW.step_run_id) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION skip_silent_detail() FROM PUBLIC;
CREATE TRIGGER skip_silent_transcript BEFORE INSERT ON transcripts
  FOR EACH ROW EXECUTE FUNCTION skip_silent_detail();
CREATE TRIGGER skip_silent_tool BEFORE INSERT ON tool_calls
  FOR EACH ROW EXECUTE FUNCTION skip_silent_detail();

-- The API must wait for cost corrections without reading scheduler payloads.
CREATE VIEW pending_step_costs AS
  SELECT data->>'step_run_id' AS step_run_id FROM budget_event_outbox WHERE kind='runner.cost_adjustment';
GRANT SELECT ON pending_step_costs TO rb_api;

-- Only schedulers that track writes set false. Slots admitted before upgrade
-- or during rollback stay NULL because we cannot reconstruct their activity.
ALTER TABLE slots ADD COLUMN write_risk boolean;

-- Record risk before dispatch, even if the gateway never sees the response.
-- Updating slots serializes with the archive detail lock taken by cleanup.
CREATE FUNCTION mark_step_write_risk(step text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  UPDATE public.slots SET write_risk=true WHERE step_run_id=step AND write_risk IS FALSE;
  RETURN NOT EXISTS (SELECT FROM public.silent_slack_steps WHERE step_run_id=step);
END;
$$;
REVOKE ALL ON FUNCTION mark_step_write_risk(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mark_step_write_risk(text) TO rb_api;

-- Preserve the archive row format. Missing labels always mean unknown.
CREATE TABLE read_tool_calls (id bigint PRIMARY KEY REFERENCES tool_calls(id) ON DELETE CASCADE);
GRANT INSERT, SELECT ON read_tool_calls TO rb_api;
