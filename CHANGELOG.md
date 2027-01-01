# Changelog

Notable changes to OpenVibe.Run. The service is unreleased; everything below is `0.1.0` in progress.

## Unreleased

### Fixed

- The job poller reads who is placed and running once a tick, not once per waiting job (711,940 reads of 27 ms since
  mid-November): the tick's jobs share that list, and each slot the tick takes is added to it. Right before a send,
  Run reads only the chosen machine again and claims its slot under a lock for that machine, so two pollers (two Run
  processes) never fill a machine past its free slots, and never both send the same job, which used to make the
  slower one stop it on Bot. Every send claims its job, also one to a machine that states no worker slots or to the
  managed-browser provider, where both pollers still sent the same job.
- Daytona's computers, which OpenVibe.Exchange prices by the core since 2026-12-29 (`daytona-us-1core-2gb`,
  `daytona-eu-1core-2gb`), quote again: at the row's own price for 1 core and 2 GB, asking Daytona's API for 1 vCPU
  and 2 GiB, what a core always holds, and saying so in the quote. A host whose `price_id` still names a retired id
  (`daytona-us-2x4`, `daytona-eu-2x4`) is told the id to choose instead, quote-only, instead of finding nothing.
- When a person deletes their account, their queued jobs end `cancelled` in the erasure and lose their arguments,
  input refs included, so none is sent after they are gone; a start wait holding one ends too, and each writes its
  `run.job.cancelled` (and the agent step's end) and ends its stream. A job submitted for them in the two hours after,
  under a delegation Run cached before the erasure, is refused instead of queued under their id, and so is a session
  opened for them (with the sign-in they had before, or by a service naming them); a queued job the poller had read
  before the erasure is checked again right before its send, and not sent. Their open sessions
  and desktops end in the erasure, so none is placed, extended, metered or saved afterwards; a desktop whose money
  Billing has not settled yet, or whose desk is still being closed, keeps only its row's money and desk record, so its
  minutes are charged and its hold given back, and the deleted accounts' sweep removes that row once both are done;
  one whose settle Billing left unresolved keeps its row and Billing's answer for good, and a row kept only for its
  money names no one. A placed job of theirs that its node refuses is not queued again for another node, but ends
  cancelled; a job of theirs placed or running at the erasure now mirrors its start and ends with its event (its
  requester reads `system:deleted`), and the project's job list stays readable. No sign-in of theirs is saved after the
  erasure, not by a save that was under way, nor by a sign-out with their old sign-in; and no snapshot of a session row
  the erasure kept is taken (404), nor kept from a capture that was under way.
- Job polling rotates through bounded queued and active batches so older unplaceable or running jobs cannot hide
  later jobs. Output cursors, delivered cancels and consecutive missing-job counts survive between pages.
- Large job-output bursts are split into complete Unicode-safe stream events instead of losing everything after
  65,536 characters. A reconnect cursor ahead of a restarted or reclaimed stream replays its retained events,
  including the seeded state and terminal end.

### Added

- A job that may reach the internet (egress `public` or `openvibe-only`) goes only to a machine whose owner lends its
  connection (`network_for`, openvibe-contracts v0.523.0): `everyone` lends it, `owner` keeps it for the owner's own
  jobs, and an offer that does not say is `owner` unless Run rented the machine. A job with no network goes anywhere.
  A job that waits only for this says so (`run.no_connection_lent`) in `GET /api/v1/jobs/:id?explain=1`, at its end
  and as the 422 of a pinned submit.
- Contributor terms decide which community machines take a job (follow-up of plan new 339), off unless
  `RUN_CONTRIBUTOR_TERMS=on`. On, a job goes to a community machine only while a person's terms in force
  (`contributors.inForce()`, the machines they own now) name that machine, the job's class among the kinds and the
  hour now (UTC) inside one of their windows. Terms Run cannot honour yet keep the machine out: an audience other
  than everyone and a price above 0. No terms means no. The terms are read when the job is chosen and again, afresh,
  right before the send, so an offer turned off or a machine that changed hands while the job waited is never sent
  to. A job pinned to such a machine waits queued. A read that fails, whether Run's own or Network's list of whose
  machine is whose, keeps the job queued and never sends it on a guess. Sessions and the compute autoscaler do not
  read the terms yet.
- Which machines would lend you a desk, and for how much: `GET /api/v1/me/desk-hosts?kind=browser|desktop` lists the
  hosts a new session of that kind would go to now (your own machines lending it, official hosts, community hosts if
  you chose them), each with its name, class, room yes or no and the most an hour costs you there (`hour_nano`, the
  unit of `approved_hour_nano`, and in words; `exact` only when it is 0), plus whether Billing takes a priced
  desktop's hold now (not while it is frozen, when the host stays listed as not open, since a start free to you still goes ahead; a free desktop needs none; a price Run could not read
  leaves the host listed with `hour_nano: null`, not open). Your sign-in or a service
  acting for you with `run.session.create`; a service naming nobody is 403; Bot not answering either of its lists is
  503, a 404 or a reply without a host list is 502. Read only, at Billing too: the public price book, the most you can pay,
  never your own price, whose read stores your price-lock day (a quote Run kept is no proof Billing still has one: an
  erased account loses it). Nothing names another person's machine. Local OpenAPI entry until openvibe-contracts has the route.
  Each of a person's two Bot lists is read at most once per 5 s, looks at the same moment sharing one read (all of Run's
  desk calls share one limit at Bot, so uncached looks from one person could use it up for everyone); a failed read is not kept.
