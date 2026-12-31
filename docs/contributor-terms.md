# Contributor terms

Plan new 339: people lending their own machines choose the terms explicitly, and the default is closed.

`GET /api/v1/me/contributor` and `PUT /api/v1/me/contributor` are for the signed-in person only (a user token;
services and anonymous callers are refused). Until the person saves terms, `GET` answers the closed defaults:
`enabled: false`, no machines/kinds/models/hours, concurrency 1, hourly price 0 (volunteer), audience group with
no group, and no verification opted in.

Both `GET` and `PUT` return the saved terms plus two read-only response fields: `updated_at` (the Unix millisecond
time the terms were saved) and `explain` (the plain-language note). `PUT` ignores `updated_at` and `explain`, so a
`GET` response can be sent back unchanged (for example to reset to the closed defaults or turn the offer off), while
any other unknown field is still refused with `422 run.contributor.invalid`. With `audience: "group"`, a named
`group` is required while `enabled` is true; when `enabled` is false the group name may be absent/null, including
the closed defaults and a disabled preference.

A `PUT` replaces the complete document with:

| Field | Meaning |
|---|---|
| `enabled` | boolean; an offer needs machines, kinds and at least one availability window |
| `machines` | explicit host scope: `dev_…` machine ids, at most 16, each one of your own while `enabled` |
| `kinds` | what may run there: `browser`, `desktop`, `code`, `linux`, `function`, `ai` |
| `models` | models offered when `ai` is among the kinds |
| `hours` | UTC windows `[{ start, end }]`, `0 ≤ start < end ≤ 24`, non-overlapping |
| `concurrency` | whole number 1–64 |
| `price` | `{ per: "hour" | "million_tokens", credits }`; 0 credits volunteers |
| `audience` | `everyone`, `followers`, or `group` with a `group` name (required while `enabled` is true) |
| `group` | group name for `audience: "group"`; may be null when the offer is disabled |
| `verification` | opt-in flags `{ canaries, spot_reruns }` |

An unknown field, missing choice or invalid value is `422 run.contributor.invalid` and leaves the previous
document untouched.

Only your own machines can be offered. While `enabled` is true, every listed machine must be one that Network's
internal list of user-owned machines (the list job placement reads) names you as the owner of. An offline machine of
yours still counts: Network leaves a machine marked down out of that list, so Run reads those too, and a machine the
live list names belongs to whoever it names. A machine that is not yours, or that Network does not know, is
`422 run.contributor.not_your_machine`. The answer names the machine, never whose it is. When Run cannot read that
list, the answer is `503 run.contributor.check_unavailable` and nothing is saved. Turning the offer off
(`enabled: false`) never needs the check. If a newer save lands while an enabled save is being checked (for example
you turned the offer off), the enabled save is `409 run.contributor.changed` and the newer one stays. The same
document sent twice at once is saved once. When terms are enforced, Run uses only the machines you own at that
moment. Terms saved before this check existed, and machines that have changed owners since, are left out, and an
offer with none of your machines left is off. Saving terms records choices only: it does not publish an offer, place a request, turn on
any production setting or move credits. Payout enforcement is a separate slice.

Job placement reads the terms when `RUN_CONTRIBUTOR_TERMS=on` (off by default). A community machine takes a job only
while the terms in force of the person who owns it name that machine, the job's class among the `kinds`, and the hour
now (UTC) inside one of the `hours`. Until Run can honour them, an `audience` other than `everyone` and a `price` above
0 keep the machine out. `concurrency` is the most of other people's jobs on the machines you lend at once, all of them
together (your own jobs on your own machine do not count): another job waits queued until one ends. The terms are read
again right before the job is sent. When Run cannot read them, or Network cannot say whose machine it is, the job stays
queued. The compute autoscaler counts a free slot on your machine for a waiting job only while the terms would let that
job go there. Sessions do not read the terms yet. Contributor terms
are included in the owner's account export as `contributor-terms.json` and deleted with the account by account
deletion.
