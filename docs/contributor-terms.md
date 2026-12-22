# Contributor terms

Plan new 339: people lending their own machines choose the terms explicitly, and the default is closed.

`GET /api/v1/me/contributor` and `PUT /api/v1/me/contributor` are for the signed-in person only (a user token;
services and anonymous callers are refused). Until the person saves terms, `GET` answers the closed defaults:
`enabled: false`, no machines/kinds/models/hours, concurrency 1, hourly price 0 (volunteer), audience group with
no group, and no verification opted in.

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
| `audience` | `everyone`, `followers`, or `group` with a `group` name |
| `verification` | opt-in flags `{ canaries, spot_reruns }` |

An unknown field, missing choice or invalid value is `422 run.contributor.invalid` and leaves the previous
document untouched. Saving terms records choices only: it does not publish an offer, place a request, turn on
any production setting or move credits. Placement and payout enforcement are separate slices.
