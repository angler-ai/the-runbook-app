-- Provisional (usage-pending) spend held in each bucket. It still counts
-- against the bucket's cap, but only final spend closes a shared cap for the
-- rest of its period, so a reconciled overcharge reopens it.
ALTER TABLE ledger_buckets ADD COLUMN pending_usd numeric(14,6) NOT NULL DEFAULT 0;

-- The last cost correction sent to the core for a slot's claim (0: none, the
-- claim's runner.task_cost or runner.decision_cost report stands).
ALTER TABLE slots ADD COLUMN cost_version integer NOT NULL DEFAULT 0;

-- Automatic reconciliation of a provisional model charge, by the ledger
-- itself: `measured` (the call's own late settlement, final), `estimated`
-- (a better provisional value) or `expired` (finalized unchanged after the
-- grace period). The operator's reconcile_pending_usage stays as it was.
CREATE FUNCTION adjust_pending_usage(
  reservation text, cost numeric, input_count bigint, output_count bigint, cached_count bigint, cache_write_count bigint,
  origin text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  held public.ledger_reservations%ROWTYPE;
BEGIN
  SELECT * INTO held FROM public.ledger_reservations WHERE id = reservation
    AND kind = 'model' AND status = 'settled' AND usage_pending FOR UPDATE;
  IF NOT FOUND OR cost IS NULL OR cost NOT BETWEEN 0 AND 99999999.999999
    OR origin IS NULL OR origin NOT IN ('measured', 'estimated', 'expired')
    OR (origin = 'expired' AND cost IS DISTINCT FROM held.actual_usd) THEN
    RETURN false;
  END IF;
  UPDATE public.usage_events
    SET cost_usd = cost, input_tokens = input_count, output_tokens = output_count,
        cached_tokens = cached_count, cache_write_tokens = cache_write_count
    WHERE reservation_id = reservation;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO public.audit_log (id, actor, action, resource_type, resource_id, group_id, runner_id, detail)
  VALUES (gen_random_uuid()::text, '{"kind":"system","id":"ledger-reconciler"}',
    CASE origin WHEN 'expired' THEN 'model.usage_finalized' WHEN 'estimated' THEN 'model.usage_estimated'
      ELSE 'model.usage_reconciled' END,
    'reservation', reservation, held.group_id, held.runner_id,
    jsonb_build_object('origin', origin, 'previous_usd', held.actual_usd::text, 'actual_usd', cost::numeric(14,6)::text,
      'above_hold', cost > held.amount_usd, 'usage', jsonb_build_object(
        'input_tokens', input_count, 'output_tokens', output_count,
        'cached_tokens', cached_count, 'cache_write_tokens', cache_write_count)));
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION adjust_pending_usage(text, numeric, bigint, bigint, bigint, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION adjust_pending_usage(text, numeric, bigint, bigint, bigint, bigint, text) TO rb_scheduler;

ALTER TABLE budget_event_outbox DROP CONSTRAINT budget_event_outbox_kind_check;
ALTER TABLE budget_event_outbox ADD CONSTRAINT budget_event_outbox_kind_check
  CHECK (kind IN ('runner.budget_threshold', 'runner.probe_succeeded', 'runner.decision_cost', 'runner.task_cost',
    'runner.cost_adjustment', 'credential.reconnect_required', 'credential.oauth_expiring',
    'credential.oauth_refresh_failing'));
