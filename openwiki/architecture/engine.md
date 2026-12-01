---
title: SSSS Engine Architecture
description: The compatibility engine binds the legacy operation API to the shared mutation kernel.
type: architecture
tags: [architecture, engine, kernel, preview]
---

# SSSS Engine Architecture

The package root and `@gregiteen/ssss-cli/engine` expose the pre-0.9
`createEngine().processOperation()` interface. The façade delegates mutations
to `kernel.execute()`. Hosts can use `@gregiteen/ssss-cli/kernel` directly to
supply their own adapters. See `package.json:5`, `package.json:16`, and
`src/engine.mjs:106`.

## Kernel binding and preview

`createEngine(options)` accepts a precomposed `registrySet` or loads
`registryDir`, optionally scoped by `registryNames`. It uses
`options.validator` when supplied, or builds one from the registry set.
Kernels are cached by resolved vault root, explicit event-log directory
(if supplied), and mode (`write` or `preview`). The default event directory is
`<vault>/.events`. Each kernel uses `FileSystemVfs`, `JsonlEventStore`, and the
kernel's default in-memory idempotency store. See `src/engine.mjs:106` and
`src/kernel.mjs:87`.

For `dry_run: true`, the façade opens a separate kernel with
`createRoot: false` on both filesystem adapters. The preview creates no
vault or event directory, commits no document or event, and leaves pending
commit intents for a write or explicit recovery. The reference file journal
checks for pending intents without acquiring locks. A pending intent causes
`internal_error` with `Pending commit recovery must finish before preview.`
See `src/engine.mjs:113`, `src/kernel.mjs:208`, `src/kernel.mjs:407`,
and `src/intents.mjs:165`.

## Identity and leases

`options.verifyPrincipal(envelope, callOptions)` supplies the principal when
configured. Otherwise an explicit `callOptions.principal` takes precedence
over legacy `envelope.actor.role`. Legacy `system` and `admin` receive
`*:*`. Other valid role names read permissions from `roles/<role>/ROLE.md`.
Missing or unreadable role files yield no grants, and an absent role yields
no principal. See `src/engine.mjs:33`, `src/engine.mjs:57`, and
`src/engine.mjs:128`.

A string passed as `options.leaseStore` selects the legacy adapter. It reads
`<lease-root>/<workspace_id>/<sha256(target)>.lease.json`. An active lease
requires a matching `lease_id`. An expired legacy lease does not require
matching. For modern lease semantics, see [Host adapter contracts](../integrations/host-adapters.md#lease-store-contract).
See `src/engine.mjs:82`.

## Exports

| Export | Purpose |
|---|---|
| `createEngine(options)` | Returns `{ processOperation, recover, resolveContainedPath, _types, _registry }`. |
| `resolveContainedPath(vaultRoot, vfsPath)` | Checks lexical containment and rejects empty paths and segments, absolute paths, backslashes, NUL, and `.` or `..` segments. Filesystem path checks are in the VFS adapter. |
| `legacyRoleCapabilities(permissions, registrySet)` | Converts legacy permissions into qualified capability grants and adds alias forms. |

`engine.recover(vaultRoot, { eventLogDir })` explicitly resolves leftover
commit intents. The response from `processOperation` strips a leading
`ssss:` from `validation.type` for legacy callers. See `src/engine.mjs:15`
and `src/engine.mjs:127`.

See [Operation Contract](../concepts/operation-contract.md) for validation,
replay, and commit ordering, and [System architecture](../architecture.md)
for an overview.
