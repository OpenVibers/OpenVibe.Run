# Computer pools and compute broker

Run owns scheduling, session leases, autoscaling and rental accounting. Computer is the front door;
Exchange shows GPU quotes; AI retains GPU inference runtimes and its nano-USD ledger.

## Existing machines and strategies

Set `RUN_COMPUTE_POOLS` to a JSON object keyed by pool name, and `RUN_COMPUTE_INVENTORY` to an
operator-controlled JSON object keyed by Bot machine id. These are non-secret configuration.
For example, a browser pool has `kind: "browser"`, `strategy: "automatic"`, `currency: "EUR"`,
`min_warm: 1`, `max_machines: 3`, `slots_per_machine: 8`, `target_wait_ms: 30000`,
`idle_grace_ms: 600000`, `max_hourly: 0.10`, `providers: ["hetzner", "ovh"]`.
A machine entry has `pool`, `tier` (`home`, `dedicated`, `community`, `partner`), `ram_mb`,
`measured_peak_ram_mb`, `region`, `hourly`, `currency`, optionally measured `latency_ms`,
`queue_ms`, `gpu_mb`, and `egress: "ovh-tunnel"`. Own-machine identity always comes from Bot.
Public offers cannot claim an OpenVibe trust tier. Missing RAM/price means ineligible, not free.

`POST /api/v1/sessions?pool=browser&strategy=cheapest` keeps the released request contract.
Strategies are `automatic`, `cheapest`, `fastest`, `private`, `own`; the request overrides the
pool default. The pool and strategy are part of idempotency and persist on the session.
`GET /api/v1/sessions/:id?explain=1` adds the recorded decision, tier, price and reasons for its
owner. Normal reads remain contract-compatible. Fastest uses measured latency; an unmeasured
host has no advantage. Region and privacy constraints never relax to satisfy a queue.

Automatic walks own → home → dedicated → community → partner, rejecting health, capacity,
queue-wait and price failures first. New rentals are ranked with their configured disk/network
allowance; unavailable keys or exhausted provider caps do not hide eligible alternatives.
Home public egress requires an OVH tunnel. RAM packing
uses at least 300 MB/browser and 2048 MB/desktop, subtracts 1 GB for the system, and respects
Bot's slot ceiling. Configure measured peaks from load tests; these defaults are not measurements.

For jobs, `RUN_COMPUTE_JOB_POOL` applies the pool policy to Fabric offers after the existing
SDK planner's hard checks. Inventory `free_ram_mb` and `free_slots` cover offers whose public
projection omits capacity. Job `requirements.objective` selects cheapest, lowest-latency or
private; an explicit `node` remains pinned. Draining rentals reject both sessions and jobs.
The dispatch result retains placement reasons and estimated hourly cost.

## Hourly offers, public (12-05)

`GET /api/v1/compute/offers?kind=linux&ram_mb=2048&max_hourly=0.01&region=eu` answers, for anyone (CORS `*`,
`Cache-Control: public, max-age=60`), every route that could run a machine of that kind now:

- `route: "node"`: our own and shared nodes (first-party, community, partner such as a TierHive VPS enrolled as a Link
  node with its `hourly` in `RUN_COMPUTE_INVENTORY`), grouped by tier and region with machine and free-slot counts.
  A person's own machine is never listed; no machine id or owner leaves.
- `route: "provider"`: each pool's providers' live quotes (`openvibe-sdk/compute`), at most one read per provider per
  five minutes, ranked in dollars (`RUN_COMPUTE_EUR_USD`, default 1.08, for ranking only), each with `available` and,
  when false, the `reason` (no key, no monthly cap, dry run, or the provider's own: TierHive's API is not open yet).

`selected` is the first route that can run now; `cheapest_quote` the cheapest provider route even if it cannot.
TierHive (`tierhive`, 12-05) quotes from its public price feed; `RUN_COMPUTE_TIERHIVE_API_OPEN=1` with
`RUN_COMPUTE_TIERHIVE_KEY` once its API opens.

## Rental switches: all default off

- `RUN_COMPUTE_ENABLED=1` enables pool reconciliation; `RUN_COMPUTE_DRY_RUN=0` permits provision.
  Dry run defaults on. Cleanup of already-created rentals continues when either switch is disabled.
- `RUN_COMPUTE_OWNER` is the Network subject whose Bot host list the operator manages.
- `RUN_COMPUTE_OPERATORS` is a comma-separated allowlist of Network user subject ids.
- For each provider prefix `RUN_COMPUTE_HETZNER_`, `RUN_COMPUTE_OVH_`, `RUN_COMPUTE_VAST_`,
  `RUN_COMPUTE_RUNPOD_`, set `KEY`, `MONTHLY_CAP`, `CURRENCY`, and `IMAGE`. Cap is a decimal
  amount in that currency, default `0`. Image must be a prepared, isolated Link worker image.
  Never put credentials in the inventory, pool JSON or image. Enrollment is an operator step.
