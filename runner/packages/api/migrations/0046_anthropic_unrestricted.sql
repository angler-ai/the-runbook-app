-- Only the vault records approval, and only for the project that was reviewed.
ALTER TABLE credentials ADD COLUMN anthropic_unrestricted_project text;
GRANT UPDATE (anthropic_unrestricted_project) ON credentials TO rb_vault;

ALTER TABLE proposals ADD COLUMN project_id text;
