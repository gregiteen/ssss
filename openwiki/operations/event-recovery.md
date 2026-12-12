---
title: Event chain recovery
description: Explicit recovery of incompatible unsigned legacy suffixes.
type: guide
tags: [ssss, events, recovery]
---

# Recovering an incompatible legacy event suffix

Version 2 event-chain verification rejects a version 1 record after the chain has started. An older writer can cause this during a rolling upgrade. Do not weaken the verifier, discard audit evidence, or present a legacy record as cryptographically authenticated.

For an unsigned chain only, the owner can run the explicit maintenance operation after stopping or upgrading any legacy writers:

```sh
ssss events recover-legacy-tail ./vault --workspace example
```

This plans recovery using an isolated copy, verifies the existing prefix, checks that the active file contains only complete version 1 records after the first break, and returns a source fingerprint. The operation refuses signed chains, other corruption, ambiguous workspace ownership, mixed suffixes, duplicate IDs and an already-clean chain.

Review the report. If the original writer problem is resolved and the recovery is authorized:

```sh
ssss events recover-legacy-tail ./vault --workspace example \
  --apply --expected-fingerprint <source-fingerprint> \
  --backup-dir /private/owner-controlled/new-recovery-directory
ssss events verify ./vault --workspace example
```

The backup directory must not already exist or lie inside the event-log directory. Recovery saves byte-identical originals, file metadata and SHA-256 hashes. It preserves all prefix bytes, preserves the original identities and payloads, and appends recovered records using the existing event-store implementation. A normal append lock and snapshot comparison protect the atomic replacement. An independent verification follows the replacement.

Recovered records include `migration_provenance` with the original record hash, source snapshot fingerprint, file and line, recovery time, and `historical_authentication: "unverified"`. They are not signed or authenticated at their original timestamps. A hash-valid unsigned chain is not proof of the historical actor's identity. Keep the original backup and recovery receipt private; never publish production audit content.

If the command reports a changed source, signed history, any other corruption, or failed post-commit verification, stop and investigate with the preserved evidence. The regular verifier is unchanged.
