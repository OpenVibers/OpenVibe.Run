'use strict';

/**
 * Run sessions' rows (migrations/0005_sessions.sql) and their run.session@1 shape (contracts 0.223.0).
 *
 *   present(row, now, { cleanup })  → run.session@1 (billable desk seconds, capped by the session deadline); with
 *                                    cleanup (the default) an ended session's detail also says its desk is not closed yet
 *   insert(db, row)                → the row, or the earlier one with the same (owner, idempotency_key)
 *   get(db, id) / listOf(db, owner, { state, limit, cursor })
 *   open(db, limit)                → sessions not ended, oldest first (the tick's work)
 *   update(t, id, fields, expected) → the row after the change; null if an expected placement no longer matches
 */
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');

const COLUMNS = ['id', 'owner', 'via', 'kind', 'state', 'width', 'height', 'ttl_s', 'idle_s', 'machine_asked', 'requirements', 'idempotency_key', 'task_origins',
    'compute_pool', 'compute_strategy', 'compute_decision', 'request_digest', 'machine', 'desk', 'trust', 'offer_id', 'reasons', 'created_at', 'started_at', 'last_used_at', 'ended_at', 'end_reason',
    'end_detail', 'metered_minutes', 'lease_checked_at', 'desk_cleanup_after', 'task_id', 'curtain', 'control_lease', 'template', 'actor_id', 'restore_profile_digest', 'egress_label', 'billing_max_hour_nano', 'updated_at'];
const JSON_COLUMNS = new Set(['requirements', 'reasons', 'compute_decision', 'control_lease', 'task_origins', 'billing_receipt']);

const iso = (ms) => (ms == null ? null : new Date(Number(ms)).toISOString());
const json = (v, dflt) => { if (v == null) return dflt; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return dflt; } };

/** A new session id: ses_<ULID>. */
const newSessionId = () => `ses_${ids.ulid()}`;
/** The desk a session holds on its machine: desk-s + the id's last 16 characters (unique, within the desk pattern). */
const deskOf = (id) => `desk-s${String(id).slice(-16).toLowerCase()}`;

