-- phase: expand
-- Whose machines run a person's work (the owner, 12-13): official only (OpenVibe's own and the companies it rents
-- from) until the person turns community machines on for themselves. One row per person who chose; no row is official
-- only. server/placement-choices.js.
CREATE TABLE IF NOT EXISTS run_placement_choices (
    subject text PRIMARY KEY,
    community boolean NOT NULL DEFAULT false,
    updated_at bigint NOT NULL
);