- A person's own creation workflows (plan new 337): `POST /api/v1/workflows/submissions` takes `{ play, blueprint,
  destination }` from a person (a first-party service acting for them), runs the same `review()` OpenVibe's Blog post
  workflow passes, and answers its result: 201 with `review` when it passes, 422 `run.workflow_review_failed` with
  `review.errors` when it does not (nothing kept). Both documents must name the person as author (422
  `run.workflow_not_yours`), Run's own ids are taken (409), and a play version never changes (the same again is 200,
  other documents 409). `GET /api/v1/workflows/submissions` lists the person's own that pass review today, through the
  same project and service only, a page at a time (`?cursor=`, `next_cursor`: a page reads at most 200 kept rows and
  its cursor leads past those that fail review, so no older one that passes is out of reach); nothing is public. Off unless `RUN_WORKFLOW_SUBMISSIONS=on`; exported and erased with
  the account (migration 0053).
- Contributor terms offer only your own machines (follow-up of plan new 339): `PUT /api/v1/me/contributor` with
  `enabled: true` checks each listed machine against Network's internal list of user-owned machines, the list job
  placement reads, read afresh. A machine that is not yours is 422 `run.contributor.not_your_machine`, naming the
  machine but never whose it is; an offline machine of yours still counts (Run reads Network's machines marked down too, never into placement's list). A list that cannot be read is 503
  `run.contributor.check_unavailable` and saves nothing. Turning the offer off needs no check. A save that was checking
  when a newer save landed (an "off") is 409 `run.contributor.changed`, so the "off" stays; the same document sent
  twice at once is one save. `inForce(subject)` gives the terms an enforcer may use: only the machines the person owns
  now, terms saved before this check included, and off when none is left. Nothing reads the terms yet.
- Jobs that wait for their start (plan 377, off by default): with `RUN_JOB_START_WAITS=on`, a create naming `starts_at`
  (at most 7 days ahead) holds the job queued in an openvibe-sdk/events time wait on the new `event_waits` table
  (migration 0050, `waitsSchema()`), made in the create's own transaction; the wait's `onEnd` releases the job in the
  wait's transaction and the poller places it. Its `ttl_ms` counts from the start. A held job is neither placed nor
  counted as compute demand. Cancelling it ends its wait. Any start still ahead holds the job, however near, and a start
  finer than a millisecond is read rounded up, so a job is never placed before its start. A job whose inputs are in the
  2 h input store may not wait for a later start at all (422 `run.job.starts_after_inputs`): the store says only whether
  the bytes are there, not how long they stay. Off, `starts_at` is 422 `run.job.starts_at_off`, and jobs held
  while it was on are still released at their start. The released `run.job-create-request@1` (1.0.0) has no
  `starts_at` and refuses extras, so Run reads `starts_at` itself before the contract, in 1.1.0's own form
  (OpenVibe.Contracts #596; any other form is 400), and the contract checks the rest; remove that with the pin to 1.1.0.
- `scripts/backfill-args-end.js`: a one-off for jobs created before 2026-12-22 13:00 UTC, which the sweep of ended
  jobs' long arguments never takes, so their stream sound (~54 GB) stays. A dry run by default (counts the old ended
  rows still due); `--apply` removes their long texts through the sweep's own statement (`sweep({ before })`), keeping
  each one's hash and size, and exits 2 if rows are still due afterwards. Nothing runs it on its own.
- Input refs (plan-captions-1223, step 2): a job argument sent to `POST /api/v1/jobs` whose `ref` is one the input store mints
  (`ji_` and 32 lowercase hex) and that has a `sha256` and a `bytes`, which must be openvibe-sdk/job-inputs `put()`'s descriptor (`{ ref, sha256, bytes, type }`,
  with or without its `expires_at`, no other key, each value of its own type, or 422), names bytes in the short-lived
  input store instead of carrying them; any other object, such as a checks matrix with `ref`, `sha256` and `bytes`
  axes of any values (a branch `ji_release` included), is plain JSON as before, and the jobs Run makes itself (a
  check's, a race's sides) record no ref at all, so a caption job's row stays under 4 KB where `audio_b64` made it
  ~430 KB (the old field still works for one release). With an input store plugged in (`createApp({ inputs })`), a ref
  whose bytes are gone is refused 422 `run.input_gone` before a row exists (the same idempotency key may be sent again
  with fresh bytes), is checked again right before the send (gone: the job fails `run.job.input_gone`, never runs on
  nothing; a store that cannot answer is 503 / a retry), and the bytes of every ended job are removed by a sweep every
  30 s (migrations 0035, 0036). The submit's check and insert and the sweep's last look for a live job naming the
  bytes and their removal hold one lock per ref, so a job is never accepted on bytes another job's end is removing.
  Without one, refs pass through unchecked.
- A start route for creation workflows (plan new 337), off unless `RUN_WORKFLOW_STARTS=on`:
  `POST /api/v1/workflows/:id/runs` takes a person's filled-in form (`{ inputs, model? }`, through a service acting
  for them) and starts one run of the Writer role as a `linux` job. openvibe-sdk/agents/blueprint `compile()` fills the
  form with no install, so every tool asks first and the money budget is the SDK's one-time cap, of which the Writer
  gets its share. A field sent as null, an object or a list is 422, never a run on the words "null". The
  Idempotency-Key is permanent, as on `POST /jobs`, and is at most 109 characters here (it is kept as
  `workflow:<id>:<key>`), checked before anything is stored. While Run drains for an update (`RUN_DRAIN_FILE`) a
  new start is 503 `run.draining` and writes nothing, as on the other producers; a repeat still answers its run. When
  starts are on and a machine can take the job, the `/workflows` card shows the start call.
- A creation workflow next to the race (plan new 337): `blog-post`, an `agents.play@1` whose writer role runs the
  `agents.blueprint@1` `bp_run-blog-post@1` (its form: blog, topic, length; a medium-size model; the Blog MCP tools
  `blog_feed` and `blog_draft`, each asking first), a reviewer on another model family that checks the notes against a
  written bar, and a destination: a draft on the person's OpenVibe.Blog that nothing publishes. `review()` in
  `server/plays/create.js` is the one path to the list and never reads the author, so a workflow by OpenVibe and one
  by a person pass the same checks. `GET /api/v1/plays` lists it after the race, and `/workflows` shows its card with
  the form, model, tools, destination, check and billing, and its blueprint. No call starts it yet, and the card says
  so.
- `/workflows`, the public catalogue of the agent workflows Run lists (plan new 337): one card per play (today the
  `race`) with its roles, steps and stop rule; whether this deployment can run it now, read from its own state (the
  job loop, a dispatcher that can send a `linux` job to a machine, the matchmaker's entrants) with what it still needs;
  how it is billed (per second each side runs, metered by the machine's link and charged by OpenVibe.Billing, at most the
  wall time given, 5 minutes by default, shared by the sides; Run states no amount or currency, and no rental quote
  stands in for one); a `POST /api/v1/races` call only when a race would run, as `matchmaker: true` only when the
  matchmaker can pair and otherwise naming the entrants; and the very `agents.play@1` document `GET /api/v1/plays`
  answers. In the navbar, the sitemap, `llms.txt`, the IndexNow batch and as a Markdown twin. The dispatcher answers
  `places(class)`: whether a job of that class can leave the queue here at all.
- A session's still says what its picture is (plan item 170): when the desk's `screen` answer carries Link's `frame`,
  `GET /api/v1/sessions/{id}/still` also answers `X-OV-Frame-Seq` (how many different pictures this run of the desk
  has shown), `X-OV-Frame-Changed` and `X-OV-Frame-Blank` (one flat colour, such as an empty white page), each only
  when the desk said it and well formed. A viewer can skip a picture it already has and say "nothing has loaded yet"
  instead of showing a white box. A desk without `frame` and the curtain picture answer no such header. A desk that
  answers late is checked again first: a picture whose capture began before the curtain went up (or up and down), a
  sign-in fill began or the session ended is never shown or kept, even when another Run process made the change.
- The Arena's race on the one engine (compare-arena-ecosystem.md §3, contracts 0.422.0): the `race` play as
  `agents.play@1` (one role per side, one parallel phase, an even budget split, `blind: true`, stop on person), listed
  by `GET /api/v1/plays`; `POST /api/v1/races` starts one child `linux` job per side (2–4) under one parent race with
  the same share of the budget each and answers the sides labelled `a, b, …` without names; `GET /api/v1/races/:id`
  returns each side's output so far and its receipts when ended, the names only after a judgement;
  `POST /api/v1/races/:id/judgement` records one `bench.match@1` on Bench (source `arena`, shown order, `blind: true`,
  the receipts, a `human_pairwise` judgement with an HMAC of the person) before revealing the names. Only the person
  who started the race, through the same first-party service, may read or judge it. `matchmaker: true` picks two
  entrants of different model families from `RUN_RACE_ENTRANTS` while Bench has no matchmaker endpoint. Migration
  0020 adds `run_races`. The race request/answer has no released contract yet, so it is validated in
  `server/races/service.js`; everything it stores or sends is validated where a contract exists.
- With `RUN_SESSION_ORIGINS_ENABLED=1`, a browser session may name exact HTTP(S) origins at creation. Run stores the
  list with the session, places it on a user-owned desk that can enforce the boundary, and sends the same list when
  leasing that desk. Commands cannot replace the list. The switch is off by default.

- One Computer (plan 2026-11-07, contracts 0.327.0): `run.session@1` carries `task_id` (the OpenVibe.Actor task the
  session is the Computer of, so the session points back at the task) and `curtain` (the privacy screen).
  `GET /api/v1/sessions/{id}/still` answers the desk's newest frame as a small JPEG (at most 640 px wide, cached for a
  second so it captures at most once a second) from the desk's own capture on the session's lease; it is the session
  person's alone, a signed-out visitor gets 404 like a missing session, `Cache-Control` is `private, no-store`, and
  while `POST /api/v1/sessions/{id}/curtain` holds it up the answer is the curtain picture, never the screen.
  Migration 0008 adds `task_id` and `curtain`.
- Placement A1 (openvibe-sdk 0.76.0): `server/dispatch/placement.js` calls `place()` — Bench priors (an hour's
  cache), the person's learned counts and one plain line — and the same answer is stored on the job. `GET
  /api/v1/jobs/:id?explain=1` answers the line beside the contract body. `placement_outcomes` (migration 0007) learns
  one outcome per ended job: exit 0 is ok, a failure or a timeout is not; a cancelled job is not counted.
- The repository skeleton (plan T14 step 4, R1a): `server/config.js` on port 4920, `server/db.js`,
  `server/app.js`, `server/index.js`, `server/observability.js` (`/api/health`, `/api/ready`, `/release.json`,
  loopback-only `/metrics`), `server/api/auth.js`, `server/events/outbox.js`, `migrations/0001_jobs.sql`
  (`run_jobs`, `run_events_outbox`), `STATUS.json`, the nginx vhost and the systemd unit.
- The job API (plan T14 step 5, R1b): `POST /api/v1/jobs` (`run.job.submit`), `GET /api/v1/jobs/:id`
  (`run.job.read`), `GET /api/v1/jobs` (`run.job.list`), `POST /api/v1/jobs/:id/cancel` (`run.job.cancel`),
  `POST /api/v1/jobs/:id/stream/ticket` and `GET /api/v1/jobs/:id/stream` (`run.job.stream`) and
  `GET /api/v1/admin/jobs` (`run.job.admin`) — each validated against its released contract, with the project and
  the requester taken from the token alone.
- `run.job.queued|started|succeeded|failed|cancelled|expired` through `run_events_outbox`, written in the same
  transaction as the state change, and the two-minute single-use stream ticket with the SSE stream (replay,
  monotonic `seq`, `Last-Event-ID`).
- `server/dispatch/index.js`: the dispatcher-bridge seam (plan T14 step 6) as a no-op, so every job stays `queued`.

- The dispatcher bridge to OpenVibe.Bot (plan T14 step 6, R1c) and placement (step 7, R3): `server/dispatch/bot.js`
  (the client — `send`/`cancel`/`state` with Run's Network client-credentials token for audience `openvibe.bot`
  holding `bot.job.dispatch`, cached until 60 s before expiry), `server/dispatch/placement.js` (the Fabric offers
  plus `openvibe-sdk/placement` `plan()`, with `user-owned` eligible only when the job's requirements name it) and
  `server/jobs/poller.js` (`RUN_POLL_MS`, default 1000 ms): the ttl sweep, the send, the mirror of Bot's state with
  one `run.job.*` event per state change, the node's stdout as stream `output` events, and the job_cancel.
- `GET /api/v1/jobs/:id/stream` also opens with a Bearer service token holding `run.job.stream` for the job's
  project, beside the ticket.
- The managed-browser provider adapter (plan T14 R4a, `server/dispatch/browser-provider.js`): class `browser` jobs
  placed on a `kind=provider` offer named `browser-provider` are sent to the provider's API
  (`browser-provider.job-create-request@1`, the frame alone: no project, subject or requester), mirrored, cancelled
  and expired there; every answer is validated against `job-create-result@1` / `job-state@1` and a malformed one is
  never adopted. Configured by `RUN_BROWSER_PROVIDER_URL`, `RUN_BROWSER_PROVIDER_API_KEY` (Run's env only, never
  logged) and `RUN_BROWSER_PROVIDER_TIMEOUT_MS` (8000); off while the URL or the key is unset.
- Run's own metering of those jobs: the provider's claimed wall time is clamped to Run's observed duration + 5 s
  (a larger claim is logged and never billed), queued as `platform.usage-sample@1` readings in `run_usage_outbox`
  (`migrations/0003_usage_outbox.sql`) with the end state, and relayed to Billing (`RUN_BILLING_URL`) with a Run
  token for audience `openvibe.billing` holding `billing.usage.record` — used for nothing else.

### Changed

- A session Run is closing itself (Stop, its time, a Billing hold it could not keep) no longer ends as `host_lost`
  when a lease check, a still or a command runs while the desk is being closed: that probe finds the lease gone because
  of the close, and the close now writes how the session ended. Main's `sessions-desktop-billing` test failed on this
  race under PostgreSQL.
- Deleting an account now removes the arguments of the person's jobs, not only their name on them: an ended job
  loses every argument (short ones too, so no guessable hash is kept) in the erasure; a queued or running one keeps
  them until it ends, then the 10-minute sweep removes them, as it does for jobs tombstoned before this change
  (migration 0043, an index). A repeat of such a job's idempotency key is a 409, since nothing is left to compare it to.
  The races the person started (`run_races`, which holds the prompt beside the child jobs' args) are exported
  (`races.json`, without the blind sides) and deleted with the account; until now they kept the prompt and the
  person's id for good.
- `GET /api/v1/me/placement` no longer answers a failed database read as "official only, never chosen": it is an
  error, the failure is not cached for 30 s, and the person's real choice is back on the next read. `PUT` answers
  the choice it wrote. Placement still treats a failed read as official machines only. A read that was out while the
  choice was saved is no longer cached over it (turning community machines off held for up to 30 s otherwise), and a
  job pinned to a community machine whose owner's choice cannot be read is a 503 retry, not 422
  `run.job.community_off`.
- Cancelling a `placed` job no longer settles it at once: a job Run has handed to Bot is marked `cancel_requested`,
  Bot is asked for `job_cancel` and the job ends when Bot reports it — Run never says `cancelled` for work a node may
  still be doing. A `queued` job (sent nowhere) is still cancelled at once.
- `POST /api/v1/jobs` no longer places eagerly: the poller sends each queued job, so a submit never waits on Network
  or Bot and a job whose lifetime ran out is never sent.
- `RUN_JOBS_INTERVAL_MS`/`RUN_DISPATCH_INTERVAL_MS` are replaced by `RUN_POLL_MS` (the poller's own interval).
- `usage.wall_ms`/`usage.seconds` are Bot's metered wall clock: 0 until the job's `job_exit` (Bot is the meter).

### Notes

- OpenVibe.Bot owns the node link and the per-second metering of the jobs it carries (plan T14 L1); Run's Billing
  token is for the external provider's jobs only.
- The repo is not deployed; the first deploy needs `ovhost`'s inventory, the `ov_run` database,
  `/etc/openvibe/run.env` and `openvibe.run` DNS (see STATUS.json).
