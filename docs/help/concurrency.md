# File adapter concurrency

The reference file adapters can be shared by several processes on one
filesystem. Each adapter's check-then-write step runs under a lock file, so at
most one racer wins:

| Adapter | Guarantee across processes | Lock file |
|---------|----------------------------|-----------|
| `JsonlEventStore.append` | An `event_id` is appended at most once. | `<events>/<workspace>.jsonl.lock` |
| `FileSystemVfs.writeAtomic` / `remove` | `ifAbsent`, `ifPresent`, and `version` preconditions are compare-and-swap. | `<vault>/.ssss-locks/<sha256(path)>.lock` |
| `FileLeaseStore.acquire` / `renew` / `release` | At most one active lease per `(workspace_id, target)` (spec §7). | `<leases>/<sha256>.lease.json.lock` |
| `FileIdempotencyStore.put` | A second `put` for a key fails instead of replacing the first. | `<idempotency>/<sha256>.json.lock` |

`.ssss-locks/` is reserved: VFS paths under it are rejected and `list()` skips it.

## Same idempotency key from two processes

The kernel records a request's result only after it commits, so two processes
can both miss the stored result for one key. The commit step then decides:

- `operation`, `patch`, `delete`: the VFS compare-and-swap lets one commit; the
  other fails its precondition.
- `event`: the event's `event_id` is derived from `(workspace_id,
  idempotency_key)` (`idempotentEventId`, a UUIDv5), so the event store rejects
  the second append.

The loser then re-reads the idempotency store: if the winner has already
recorded its result, the loser returns it as a replay (or an idempotency
conflict when its request differs); otherwise it fails and a retry replays. If a
process dies after appending an event but before recording the result, retries
of that key fail rather than append a second event.

## Crashed holders

A lock records its holder's PID, host, owner token, and process start time where
available. The holder refreshes the lock's heartbeat while it works. A waiter
can recover a lock left by a dead local process or a reused PID. A known live
local process retains the lock through long synchronous work. When local
liveness is unavailable, the waiter uses the heartbeat and `staleMs` (default
30 s). After `timeoutMs` (default 40 s), the waiter reports
`SSSS_LOCK_TIMEOUT` with the observed holder's PID and age. Both are adjustable
per adapter.

```js
new JsonlEventStore(root, { lock: { timeoutMs: 10_000, staleMs: 15_000 } });
new FileSystemVfs(root, { lock: { timeoutMs: 10_000 } });
```

Symlinked lock files are refused.

## Index closed event logs

Run `ssss events index /path/to/vault` once to backfill indexes for the vault's
closed JSONL segments. Use `--workspace <id>` to limit the run, or
`--event-log-dir <dir>` when the host sets a custom events directory.

Maintenance can run alongside writers. It verifies the archive digest and
writes derived `.jsonl.index.json` files through atomic replacement. It uses the
workspace recorded in each segment to distinguish archives from numbered live
workspaces. The live
log and the archived event bytes are untouched. Writers index each new segment
when they close it and rebuild a missing or invalid sidecar when they encounter
it. Warm writers compare cached archive and sidecar metadata on append. With
unchanged archives and sidecars, catch-up reads only the live suffix. A fresh
writer loads the archive sidecars and the live log.

Add `--check` for a read-only JSON report with the archive count, total archive
bytes, and freshness. The command exits with status 1 if any listed archive
needs an index.

## Limits

- Locks are advisory: only writers using these adapters take them. Writers from
  `@gregiteen/ssss-cli` 0.9.1 and earlier do not.
- Network filesystems must support exclusive create (`O_EXCL`).
- Local liveness protection requires a common host and PID namespace. Remote
  heartbeat expiry compares the lock's mtime with the local clock, so hosts'
  clocks must agree to well within `staleMs`.

See also: `ssss help leases`, `ssss help conformance`.
