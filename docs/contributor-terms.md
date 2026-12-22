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
| `machines` | explicit host scope: `dev_…` machine ids, at most 16 |
| `kinds` | what may run there: `browser`, `desktop`, `code`, `linux`, `function`, `ai` |
| `models` | models offered when `ai` is among the kinds |
| `hours` | UTC windows `[{ start, end }]`, `0 ≤ start < end ≤ 24`, non-overlapping |
| `concurrency` | whole number 1–64 |
| `price` | `{ per: "hour" | "million_tokens", credits }`; 0 credits volunteers |
| `audience` | `everyone`, `followers`, or `group` with a `group` name (required while `enabled` is true) |
| `group` | group name for `audience: "group"`; may be null when the offer is disabled |
| `verification` | opt-in flags `{ canaries, spot_reruns }` |

An unknown field, missing choice or invalid value is `422 run.contributor.invalid` and leaves the previous
document untouched. Saving terms records choices only: it does not publish an offer, place a request, turn on
any production setting or move credits. Placement and payout enforcement are separate slices. Contributor terms
are included in the owner's account export as `contributor-terms.json` and deleted with the account by account
deletion.
