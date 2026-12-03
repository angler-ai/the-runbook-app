-- One Managed Agents session row per claim, not per step run. The core reuses
-- a step run's ID when it retries the step or claims it again after a lease
-- expired; each claim starts its own session. Older claims' rows stay for
-- retention (their sessions are deleted at Anthropic like any other), and a
-- new claim stops an older claim's session that is still live before it starts
-- its own (`POST /internal/anthropic/sessions/{step_run_id}/supersede`).
ALTER TABLE anthropic_sessions DROP CONSTRAINT anthropic_sessions_pkey;
ALTER TABLE anthropic_sessions ADD PRIMARY KEY (step_run_id, claim_id);
