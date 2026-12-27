-- Derive provenance from the sealed start, including restored and queued runs.
-- Ordinary starts are never parsed. PostgreSQL refuses to read any JSON with an
-- escaped null character, which a run input may hold, so that is swapped first.
CREATE INDEX execution_continued_from ON runbook.execution_start
    (org_id, project_id, (CASE WHEN body LIKE '%"continuation":{%'
        THEN replace(body, '\u0000', '\ufffd')::jsonb #>> '{continuation,source}' END), execution_id)
    WHERE body LIKE '%"continuation":{%';