- Also set `EXTRA_HOURLY` to a conservative bound for disk/egress and `COSTS_BOUNDED=1` only
  after enforcing that bound in the worker/network. Without both, live provisioning is refused.
  Public catalogue prices alone do not bound bandwidth or persistent-volume charges.
- OVH additionally needs `PROJECT`, `APPLICATION_SECRET`, and `CONSUMER_KEY`; `KEY` is the
  application key. This adapter uses EU API/IE catalogue, EUR including catalogue tax. Hetzner
  Cloud quotes EUR including tax and provisions IPv6 only. Vast and RunPod quote USD.
  Do not mix currencies or guess an exchange rate.
- GPU inference should use AI's existing `ai.gpus` settings and ledger. Leave Run's Vast and
  RunPod caps at zero unless intentionally operating a separate worker pool with a separate budget.

- **GPU.ai** (`RUN_COMPUTE_GPUAI_`: `KEY` from gpu.ai's dashboard, API Keys; `MONTHLY_CAP`; `IMAGE`): on-demand GPUs
  from many clouds, billed per second, prices from its public catalogue (an RTX 4090 from $0.38 an hour, an H100 from
  about $2.90 on 2026-12-05). A rental pins the quoted offering, never pays above the quoted price, and terminates
  itself at the job's runtime cap. New gpu.ai accounts may spend at most $20 an hour on GPUs at once.

No-key quotes: auction, OVH public catalogue, Vast, RunPod, GPU.ai, and community offer reads, subject to
upstream availability. Hetzner Cloud needs a token; OVH needs credentials to resolve live project
flavors. Auction purchase is quote-only pending cancellation/liability implementation. Community
inference offers are not hourly machine rentals; use AI's existing routing or an existing Bot desk.

The broker reserves a bounded runtime (at most one hour) plus a deletion allowance before calling
a provider. Integer micro-currency arithmetic and database locks serialize cap checks. Unknown
creation outcomes block new rentals and retain their reservation across restarts and months.
A pending release also blocks new purchases from that provider until deletion is confirmed.
Every provision, release, drain and strategy change is journalled. Deletion must be confirmed by
provider health before releasing the reservation; a refused deletion continues to accrue cost and
can exceed a reservation. The journal flags this. No software can guarantee an upstream provider
will honor deletion while unavailable; the operator must handle failed releases promptly.
Run asks for a deletion at most 20 times (one try a reconcile pass). After the last unconfirmed
try the rental is `release_failed`: it is never asked again, keeps its reservation, its machine
takes no work, its provider sells no new rental, and `GET /api/v1/compute` lists it under
`failed_releases` with an alert. Each pass only probes its health, and the first probe that says
deleted settles it. A failed or unclear probe keeps it failed.

## Operator view and lifecycle

`GET /api/v1/compute` shows pools, strategies, machines, sessions, current hourly cost, spend,
committed budget and cap; `?format=json` gives the same data. Only allowlisted signed-in operators
can read it. Strategy forms require same-origin writes. Quotes are at
`GET /api/v1/compute/pools/:pool/quotes`; they never spend.

A prepared worker that enrolls a fresh Link identity under `RUN_COMPUTE_OWNER` and reports the
provider-assigned rental label as its machine name is bound automatically. Bot must identify it
as that owner's own machine; community/shared name claims are never accepted. Its quote supplies
the pool and RAM inventory. The image's enrollment mechanism is an operator prerequisite.
When more than one of the owner's online machines carries the rental's name, none is bound: the
rental stays starting with `last_error` "not bound: N machines carry its name (…)", the journal
records `machine.bind_ambiguous` once for each set of machines, and the compute page (and
`status().ambiguous`) says so until only one is left (then it binds) or none is.

For workers without this naming integration, put the machine id in trusted inventory and bind it
with `POST /api/v1/compute/rentals/:id/bind`, JSON `{ "machine": "dev_…" }`, as the operator with
an Origin matching Run. Automatic secure enrollment itself is not implemented here; do not bake reusable Link credentials into an image. Unbound rentals
count as starting capacity and are deleted at their deadline; never regarded as usable desktops.

Scale-up counts only demand a rental can serve and capacity the waiting person may use: a session
with an origin list (it runs only on the person's own unshared desk) never asks for a rental, and a
free slot counts only when an overdue session or job that may use it is matched to it. A session is
judged through the waiting person's own view of the machines from Bot, as placement judges it: the
compute owner's lent machine is community to them (usable only if they chose community machines and
their requirements allow it), and their own lent machine is theirs whatever they chose. A queued job
may use a machine the compute owner sees as community only if its person chose community machines, or if the job
names `user-owned` and Network's list of people's own machines (the one the job placer reads) says the machine is the
requester's and runs the job's class; that list unreadable leaves the job out of the pass.
A rental is bought only for a wait it could serve, judged as placement will judge it: Bot pairs a rental for the
compute owner and marks it official from its first minute, and Bot gives a lent machine its trust from that mark alone,
so a rental is the compute owner's own machine to them and first-party to anyone else, whatever the compute owner's
other machines (or a rental bound under a former owner) look like in that person's view. A person who did not choose
community machines is therefore served by a rental; a session whose requirements leave first-party out (or, for the
compute owner, user-owned) never pays for one. Bot turns on only browser sharing when it pairs a rental and lends
another person a whole desktop only where its owner lends desktops, so a rental never serves anyone's desktop session
but the compute owner's: another person's desktop wait never pays for one. A wait no free slot and no rental
can serve is no demand: it neither rents nor keeps an idle rental from draining. A pool never places a desk on a host
whose trust class is not one Bot gives (`user-owned`, `first-party`, `community`).
A slot serves a wait only if placement could choose it for that wait: its region, price ceiling, strategy and
owner count, so a free desk outside a wait's region never stands in for the rental that wait needs. A job's
worker (its own one or any other) is in the region and has the free memory its node offer from Network states
(`capacity.memory.available_mb`; the inventory note only where it states none), as the job placer reads it. Where a
machine publishes several offers, the one that runs the pool's class speaks for it (up before down, the most free memory
first), as the job placer takes only those as candidates, never whichever came last; those offers
unreadable leave every job out of the pass.
A person's machines or choice that cannot be read leave that wait out of the pass: an error never rents, at any
wait target (0 included). Bot's 404, a reply without a host list, or a host entry Run cannot read (a machine id that
is not Bot's `dev_…` id, such as a blank or padded one, a machine listed twice, an unknown trust class, no free count)
is such an error, never "no machines", and a compute owner's view that cannot be read skips the pass's scaling. Each
pool's waits are read again when that pool is counted, after the pass has read people's machines, and the pool is
counted again right before the purchase, every waiting person's choice read afresh (never the pass's earlier answer or
a cached one): a rental is bought only while the wait it is for is still the oldest one no free slot serves, so a person
who chose community machines meanwhile is matched to a free community slot instead. A wait cancelled, ended or placed meanwhile buys nothing, nor does a wait an older wait's ended
request has left a free slot to. A rental is bought to the requirements and strategy
of the oldest wait no free slot serves, never of an older wait a free slot already serves. The same tick stops rentals
at their deadline and cap, so it reads people's machines from Bot for at most 30 s a pass, every pool together, and
asks nobody else in any pool once Bot has failed to answer; a wait not asked about is left out of that pass too. The
people asked least recently are asked first, whatever their pool, so slow reads in one pool cannot starve another.

