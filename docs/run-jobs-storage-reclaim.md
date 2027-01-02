# Run jobs: storage reclamation and old backup decision

Decision (2027-01-01): **hold the table rewrite and any backup expiration pending an operator's evidence and approval.**
The code that removes old arguments is already on main. A table rewrite and the retirement of historical recovery
copies are separate maintenance decisions, not work to run at deploy time or in the dispatcher. This document
records the decision and acceptance evidence; it neither starts maintenance nor authorizes deleting a backup.

## What the repository establishes

- [Run #519](https://github.com/OpenVibers/OpenVibe.Run/pull/519) introduced the long-argument end sweep, and its
  description reported about 54 GB of historical stream sound. [Run #545](https://github.com/OpenVibers/OpenVibe.Run/pull/545)
  later reported a 112 GB database and added short-lived input references. Those are historical reports, not a
  measurement today; the input-store wiring and retirement of inline sound must be verified separately.
- [Run #577](https://github.com/OpenVibers/OpenVibe.Run/pull/577) added the operator-only one-off backfill for the
  old cohort. [The regular sweep](../server/jobs/args-end.js) and [the backfill](../scripts/backfill-args-end.js)
  preserve the row and the data needed for idempotency while removing eligible long arguments. The ordinary
  sweep skips jobs created before 2026-12-22 13:00 UTC. The backfill is dry-run by default, is resumable, and
  explicitly leaves physical space reclamation to the operator. No source in this checkout proves that it ran
  against production or that the old cohort is now empty.
- [Migration 0025](../migrations/0025_job_args_end.sql) already sets the TOAST autovacuum scale factor to 1%.
  A successful logical cleanup makes space reusable after vacuum; it is not a guarantee of free filesystem bytes.
  Neither the backfill nor a rewrite is a secure-erasure receipt for old copies or archived WAL.
- The [Run 40](cutover-pr-openvibe-run-40.md) and [Run 41](cutover-pr-openvibe-run-41.md) runbooks document
  pgBackRest and recovery-point validation. They do not inventory today's weekly backups, archives, replicas or
  other copies. Keep the existing recovery and retention policies until the responsible operator approves a change.

## Decide from evidence, not the old size estimate

The operator should record aggregate facts only (no job arguments, identifiers, sound, tokens or connection details):

- A completed logical-cleanup receipt, remaining eligible old rows, and how current input retention is verified.
  A failed, incomplete or inaccessible count is unknown, not zero. Still-running work must be preserved.
- The actual database major version, live and reclaimable heap/TOAST/index sizes, filesystem headroom, expected growth,
  WAL/replica capacity, and a target number of filesystem bytes that actually needs to be recovered. Keep those
  quantities distinct; an approximate historical table size is not a current reclaimable-byte estimate.
- A measured maintenance window and maximum tolerable interruption, verified recovery objective and an approved
  rollback/stop plan. Confirm that the job lifecycle, reporting and dependent services can tolerate the window;
  quiet traffic alone does not guarantee that a table lock is safe.

| Condition | Decision |
|---|---|
| Logical cleanup or measurements unconfirmed | Hold both rewrites; collect the missing evidence. |
| Space can be reused and the disk is not under pressure | Retain ordinary vacuum/autovacuum and monitor; no exceptional rewrite just to make a table smaller. |
| Filesystem space must be recovered, and a rehearsed exclusive-lock window and spare capacity are approved | Prefer the native table rewrite (`VACUUM FULL`) as the simplest candidate without a new extension; only a separately authorized operator may perform it. |
| Filesystem space must be recovered but the long exclusive lock is unacceptable | Evaluate a supported online table-rewrite tool such as pg_repack in a non-production rehearsal first; do not imply it is lock-free or install it from this PR. |
| Neither candidate meets the measured time, space, or recovery limits | Hold; escalate capacity or window planning rather than starting a rewrite. |

PostgreSQL 18's [routine vacuuming](https://www.postgresql.org/docs/18/routine-vacuuming.html) and
[`VACUUM` reference](https://www.postgresql.org/docs/18/sql-vacuum.html) distinguish reusable space from physical
compaction. A full vacuum rewrites the table, holds an exclusive lock and needs temporary disk headroom.
[pg_repack's documentation](https://reorg.github.io/pg_repack/) describes online compaction with brief exclusive
lock phases and additional restrictions and substantial temporary space. Compatibility, support, structural
prerequisites, resource headroom and the permitted lock duration are not verified for this deployment. No candidate
is approved solely by this document. The target is one table and its associated storage, not a wider database purge.

## Old sound in historical recovery copies

A logical purge on the live database does not alter a previous physical backup or its required archived logs.
A physical rewrite may reduce the live files but does not by itself retire historical copies, prove erasure of
storage blocks, or make recovery to a pre-cleanup point safe for privacy.

The backup owner must first establish the actual inventory and recovery requirements, including the weekly sets,
full/differential/incremental dependencies, required WAL, replicas, immutable/offsite copies and any other databases
sharing the recovery set. Old copies remain sensitive and access-controlled. A new recovery point must be taken after
verified cleanup and, if needed for physical-data minimization, verified compaction. Its restore verification must
establish the expected privacy and job-state invariants without exposing any person's sound and meet the approved
recovery objective. The backup owner and data-retention owner must approve which superseded recovery sets may be
retired without destroying required recovery points. Use the backup system's dependency-aware retention policy;
never manually remove individual files or WAL, shorten the approved recovery window, or assume one service's table
can be removed from a shared physical backup. For backup/WAL dependencies see the official
[PostgreSQL PITR documentation](https://www.postgresql.org/docs/18/continuous-archiving.html) and
[pgBackRest retention documentation](https://pgbackrest.org/user-guide.html#retention).

If an earlier recovery point remains required, record its continued protected retention and the reason, rather than
claiming the cleanup is complete. Any authorized recovery from a pre-cleanup point must pass the current privacy
and logical-cleanup acceptance gate before reopening the service. The scope of any old weekly-copy retirement,
and any permitted exceptions or unavoidable immutable-copy expiry, remain to be decided by those owners.

## Acceptance and handoff

The logical invariant is already exercised in [args-end-backfill.test.js](../test/args-end-backfill.test.js):
lines 47–65 distinguish read-only count from mutation, preserve short args/row timestamp and a still-running
job, and retain correct repeat-request behavior; line 61 requires a second pass to have nothing left. This is
synthetic logical evidence, not a measurement of PostgreSQL's real storage rewrite, lock duration, or backup recovery.
The existing test was run for this decision with `RUN_TEST_STORE=pglite node test/args-end-backfill.test.js` in a
cleared environment, using invented strings and loopback test stubs with background jobs off: all four checks passed.
This document makes no runtime change; a new assertion that just checks the runbook's words would not prove reclamation.

Record a dated, owner-approved receipt before concluding each stage:

1. Logical cleanup complete, current eligible-old-row count known, and privacy obligations preserved.
2. Current disk headroom and reclaim target, chosen candidate and rehearsed interruption/stop budget. If a rewrite
   is approved and performed separately, record actual reclaimed filesystem bytes and unchanged job-state/repeat
   invariants; if deferred, record why and when the operator should reconsider.
3. A validated post-cleanup recovery point and separately approved retirement/expiry outcome for each affected
   recovery chain. Record whether any older copy remains (and under what required retention), not a blanket claim
   that all backups are clean.

All three production receipts are **unverified** here. No production database, backup, live service, recovery process
or retention setting was accessed or changed in preparing this decision.
