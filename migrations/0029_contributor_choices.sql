-- phase: expand
-- A contributor's explicit offer of their own machines to other people's work (plan new 339). No row means not
-- offered: the default stays closed, and saving terms moves no money or enables no production setting.
-- server/contributor-choices.js owns the terms.
CREATE TABLE IF NOT EXISTS run_contributor_choices (
    subject text PRIMARY KEY,
    enabled boolean NOT NULL DEFAULT false,
    terms jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at bigint NOT NULL
);