/** The digest of a create request, for its idempotency key: a repeat with another body is a conflict. */
function digestOf(body) {
    const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
        : v && typeof v === 'object' ? `{${Object.keys(v).sort().filter((k) => v[k] !== undefined && k !== 'idempotency_key').map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
            : JSON.stringify(v));
    return crypto.createHash('sha256').update(canonical(body)).digest('hex');
}

const ttlDeadline = (row) => row.created_at + row.ttl_s * 1000;
const idleDeadline = (row) => (row.last_used_at ?? row.started_at ?? row.created_at) + row.idle_s * 1000;
const deskDeadline = (row) => Math.min(ttlDeadline(row), idleDeadline(row));

/** Billable desk time. End timing retains the observed end, but usage does not charge cleanup delay. */
function deskSeconds(row, now) {
    if (row.started_at == null) return 0;
    const end = Math.min(row.ended_at ?? now, deskDeadline(row));
    return Math.max(0, Math.round((end - Number(row.started_at)) / 100) / 10);
}

// What a status check says while a stopped session's desk is not closed yet. It goes only in the detail string: the
// released run.session@1 allows no other field, and the note leaves as soon as the cleanup finishes.
const DESK_CLOSING = 'Its desk is still being closed; Run will try again.';
const DESK_NOT_CLOSED = 'Run could not close its desk after several tries; an operator has to close it.';
function endOf(row, cleanup) {
    const base = row.end_detail ? String(row.end_detail) : '';
    const note = !cleanup ? '' : row.desk_cleanup_after != null ? DESK_CLOSING : row.desk_cleanup_failed_at != null ? DESK_NOT_CLOSED : '';
    const detail = note ? (base ? `${base.slice(0, 500 - note.length - 1)} ${note}` : note) : base.slice(0, 500);
    return { reason: row.end_reason || 'ended', detail: detail || null };
}

/** The row as run.session@1. */
function present(row, now = Date.now(), { cleanup = true } = {}) {
    const placed = row.machine && row.desk;
    return {
        id: row.id,
        owner: ids.parseSubject(row.owner),
        via: row.via || null,
        kind: row.kind,
        state: row.state,
        size: { width: Number(row.width), height: Number(row.height) },
        ttl_s: Number(row.ttl_s),
        idle_s: Number(row.idle_s),
        placement: placed ? {
            machine: row.machine, desk: row.desk, trust: row.trust, offer_id: row.offer_id || null, region: null,
            reasons: [row.egress_label || require('./link-egress').goingOutThrough(row.id), ...json(row.reasons, [])].filter(Boolean).slice(0, 8).map((r) => String(r).slice(0, 200)),
        } : null,
        timings: { created_at: iso(row.created_at), started_at: iso(row.started_at), last_used_at: iso(row.last_used_at), ended_at: iso(row.ended_at) },
        end: row.state === 'ended' ? endOf(row, cleanup) : null,
        usage: { desk_seconds: deskSeconds(row, now) },
        idempotency_key: row.idempotency_key || null,
        // One Computer (contracts 0.327.0): the Actor task that asked for this session, and whether its privacy
        // screen is up. Both are additive: a session a person opened themselves has no task.
        task_id: row.task_id || null,
        curtain: Boolean(row.curtain),
    };
}

const fromDb = (row) => {
    if (!row) return null;
    const out = { ...row };
    for (const k of JSON_COLUMNS) out[k] = json(row[k], k === 'reasons' ? [] : null);
    for (const k of ['created_at', 'started_at', 'last_used_at', 'ended_at', 'lease_checked_at', 'desk_cleanup_after', 'desk_cleanup_failed_at', 'updated_at']) if (out[k] != null) out[k] = Number(out[k]);
    return out;
};

async function insert(db, row) {
    const cols = COLUMNS.filter((c) => row[c] !== undefined);
    const vals = cols.map((c) => (JSON_COLUMNS.has(c) && row[c] != null ? JSON.stringify(row[c]) : row[c]));
    const made = await db.maybe(
        `INSERT INTO run_sessions (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})
         ON CONFLICT DO NOTHING RETURNING *`, vals);
    if (made) return { row: fromDb(made), created: true };
    const earlier = await db.maybe('SELECT * FROM run_sessions WHERE owner = $1 AND idempotency_key = $2', [row.owner, row.idempotency_key]);
    return { row: fromDb(earlier), created: false };
}

const get = async (db, id) => fromDb(await db.maybe('SELECT * FROM run_sessions WHERE id = $1', [id]));
const lock = async (t, id) => fromDb(await t.maybe('SELECT * FROM run_sessions WHERE id = $1 FOR UPDATE', [id]));

async function dueDeskCleanup(db, now) {
    return (await db.many("SELECT * FROM run_sessions WHERE state = 'ended' AND desk_cleanup_after <= $1 ORDER BY desk_cleanup_after, id LIMIT 4", [now])).map(fromDb);
}
/** Take one cleanup try: move its next check to `next` and count it. False when another pass took it first. */
async function claimDeskCleanup(db, id, previous, next) {
    return Boolean(await db.maybe(`UPDATE run_sessions SET desk_cleanup_after = $3, desk_cleanup_attempts = desk_cleanup_attempts + 1
        WHERE id = $1 AND state = 'ended' AND desk_cleanup_after = $2 RETURNING id`, [id, previous, next]));
}
/** The cleanup is over: closed (failedAt null), or given up at failedAt. Only the try that owns `previous` may say so. */
async function endDeskCleanup(db, id, previous, failedAt = null) {
    return Boolean(await db.maybe(`UPDATE run_sessions SET desk_cleanup_after = NULL, desk_cleanup_failed_at = $3
        WHERE id = $1 AND state = 'ended' AND desk_cleanup_after = $2 RETURNING id`, [id, previous, failedAt]));
}
/** A desk that did not close when its ended session stopped: keep its tuple for the cleanup lane (an earlier check stays). */
async function retainDeskCleanup(db, row, at) {
    return Boolean(await db.maybe(`UPDATE run_sessions SET desk_cleanup_after = COALESCE(desk_cleanup_after, $4)
        WHERE id = $1 AND state = 'ended' AND machine = $2 AND desk = $3 AND desk_cleanup_failed_at IS NULL RETURNING id`, [row.id, row.machine, row.desk, at]));
}


/** The owner's sessions, newest first: state running (placing, starting or running; the default), ended, or all;
 *  taskId narrows to every try at one Actor task, across the full history (not only the newest page). */
async function listOf(db, owner, { state = 'running', limit = 20, cursor = null, taskId = null } = {}) {
    const n = Math.min(100, Math.max(1, Number(limit) || 20));
    const where = ['owner = $1'];
    const args = [owner];
    if (state === 'ended') where.push("state = 'ended'");
    else if (state !== 'all') where.push("state <> 'ended'");
    if (taskId) { args.push(String(taskId)); where.push(`task_id = $${args.length}`); }
    if (cursor) { args.push(String(cursor)); where.push(`id < $${args.length}`); }
    args.push(n + 1);
    const rows = (await db.many(`SELECT * FROM run_sessions WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT $${args.length}`, args)).map(fromDb);
    const more = rows.length > n;
    const page = rows.slice(0, n);
    return { rows: page, next: more ? page[page.length - 1].id : null };
}

// These deadline lanes are independent of the creation-order sweep. The two subsets are disjoint
// at a given clock snapshot: expired running desks are reaped, never renewed.
const END_AT = 'LEAST(created_at + ttl_s::bigint * 1000, COALESCE(last_used_at, started_at) + idle_s::bigint * 1000)';
async function dueExpiry(db, at, limit) {
    return (await db.many(`SELECT * FROM run_sessions WHERE state = 'running' AND ${END_AT} <= $1
        ORDER BY ${END_AT}, id LIMIT $2`, [at, limit])).map(fromDb);
}

async function noteLeaseCheck(db, id, at) {
    return db.maybe(`UPDATE run_sessions SET lease_checked_at = $1
        WHERE id = $2 AND state = 'running' AND COALESCE(lease_checked_at, 0) < $1 RETURNING id`, [at, id]);
}

async function dueLease(db, at, since, limit) {
    return (await db.many(`SELECT * FROM run_sessions WHERE state = 'running' AND ${END_AT} > $1
        AND COALESCE(lease_checked_at, 0) <= $2 ORDER BY COALESCE(lease_checked_at, 0), id LIMIT $3`, [at, since, limit])).map(fromDb);
}

// Keyset pagination: ended rows can disappear between ticks, and many sessions may share a millisecond.
async function open(db, limit = 200, { through = Number.MAX_SAFE_INTEGER, after = null } = {}) {
    const cursor = after ? ' AND (created_at, id) > ($3, $4)' : '';
    const args = after ? [limit, through, after.created_at, after.id] : [limit, through];
    return (await db.many(`SELECT * FROM run_sessions WHERE state <> 'ended' AND created_at <= $2${cursor}
        ORDER BY created_at, id LIMIT $1`, args)).map(fromDb);
}

/** How many sessions a person holds open now (the per-person cap). */
const openCount = async (db, owner) => Number((await db.one("SELECT count(*)::int AS n FROM run_sessions WHERE owner = $1 AND state <> 'ended'", [owner])).n);

// One statement: an old command may record activity, but only its still-current lease can be renewed.
// Rows created before control leases use the same default lease that controlLease supplied at dispatch.
async function noteCommand(db, id, lease, at, expires) {
    await db.exec(`UPDATE run_sessions SET last_used_at = GREATEST(last_used_at, $2), updated_at = GREATEST(updated_at, $2),
        control_lease = CASE
            WHEN COALESCE(control_lease, $3::jsonb)->'seq' = $3::jsonb->'seq'
             AND COALESCE(control_lease, $3::jsonb)->'holder' = $3::jsonb->'holder'
             AND (COALESCE(control_lease, $3::jsonb)->>'expires_ms')::bigint > $2
             AND (COALESCE(control_lease, $3::jsonb)->>'expires_ms')::bigint < $4
            THEN jsonb_set(COALESCE(control_lease, $3::jsonb), '{expires_ms}', to_jsonb($4::bigint))
            ELSE control_lease END
        WHERE id = $1 AND state = 'running'`, [id, at, JSON.stringify(lease), expires]);
}

async function update(t, id, fields, expected = null) {
    const label = require('./link-egress').goingOutThrough(id);
    if (label) fields = { ...fields, egress_label: label };
    const cols = Object.keys(fields).filter((k) => COLUMNS.includes(k) && k !== 'id');
    if (!cols.length) return get(t, id);
    const vals = cols.map((c) => (JSON_COLUMNS.has(c) && fields[c] != null ? JSON.stringify(fields[c]) : fields[c]));
    // A late placement reply must never revive a session after its owner ended it.
    const args = [id, ...vals];
    let guard = '';
    if (expected) {
        const n = args.length;
        args.push(expected.state, expected.machine, expected.desk);
        guard = ` AND state = $${n + 1} AND machine IS NOT DISTINCT FROM $${n + 2} AND desk IS NOT DISTINCT FROM $${n + 3}`;
    }
    const row = await t.maybe(`UPDATE run_sessions SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1 AND state <> 'ended'${guard} RETURNING *`, args)
        || (expected ? null : await t.maybe('SELECT * FROM run_sessions WHERE id = $1', [id]));
    if (row?.state === 'ended') void require('./link-egress').revokeKnownSession(id).catch(() => {});
    return fromDb(row);
}


/** Session output ring (item 125): one byte stream per session. Append assigns the next offset; the
 *  retained window is capped (oldest whole chunks evicted first) and reads report the retained base so a
 *  lagging consumer learns it missed bytes (`truncated`) instead of silently skipping them.
 *  → { startByte, nextByte, baseByte }, or { refused: 'not_found' | 'ended' } (nothing written). */
async function appendOutput(db, sessionId, stream, data, { capBytes = 1048576, now = () => Date.now() } = {}) {
    const text = String(data == null ? '' : data);
    const byteLen = Buffer.byteLength(text, 'utf8');
    if (!byteLen) return null;
    return await db.tx(async (t) => {
        // The session row's lock orders every append to one session: the next offset is read, the chunk written and
        // the window trimmed by one append at a time, so two never take the same offset (the unique
        // (session_id, start_byte) index refuses it besides). NO KEY UPDATE still lets rows that only reference the
        // session be written meanwhile, and waits for (and is waited for by) the update that ends it: a session
        // deletion ends it before it erases the output, so nothing is appended after that erase.
        const session = await t.maybe('SELECT state FROM run_sessions WHERE id = $1 FOR NO KEY UPDATE', [sessionId]);
        if (!session) return { refused: 'not_found' };
        if (session.state === 'ended') return { refused: 'ended' };
        const tail = await t.prepare('SELECT COALESCE(MAX(start_byte + byte_len), 0)::bigint AS next_byte FROM session_output_chunks WHERE session_id = ?').get(sessionId);
        const startByte = Number(tail.next_byte) || 0;
        await t.prepare('INSERT INTO session_output_chunks (session_id, stream, start_byte, byte_len, data, created_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(sessionId, stream, startByte, byteLen, text, now());
        // Evict oldest whole chunks until the retained window fits the cap (never the just-written chunk).
        const room = await t.prepare('SELECT COALESCE(SUM(byte_len), 0)::bigint AS total FROM session_output_chunks WHERE session_id = ?').get(sessionId);
        let excess = Number(room.total) - capBytes;
        if (excess > 0) {
            const chunks = await t.prepare('SELECT id, byte_len FROM session_output_chunks WHERE session_id = ? ORDER BY start_byte ASC').all(sessionId);
            const evict = [];
            for (const c of chunks) {
                if (excess <= 0) break;
                if (c.id === chunks[chunks.length - 1].id) break;
                evict.push(c.id); excess -= Number(c.byte_len);
            }
            if (evict.length) await t.prepare(`DELETE FROM session_output_chunks WHERE session_id = ? AND id IN (${evict.map(() => '?').join(', ')})`).run(sessionId, ...evict);
        }
        const span = await t.prepare('SELECT MIN(start_byte)::bigint AS base_byte, COALESCE(MAX(start_byte + byte_len), 0)::bigint AS next_byte FROM session_output_chunks WHERE session_id = ?').get(sessionId);
        return { startByte, nextByte: Number(span.next_byte) || 0, baseByte: span.base_byte == null ? startByte : Number(span.base_byte) };
    });
}

// A UTF-8 continuation byte (10xxxxxx): never the first byte of a character.
const continues = (b) => (b & 0xc0) === 0x80;

/** Read from a byte offset. A chunk holds whole characters, and a read cuts only between them: an offset inside a
 *  character starts at the next one, and a limit inside one ends before it (or after it, when it is the first one,
 *  so a read always moves on). `nextByte` is where the next read starts, never past `endByte`. */
async function readOutput(db, sessionId, { fromByte = 0, limitBytes = 65536 } = {}) {
    const from = Math.max(0, Math.trunc(Number(fromByte) || 0));
    const limit = Math.max(1, Math.trunc(Number(limitBytes) || 0) || 65536);
    const span = await db.prepare('SELECT MIN(start_byte)::bigint AS base_byte, COALESCE(MAX(start_byte + byte_len), 0)::bigint AS next_byte FROM session_output_chunks WHERE session_id = ?').get(sessionId);
    const baseByte = span && span.base_byte != null ? Number(span.base_byte) : 0;
    const endByte = span ? Number(span.next_byte) || 0 : 0;
    const effFrom = Math.min(Math.max(from, baseByte), endByte);
    // Only the chunks below endByte: one appended after the span was read waits for the next read.
    const rows = effFrom < endByte
        ? await db.prepare('SELECT stream, start_byte, byte_len, data FROM session_output_chunks WHERE session_id = ? AND start_byte + byte_len > ? AND start_byte < ? ORDER BY start_byte ASC').all(sessionId, effFrom, endByte)
        : [];
    const parts = [];
    let taken = 0;
    let cursor = effFrom;
    for (const r of rows || []) {
        if (taken >= limit) break;
        const start = Number(r.start_byte);
        const buf = Buffer.from(String(r.data), 'utf8');
        let skip = Math.max(0, cursor - start);
        while (skip < buf.length && continues(buf[skip])) skip++;
        let end = Math.min(buf.length, skip + (limit - taken));
        if (end < buf.length && continues(buf[end])) {
            let back = end;
            while (back > skip && continues(buf[back])) back--;
            if (back > skip || taken) end = back;
            else { while (end < buf.length && continues(buf[end])) end++; }
        }
        if (end > skip) { parts.push({ stream: r.stream, startByte: start + skip, text: buf.subarray(skip, end).toString('utf8') }); taken += end - skip; }
        cursor = start + end;
        if (end < buf.length) break;
    }
    return { chunks: parts, nextByte: cursor, baseByte, endByte, truncated: from < baseByte };
}

module.exports = { present, insert, get, lock, listOf, open, openCount, dueDeskCleanup, claimDeskCleanup, endDeskCleanup, retainDeskCleanup, update, noteCommand, newSessionId, deskOf, digestOf, deskSeconds, appendOutput, readOutput };

module.exports.maintenance = { ttlDeadline, idleDeadline, deskDeadline, dueExpiry, dueLease, noteLeaseCheck };
