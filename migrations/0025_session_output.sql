-- phase: expand
-- Item 125: reattachable session process output. One bounded byte stream per session: producers append
-- chunks at monotonic byte offsets, consumers reattach with the offset they last saw and receive exactly
-- the bytes after it (reconnect dedup by construction). Retention is capped per session; eviction skips
-- whole chunks from the front and readers learn it via base_byte/truncated, never a silent gap.
CREATE TABLE IF NOT EXISTS session_output_chunks (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    session_id text NOT NULL REFERENCES run_sessions(id) ON DELETE CASCADE,
    stream     text NOT NULL CHECK (stream IN ('stdout', 'stderr', 'system')),
    start_byte bigint NOT NULL,
    byte_len   integer NOT NULL CHECK (byte_len > 0),
    data       text NOT NULL,
    created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS session_output_session_start ON session_output_chunks (session_id, start_byte);
