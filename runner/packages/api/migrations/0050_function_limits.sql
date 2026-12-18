-- Function quotas and egress limits (FunctionLimits keys). The policy sets
-- the organization's values and a group can override them; omitted keys keep
-- the built-in defaults.
ALTER TABLE policy ADD COLUMN function_limits jsonb NOT NULL DEFAULT '{}';
ALTER TABLE groups ADD COLUMN function_limits jsonb NOT NULL DEFAULT '{}';
