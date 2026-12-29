-- phase: expand
-- A person's own creation workflow that passed review (plan new 337, server/plays/submissions.js): its play, blueprint
-- and destination, at one play version, kept for the person, the project and the service they sent it through. A
-- version never changes: the same version with other documents is refused. Only passing ones are kept, and each is
-- reviewed again whenever it is listed. No row before this release; erased with the person's account.
CREATE TABLE IF NOT EXISTS run_workflow_submissions (
    project_id text NOT NULL,
    subject text NOT NULL,
    via text NOT NULL DEFAULT '',
    play_id text NOT NULL,
    play_version integer NOT NULL,
    documents jsonb NOT NULL,
    digest text NOT NULL,
    created_at bigint NOT NULL,
    PRIMARY KEY (project_id, subject, via, play_id, play_version)
);
CREATE INDEX IF NOT EXISTS run_workflow_submissions_subject ON run_workflow_submissions (subject);
-- The list's keyset order: a person's page through one project and service, newest first, past a cursor.
CREATE INDEX IF NOT EXISTS run_workflow_submissions_page
    ON run_workflow_submissions (project_id, subject, via, created_at DESC, play_id DESC, play_version DESC);
