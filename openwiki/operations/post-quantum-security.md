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

## Experimental action authorization (0.17.0)

ML-DSA-87 grants bind exact host-normalized action digests, scope, nonce and validity interval. High-impact actions require separately pinned approval of the exact signed grant. A process-local reference broker checks state and consumes a nonce atomically in memory; it refuses external effects and halted, expired or revoked grants. This is not durable replay protection or production mediation. The portable schema and 200 synthetic wire cases validate the contract using JavaScript and independent Python protocol implementations with shared OpenSSL cryptography. See `src/action-authorization.mjs`, `schemas/action-authorization.schema.json`, and `scripts/check-action-authorization-corpus.mjs`.

## Experimental durable witnessed operation (0.18.0)

The native journal and sparse nonce index support durable derived proof state. A separately administered replica-only event archive and CAS head verify the exact next signed event before acknowledging an advance. A nonce-bound signed witness receipt and explicitly trusted CA protect the network path. The native witnessed commit adapter fails closed on missing acknowledgment or an unanchored suffix. Hosts must still provision independent administrative custody, literal authenticated workspace grants, exact effect authorization and a controlled recovery process. The verification-vault snapshot is opt-in, read-only, bounded and ACL-scoped. No production effect or independently administered deployment is implied.

Sources: `src/checkpoint-witness.mjs`, `src/checkpoint-witness-http.mjs`, `src/action-authorization.mjs`, `src/verification-host.mjs`, `scripts/check-checkpoint-witness.mjs`.
