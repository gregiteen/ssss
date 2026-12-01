---
title: Event log indexes
description: The ssss events index command builds or verifies the derived sidecar indexes of closed JSONL event-log segments while writers are active.
type: guide
tags: [ssss, events, indexes, maintenance, jsonl, operations]
---

# Event log indexes

The reference event store keeps one live JSONL log per workspace and renames it
to an archive segment when it passes the size cap. Each closed segment can carry a
derived sidecar index (`<workspace>.<seq>.jsonl.index.json`) that lets a fresh
writer check duplicate `event_id`s and idempotency keys without rereading the whole
archive. The sidecar is derived data. Deleting it only costs a rescan.
The store's behavior is described in
[Host adapter contracts](../integrations/host-adapters.md#jsonleventstore).

Since 0.14.7 the writer publishes a sidecar when it closes a segment. Archives
created by an earlier release have no sidecar. An operator can backfill them once,
before a cold writer needs those archives, with `ssss events index`. The command
can run while writers are active. The 0.14.7 CHANGELOG entry recommends the
backfill (`CHANGELOG.md:10`), but it is not required for correctness. A writer that
finds a missing or invalid sidecar rebuilds it and publishes the repair itself
(`#syncArchives` with write enabled, `src/events.mjs:339`).

## Command

```bash
ssss events index <vault> [--check] [--workspace <id>] [--event-log-dir <dir>]
```

Source: `scripts/cmd-events.mjs:1`, registered in `scripts/ssss.mjs:46` and
`scripts/ssss.mjs:79`.

| Option | Effect |
|---|---|
| `<vault>` | Required. The directory must already exist. The default event directory is `<vault>/.events`. |
| `--check` | Read-only. Reports whether every listed archive has a current sidecar. Writes nothing. |
| `--workspace <id>` | Limits the run to archives of one workspace. The id must match the store's workspace rule (`[A-Za-z0-9][A-Za-z0-9._-]{0,127}`). |
| `--event-log-dir <dir>` | Uses a custom event directory instead of `<vault>/.events`. |

Any other flag, a flag without a value, or a positional argument other than
`index` and `<vault>` is refused with `Invalid option` or `Expected events index
<vault>.` The command reports errors through `die` (`scripts/lib/cli.mjs`).

Without `--workspace`, the command takes every file named
`<workspace>.<digits>.jsonl` in the event directory. Live logs are not listed.

## Output

The command prints one JSON line on stdout (`scripts/cmd-events.mjs:28`,
`src/events.mjs:464`):

| Field | Meaning |
|---|---|
| `archives` | Number of archive segments found. |
| `bytes` | Total size in bytes of those segments. |
| `current` | `false` only in `--check` mode when at least one segment lacks a current sidecar. |
| `rebuilt` | Number of sidecars written by this run. Always `0` with `--check`. |

When `current` is `false` the process sets exit status `1`
(`scripts/cmd-events.mjs:33`). Otherwise the exit status is `0`.

## What a run does

`maintainArchiveIndexes` (`src/events.mjs:464`) works on each segment in turn:

1. Reads the existing sidecar, and checks its checksum and the segment's
   fingerprint (device, inode, size, mtime and ctime).
2. Hashes the whole segment with SHA-256 and compares the digest with the
   sidecar's digest (`hashArchive`, `src/events.mjs:220`). A segment is current only
   when both checks pass.
3. In `--check` mode, a segment that is not current sets `current: false`.
   Otherwise the command rebuilds its index from the segment (`loadIndex`) and
   publishes the sidecar by temp file, `fsync`, rename and directory `fsync`
   (`publishArchiveIndex`, `src/events.mjs:200`).

The command takes no append lock. It does not modify archive bytes or the live
log, and it replaces each sidecar atomically, so it can run while writers are
active.

A rebuild parses every line of the segment. A malformed line stops the run with
the parse error, and the sidecar for that segment is not written.

## Routine checks

```bash
ssss events index ./vault --check     # exit 0 when every archive is indexed
ssss events index ./vault             # build missing or stale sidecars
```

`npm test` in the SSSS source checkout runs `scripts/check-event-indexes.mjs`
(`package.json:67`). That script covers archive I/O and cross-process event
commits.

See also: [Conformance and testing](conformance-and-testing.md) and the
[operations index](index.md).
