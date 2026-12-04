---
title: Conformance and testing
description: Check the SSSS fixtures, reference implementation, host endpoint, and adapter contracts.
type: guide
tags: [ssss, conformance, testing, adapters]
---

# Conformance and testing

The Operation Contract fixtures live in `conformance/fixtures.json`. The
conformance command always checks fixture structure, registry portability and
field usage, specification examples, and shipped skill conformance. See
`conformance/fixtures.json:1` and `scripts/conformance.mjs:1598`.

| Command | Additional coverage |
|---|---|
| `ssss conformance` | Runs the common checks above. This is also what `npm run conformance` runs in the source checkout. |
| `ssss conformance --engine` | Replays the fixtures through the reference engine and checks runtime planning, operation regressions, asset pointers, extension registries, multilingual semantics, kernel/adapter/UI behavior, bundle round-trips, CLI smoke, and wire/bridge behavior. |
| `ssss conformance --endpoint <url> [--token <pat>]` | Posts fixture requests to the supplied URL and compares the responses with the fixture expectations. `--token` supplies a bearer token. |
| `ssss adapter conformance [--out <file>]` | Reports the memory and filesystem VFS, lease, idempotency, and intent-journal contracts, plus the in-memory projection contract, as JSON. |

See `package.json:65`, `scripts/conformance.mjs:1547`,
`scripts/conformance.mjs:1639`, and `scripts/cmd-adapter.mjs:12`.

In the source checkout, `npm test` runs `ssss conformance --engine` through
the source runner, followed by checks for working-directory independence,
event streaming, event indexes (`scripts/check-event-indexes.mjs`), front matter,
commit durability, and public repository contents. See `package.json:67`.
Event index maintenance is described in [Event log indexes](event-log-indexes.md).

The kernel and adapter checks in `scripts/conformance-09.mjs` include file-lock
and event-store index checks. The `checkFileLocks` function
expects a live holder that is older than the stale threshold to make a writer
time out, while a holder whose process has exited, or a lock older than
`staleMs`, is broken. The `checkJsonlEventStoreIndex` function expects a warm
reader to index only the bytes appended by another writer (the live tail),
not the whole log.

## Reference bundle round-trip

The engine suite validates, provisions, and imports
`conformance/reference-bundle.ucw.json` into a temporary vault. It checks the
sale profile's tenant-private filtering and binds the domain requirement
during provisioning. It then re-imports the same plan and checks that the
second run commits zero files. See `scripts/conformance.mjs:209` and
`conformance/reference-bundle.ucw.json:1`.

See [Host adapter contracts](../integrations/host-adapters.md) and
[Bundle format and provisioning](../concepts/bundle-and-provisioning.md).
