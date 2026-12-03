-- Task 16c: the core's group registry says whether a group serves every
-- project of the organization. The runner keeps that flag beside its copy of
-- the group's projects, so a project created since the last sync is served
-- at once instead of waiting a minute for the expanded list.
ALTER TABLE groups ADD COLUMN all_projects boolean NOT NULL DEFAULT false;
