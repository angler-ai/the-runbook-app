CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_actor_seq ON audit_log ((actor->>'id'), seq);
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_resource_seq ON audit_log (resource_id, seq);
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_type_seq ON audit_log (resource_type, seq);
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_time_seq ON audit_log (at, seq);
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_blocked_seq ON audit_log (resource_id, (detail->>'project_id'), seq) WHERE action='access.blocked' AND resource_type='agent';