Ordinary scale-down marks a host draining, excludes it from placement, waits for zero sessions,
then requests deletion. At the runtime/budget limit, Run ends sessions before release. Unknown
host observations never count as zero occupancy. Each rental's stop deadline survives restart.
Desktop sizing is available, but the current released Bot session API creates browser desks only;
full Linux desktop execution still needs the Computer/Link runtime work and security review.

Checks: `npm test -- compute sessions dispatch`; the full suite is `OV_ALLOW_SUITE=1 npm test`.
The SDK dependency is pinned to the reviewed job commit until its PR is merged and released;
replace that pin with the resulting SDK release before shipping. Do not deploy this PR before
Opus reviews money, worker enrollment, privacy and cancellation behavior.

## Local synthetic placement measurement (D5–D6)

Run `node scripts/bench-compute-placement.js` after installing the pinned dependencies. It reports serial p50/p95
wall time with a monotonic clock, 20 warmups and 200 samples per case: placement with 1, 8 and 32 already-authorized
first-party fixture hosts, a synthetic quote, and a broker dry-run decision. It uses the real Run broker and
the pinned SDK policy with local in-memory observations. The mock permits only selection-record writes in memory;
it has no DB connection, external fetch, provider mutation, or enrollment call. Neither a route nor a production
setting is changed.

Record the exact commit, Node version and test machine with numbers you compare. This isolates JavaScript broker and
SDK work, not SQL, HTTP, rental startup, host capacity, desk isolation, or actual pricing. Do not use the fixture
memory numbers to configure a pool; measured host peaks and owner funding/payout decisions remain separate.

