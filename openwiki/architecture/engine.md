---
type: architecture
title: SSSS Engine Architecture
description: The src/engine.mjs compatibility façade over the shared kernel
tags: [architecture, engine]
---

## Overview

`src/engine.mjs` is a compatibility façade for the pre-0.9 `createEngine().processOperation()` API. It holds no mutation logic of its own: every operation is delegated to the shared kernel (`src/kernel.mjs`). New hosts should import `@gregiteen/ssss-cli/kernel` directly.

## What the façade adds

- **Kernel binding.** `createEngine(options)` loads the registries (`options.registrySet`, or `loadRegistries(options.registryDir)`, optionally scoped by `registryNames`), builds a validator, and lazily creates one kernel per vault root, event-log directory and mode (`write` or `preview`). Each kernel is backed by `FileSystemVfs` and `JsonlEventStore`.
- **Dry runs.** A `dry_run` envelope binds a preview kernel whose storage is opened with `createRoot: false`. A preview creates no vault or event directories (behavior since 0.14.5).
- **Legacy principals.** Unless `options.verifyPrincipal` is supplied, `envelope.actor.role` is mapped to a principal. `system` and `admin` get `*:*`. Other roles read `roles/<role>/ROLE.md` and translate `permissions` through `legacyRoleCapabilities`, which expands `write:<type>`, `*:<type>`, `write:*` and `*:*` into the kernel's `<qualified_type>:<action>` capabilities. A missing role file or an unparseable one grants nothing (fail-closed).
- **Legacy leases.** When `options.leaseStore` is a string path, `LegacyLeaseAdapter` reads `<workspace>/<sha256(target)>.lease.json` files. It reports whether a lease is required for a path and verifies `lease_id`. Expired leases are accepted.
- **Response shape.** The `ssss:` prefix is stripped from `validation.type` so pre-0.9 callers still see unqualified types.

## Exports

| Export | Purpose |
|---|---|
| `createEngine(options)` | Returns `{ processOperation, recover, resolveContainedPath, _types, _registry }` |
| `resolveContainedPath(vaultRoot, vfsPath)` | Rejects empty, absolute, backslash, NUL, `.` or `..` path segments, and any target outside the vault root |
| `legacyRoleCapabilities(permissions, registrySet)` | Converts pre-0.9 role permissions to capabilities |

`engine.recover(vaultRoot)` resolves commit intents that a crashed writer left behind.

## Relationships

- The ordering and semantics of an operation live in the kernel. See [Operation contract](../concepts/operation-contract.md).
- Registry loading and primitive resolution come from `src/registry.mjs`. See [Registry and portability](../concepts/registry-and-portability.md).
- Host integration surfaces are described in [Host adapters](../integrations/host-adapters.md).
- System-level view: [Architecture](../architecture.md).
