-- Durable credential release lifecycle (vault).
--
-- delivery_state: the vault records 'pending' before it pushes material to the
-- gateway and 'acknowledged' once the gateway accepted it. A live row still
-- 'pending' after a vault restart was never handed to a worker: the vault
-- withdraws it by release ID. NULL is a row written by an older vault, which
-- is treated as acknowledged.
--
-- removal_state: once a release ends (or a push failed or its outcome is
-- unknown), the vault asks the gateway to drop the material. 'requested'
-- until the gateway acknowledges the delete ('acknowledged'); the vault keeps
-- retrying, also after a restart, until the material's own expiry has passed
-- at the gateway ('expired'). NULL: no removal was needed or recorded.
--
-- Rollback: an older vault ignores these nullable columns. Rows it writes
-- keep delivery_state NULL and are read as acknowledged.
ALTER TABLE releases ADD COLUMN delivery_state text CHECK (delivery_state IN ('pending', 'acknowledged'));
ALTER TABLE releases ADD COLUMN removal_state text CHECK (removal_state IN ('requested', 'acknowledged', 'expired'));
ALTER TABLE releases ADD COLUMN removal_requested_at timestamptz;
ALTER TABLE releases ADD COLUMN removal_settled_at timestamptz;
CREATE INDEX releases_removal_requested ON releases (removal_requested_at) WHERE removal_state = 'requested';