One reference run on 2026-12-19, 13:36 UTC (Linux x86-64 cloud worker, Node v24.24.0, Run base `a70e9ef1`,
locked SDK v0.226.0):

| Fixture | p50 (ms) | p95 (ms) |
| --- | ---: | ---: |
| 1 authorized host | 0.015466 | 0.143326 |
| 8 authorized hosts | 0.181790 | 1.558974 |
| 32 authorized hosts | 0.120167 | 2.452533 |
| Mock quote | 0.001973 | 0.003127 |
| Dry-run decision | 0.000645 | 0.001818 |

This is one bounded synthetic run, not a latency target or a scaling curve. The 32-host median was lower than
the 8-host median in this run; the result does not establish the relative speed of those sizes.

## Owner-managed sandboxes (ask 356)

Network `/admin#ai` → platform settings → **OpenVibe.Run** exposes `run.compute` and
`run.compute_baseten`, `run.compute_daytona`, `run.compute_e2b`, `run.compute_fly`.
Only Network's owner-ranked admin proxy can use `run.config.manage`. Keys are write-only,
sealed by shared/config; Run refuses a secret PUT without `OV_CONFIG_KEKS`. The owner supplies
keys later; this release supplies none. Changing settings activates them without restart.

Start with `run.compute.enabled=false`, `dry_run=true`. Add a pool with `kind`, `providers`,
`strategy: "cheapest"`, `currency: "USD"`, a region, `max_machines`, `max_runtime_ms` and
`slots_per_machine`. Set `owner` to the subject owning the enrolled machines. Set `job_pool`
for queued agent jobs using their actual runtime class (`code`, `linux`, or `function`); set measured RAM per worker for that image. Browser sessions select the pool through their existing request query.
The four providers each default off, zero concurrency, zero cap and no allowed kinds.

For each provider set `price_id` from https://openvibe.exchange/compute, matching `region`,
prepared `image` (E2B template / Daytona snapshot), key, `allowed_kinds`, `max_concurrent`,
positive USD `monthly_cap`, bounded `extra_hourly`, and `costs_bounded`. Fly additionally needs
an existing app in `project`; Baseten can use `project` to select its team. Images/templates
must have exactly the selected quote's resource shape and enroll fresh identities through the
existing Link/worker path; E2B uses `provider-default` as its region marker because this API has no region selector; it cannot satisfy a named-region purchase. Its template CPU/RAM are checked against the quote before creation. The adapter does not create
accounts, apps, templates or reusable enrollment credentials. Keep `min_warm: 0` unless warm
capacity is intentional. The global enabled/dry switches must also be changed for provisioning.

The Exchange catalogue supplies dated public tariffs; its explicit expiry is enforced, and an
unavailable catalogue yields no new purchases. CPU adapters reject GPU requests; existing
RunPod/Vast and AI GPU routing remain the GPU path. Baseten/Daytona/E2B send native lifetime
limits; Fly relies on Run's durable deadline and delete reconciliation. A stopped resource is
not treated as deleted. Do not revoke a key while rentals still need cleanup.

Daytona is priced by the core since 2026-12-29 (`daytona-us-1core-2gb`, `daytona-eu-1core-2gb`:
`cpu: null`, `cores: 1`). A core is 1 or 2 vCPUs and Daytona does not say which, while its API sizes
a sandbox in vCPUs, so Run quotes the row at its own price for 1 core and 2 GB and asks for 1 vCPU
(what a core always holds) and 2 GiB, saying so in the quote's `size_note`. The other adapters size
by the vCPU and skip a core row. A `price_id` the price list no longer has (the retired
`daytona-us-2x4` and `daytona-eu-2x4`) quotes the region's current rows as quote-only, each reason
naming the id to choose instead.

Set `credit_amount` to a confirmed one-time grant and `credit_expires` to its actual UTC expiry.
Recorded charges and outstanding reservations reduce that grant across months; credits only
change ranking, never the gross hard cap. Untracked external use of the same grant is not
observable: use a dedicated account/budget, or set the credit to zero. A promotional free rate
requires both the owner expiry and Exchange's advertised expiry to cover the full reservation;
otherwise the ordinary price wins. At `promotion_expires`, rentals drain and no new ones start.
At 80% of committed cap, Run writes `budget.near_cap` and displays an alert in `/api/v1/compute`.
Network also shows these figures and warnings in the owner-only Worker compute budgets section of `/admin#ai`, through `/api/admin/ai/config/compute/status`. The Run view admits the configured machine owner as well as existing operators. Unknown provider
outcomes keep reservations, block retries and remain visible for operator resolution.
