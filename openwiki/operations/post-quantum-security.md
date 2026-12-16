---
title: Post-quantum event security
description: Strict event verification, external key custody, and recovery boundaries.
type: guide
tags: [ssss, security, events, recovery]
---

# Post-quantum event security

SSSS 0.16.0 provides ML-DSA-87 event signatures and verification receipt v2. Strict whole-history verification rejects version 1 prefixes, unsigned version 2 events and classical signatures; explicit migration inspection is separate. Hosts must supply independently trusted public keys. An empty chain authenticates zero records.

The external signer contract accepts a pinned public key and asynchronous signing callback; SSSS verifies returned signatures before append. The host must authorize exact event bytes, isolate key custody and bound signing latency. A separate trusted witness is needed to detect rollback. A signed issuance audit is not proof that a target operation completed.

Replica HTTPS requires TLS 1.3, X25519MLKEM768 and ML-DSA-87 handshake signatures. Provision a separately trusted certificate chain. Recovery uses AES-256-GCM snapshots and ML-KEM-1024 key envelopes; plaintext recovery is explicit legacy compatibility only. The live vault is not encrypted by this feature. No guarantee of OS sandboxing, semantic safety, fleet migration or independent witness deployment is made.

Sources: `docs/ssss-spec.md`, `src/event-chain.mjs`, `src/events.mjs`, `src/replica-http.mjs`, `src/recovery-store.mjs`, `src/verification-receipt.mjs`, `scripts/check-event-chain.mjs`.
