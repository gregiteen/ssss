# Experimental verification receipts — v1 and v2

This additive, experimental contract represents an attestation about an exact
subject and assertion. It is not a proof language or a proof checker, does not
establish truth or intent fidelity, and grants no mutation or execution right.

## Wire format

The structural contract is `schemas/verification-receipt.schema.json`.
Objects contain exactly the declared fields. All identifiers are ASCII, 1–128
characters, matching the declared identifier grammar. SHA-256 digests use
`sha256:` plus 64 lowercase hex digits. Dependency and assumption arrays are
unique, strictly ascending in ASCII order, and contain at most 4,096 digests
each. Timestamps are real Gregorian UTC times with exactly three millisecond
digits, years 0001–9999; the validity interval is [issued_at, expires_at).

Receipt signing bytes are UTF-8 JSON without whitespace, in the following
fixed array order (the signature itself is omitted):

```text
["ssss-verification-receipt-v1", schema_version, workspace_id,
 subject_hash, assertion_hash, evidence_hash, evidence_kind,
 dependency_hashes, assumption_hashes, policy_hash, verifier_id,
 verifier_version, verifier_config_hash, key_id, result, issued_at, expires_at]
```

The above is an illustrative field-order notation, not a literal signed value.
The policy hash is the SHA-256 digest of the analogous compact UTF-8 JSON array:

```text
["ssss-verification-policy-v1", workspace_id, verifier_id, verifier_version,
 verifier_config_hash, key_id, public_key_hash, evidence_kind]
```

The trusted policy includes a digest of the canonical Ed25519 public key in
DER SubjectPublicKeyInfo form. The signature is Ed25519 over the receipt signing
bytes, encoded as 86 unpadded canonical base64url characters. The receipt
identifier is SHA-256 over the signing bytes followed by the 64 raw signature
bytes. The verifier rejects unknown versions, malformed values, mismatched
scope or digests, expired/not-yet-valid receipts, untrusted/revoked keys,
revoked receipts, and unresolved assumptions.

Version 2 uses the identical ordered fields with schema_version 2 and the
signing domain `ssss-verification-receipt-v2`. It requires ML-DSA-87 (FIPS 204)
and exactly 4627 raw signature bytes (6170 unpadded base64url characters).
The policy encoding is unchanged; its independently pinned canonical DER SPKI
hash binds the actual key algorithm. Version 1 accepts only Ed25519; version 2
accepts only ML-DSA-87. `requirePostQuantum: true` rejects v1. The file host
accepts this option to require ML-DSA event signing and refuse classical receipt
keys. Existing v1 receipts are not retroactively post-quantum authenticated.

An authentic `verified` outcome means the configured verifier attested to
that result for the bound evidence kind under the trusted policy. An authentic
`disproved`, `unknown`, `timeout`, or `unsupported` outcome is not a positive
attestation. Evidence kinds (formal, empirical, semantic, provenance) are
distinct and cannot be substituted for one another.

## Host integration

`createKernel` accepts optional trusted host callbacks
`authorizeVerification` and `resolveVerificationContext`. The experimental
`verifyReceipt(receipt, { workspaceId, subjectPath, obligationId }, { principal })`
method requires a verified, workspace-scoped principal. Both callbacks must
be configured, authorization must explicitly succeed, and the resolver must
independently derive expected policy, subject/assertion/evidence digests,
dependency and assumption lists, resolved assumptions, public key and
revocation state for that obligation. The kernel supplies its clock.
Do not use receipt fields as the expected context. Neither callback receives
the receipt. Hosts must enforce resource ACLs and supply an authoritative,
consistent snapshot. This method has no automatic HTTP exposure, write path,
verifier execution, or privileged action.

The prototype does not yet provide an authoritative snapshot resolver,
transitive dependency graph, policy management or proof execution. A host
must not use a fixture resolver in production or treat a result as authorization.

## Reproducibility

Run `npm test` for the JavaScript regression and existing conformance suite.
Run `npm run test:verification-corpus` on a host with Python 3 and an OpenSSL
CLI supporting Ed25519 to check the independent Python implementation against
100 positive and 100 adversarial synthetic vectors. The fixture key derives
from a public test-only seed; never use it in a real trust store. The corpus
hash is pinned to detect drift. Run `npm run test:verification-corpus-pq` for 100 positive and 100 adversarial v2 vectors against the independent Python/OpenSSL verifier. This suite uses fresh test-only ML-DSA-87 keys and randomized signatures, so its corpus hash identifies the run rather than a fixed golden file. These are generated fixtures, not a blind
holdout, proof benchmark or a conformance claim for all hosts.

## Native verification records (experimental, opt-in)

The `vi` registry in `registry/experimental/verification.json` is not loaded
by the default core. Hosts opt in through `createVerificationValidator()`
from `@gregiteen/ssss-cli/verification-records`. It uses native SSSS
document validation, operation envelopes, CAS and event history. These
records are tenant-private; they are not emitted in template or sale exports.
A record never conveys truth or authority merely by existing.

Records have the usual universal metadata (type, title, description,
timestamp), plus record_id, workspace_id and record_version: 1. Canonical
locations are `verification/<kind>/<record_id>.md`, and the resolver checks
the identity and workspace against the requested scope. Additional fields:

| Kind | Fields |
| --- | --- |
| vi:assertion | subject_ref, subject_hash, statement |
| vi:assumption | statement |
| vi:evidence | artifact_ref, artifact_hash, evidence_kind |
| vi:dependency | artifact_ref, artifact_hash, dependencies |
| vi:obligation | assertion_ref, assertion_hash, evidence_ref, evidence_hash, policy_hash, assumptions, dependencies |

References and hashes bind exact raw bytes (SHA-256). The assumptions and
dependencies arrays consist of objects with exactly `ref` and `hash`,
unique by path and sorted in ASCII path order. Assumptions refer to
vi:assumption records and dependencies refer to vi:dependency records.
The obligation's assertion and evidence references are enforced by
the existing registry reference validator when written; all reference
types, identities, pins, and workspace scopes are checked again at use.
A record revision is identified by its byte hash, not by a mutable
"verified" flag. These are versioned records, not an immutable store;
the kernel records changes in its existing event log.

### Authorized snapshot resolution

`createVerificationContextResolver({ withSnapshot })` builds the
kernel's `resolveVerificationContext` callback. The trusted host implements
`withSnapshot(scope, callback)` using a consistent read-only snapshot and
passes an object with:

- `readAuthorized(path)`: return authorized raw Buffer bytes, or null for
  unavailable or unauthorized references; enforce resource-level ACLs.
- `resolveTrust({ policyHash, assumptionHashes })`: return the current,
  independently trusted policy, public key, revocation information and
  resolved assumption digests. Do not derive trust from record claims.

The resolver derives subject_hash from the subject bytes, assertion_hash
and evidence_hash from the native record bytes, assumption_hashes from
the assumption record revisions, and dependency_hashes from the obligation
revision plus the complete declared transitive dependency-record closure.
Evidence and dependency records pin their artifact bytes. Every incoming
edge is checked even if a graph node has already been visited. Missing,
changed, foreign, unauthorized or cyclic references cause the read-time
check to fail closed; policy and assumption resolution are independent
of the stored records. No mutation, network access or checker execution
takes place. Limits: 4,096 distinct reference paths, 64 dependency levels,
16 MiB per reference and 64 MiB aggregate bytes. These are experimental
resource safety bounds, not evidence of completeness of a declared graph.

The host must supply actual snapshot consistency, workspace isolation,
resource authorization, and a trusted policy/revocation store. A sequence
of live VFS reads is not an atomic snapshot. The included tests use an
isolated in-memory fixture snapshot; no production snapshot provider or
proof adapter is yet wired. The resolver checks only declared dependencies
and cannot discover undeclared dependencies inside arbitrary artifacts.

## Dedicated local verification host (experimental)

`createFileVerificationHost` from
`@gregiteen/ssss-cli/verification-host` is an opt-in reference integration
for a dedicated local workspace. It reuses FileSystemVfs, JsonlEventStore,
the existing SSSS kernel, recovery journal, and exclusive file lock.
It does not add a parallel database or start services. Its root contains
a workspace identity binding, a separate vault and event store, a private
trust file and a coordination lock. Do not place it over an existing live
workspace with independent writers.

Configure trusted `authorizeMutation`, `authorizeVerification`,
`authorizeRead`, `authorizeTrustAdmin`, and `authorizeHistory` callbacks.
All callers must be authenticated by the integrating host before creating
a VerifiedPrincipal. Mutation policy must cover the target and any registry
references involved in that mutation; the verification resolver separately
checks read authorization for every reference it traverses. Do not expose
these callbacks or host configuration to model-supplied input.

The public methods serialize participating mutations, trust changes, recovery,
receipt checks and history observations through the same workspace lock.
Verification does not change vault records or append an event. It checks
current dependency bytes and trust under the lock, and fails closed when
recovery is pending. Results are point-in-time observations, not a lease,
authorization token or permission to perform a subsequent action.

### Trust administration

`replaceTrustState(state, { principal })` requires a separately authorized
elevated or hardware-authenticated principal scoped to this workspace.
State is a versioned JSON object with exactly:

- schema_version: 1; workspace_id; revision (starts at 1 and increments by 1)
- policies: array of objects containing policy and public_key_der
  (lowercase hexadecimal canonical Ed25519 or ML-DSA-87 DER SPKI public key bytes)
- revoked_key_hashes, revoked_receipt_hashes, resolved_assumption_hashes:
  strictly sorted unique SHA-256 digests

Every policy must bind this workspace and the exact public key fingerprint.
Trust is stored outside the model-writable vault, with a durable atomic
replacement. Ordinary trust updates cannot remove previous revocations;
assumptions may cease to be resolved and policies may be withdrawn.
There is no automatic trust enrollment. This is host-managed configuration,
not an append-only trust audit or anti-rollback protection against external
file deletion, backup restoration or a compromised host.

### Receipt history

`recordReceipt(receipt, scope, { principal })` requires separate history
authorization, current receipt validation and the native write:event
capability. It records valid attestations (including authentic nonpositive
outcomes) in the canonical event store. An invalid receipt is not recorded.
The reserved history namespace and idempotency-key prefix cannot be used
through the generic mutation method. Retrying the same observation from
the same principal reuses its event even after reopening the host.
History is historical evidence only, and does not contain a current
acceptance flag. `readHistory(scope, { principal, limit })` independently
authorizes historical access, verifies the event chain, and returns up to
the latest 100 observations by default (maximum 1,000). With configured
event signing and an independently trusted event-key resolver, signatures
are checked too; without a resolver the chain check is integrity only.
Every receipt must be rechecked before reuse.

### Deployment limitations

The coordination lock protects cooperating processes on one local
filesystem. All participating vault mutations and trust updates must use
this adapter; direct writes, other SSSS engines, multi-node writers or
external ACL changes outside the coordination boundary are not covered.
Root storage and lock files must remain under trusted host control.
The adapter is not wired into Total Recall's live server, a mesh consensus
system, or any proof execution service. Event history is not an external
transparency log and does not establish that the underlying claim is true.
Production integration must reconcile existing writer ownership, recovery,
host authentication, access policy and trust administration before enabling.

## Detached proof-carrying UCW transport (experimental v1)

The opt-in `@gregiteen/ssss-cli/proof-carrying-bundle` module preserves the
legacy UCW schema. It transports a detached manifest and receipt alongside
the original UCW bytes and detached evidence bytes. It binds exact raw
UCW bytes (including its manifest), evidence bytes, the locally installed
registry lock, target workspace and exact provisioned import plan.
The plan digest is SHA-256 of compact sorted-key JSON encoding of
`["ssss-ucw-import-plan-v1", workspaceId, registryHash, parameters, pathPrefix,
expectedHashes, plan]`. The registry and plan digests form the receipt's
sorted dependency hash list. Parameters and expected destination hashes
are supplied independently by the receiving host. Do not put secret
parameters or private proof artifacts into a public transport.

`prepareProofBundle` validates the existing bundle schema and portability
rules and computes receipt bindings without writes. `verifyProofBundle`
requires independently trusted policy, assertion, assumption, revocation
and time state. An absent detached receipt is explicitly unverified;
a valid signature attests to the claimed result, not proof truth.
`importProofBundle` is a separate opt-in wrapper that requires a trusted
host gate holding current authorization, destination state, registry and
policy stable across verification and import. It passes only the checked
plan to the existing import engine. Explicit destination hash (or null
for an absent file) is required per target. A failed verification causes
no import calls. The host must enforce actual destination preconditions
and authenticated principal/engine configuration, and protect against
other writers. The existing import is sequential, not an atomic multi-file
transaction. Attestation alone does not authorize external provisioning
steps, resource creation, workflow execution or subsequent actions.

V1 rejects external bundle dependencies, ambiguous portable paths and
untyped public index/log files until their privacy and closure semantics
are specified. Legacy bundles and CLI behavior are unchanged. Evidence
is opaque and not executed or independently checked by this module;
detached evidence privacy remains the exporting host's responsibility.
The transport limits bundle/evidence bytes to 64/16 MiB respectively,
file count to 4,096 and JSON nesting to 64. This is not a production
proof checker, mesh deployment or a claim of scientific acceptance.

### Closed dependency graph transport (v2)

The portable sidecar schema is
`schemas/proof-bundle-sidecar.schema.json`. It supports v1 and v2 and
includes the v1 receipt structural schema; structural validation is not
verification. V2 adds `prepareProofBundleGraph`, taking a host-supplied
`dependencyBundles` mapping from exact bundle name to raw bytes, and an
optional host policy `requiredTransportVersion: 2` to prevent downgrade.
Every required dependency must specify an exact version matching the
supplied bundle. The root and all reachable dependencies are validated
and planned through the native single-bundle pipeline, in deterministic
dependency-first order, deduplicating shared nodes. Original bytes,
versions, edges and locally computed per-bundle registry locks are
committed in the graph digest. The v2 plan digest additionally binds
workspace, all parameters, path prefix, expected destination hashes and
exact combined operation envelopes. Receipt dependencies contain sorted
unique graph, plan, bundle and registry digests.

The graph is closed: missing or extra supplied bundles, cycles, ambiguous
names, version mismatches, optional/recommended edges, conflicting target
paths and backup dependencies of a public root are rejected. V2 limits
the graph to 128 supplied dependency bundles plus the root, 32 dependency
levels, 64 MiB aggregate bundle bytes and 4,096 total planned files.
These are experimental limits, not proof that arbitrary executable
dependencies have been discovered. The trusted host remains responsible
for a stable registry, target ACLs, destination preconditions and lock
across import, and confidentiality of detached evidence. No change to
legacy UCWs or automatic activation of verified imports is made.

### Optional local formal-toolchain storage

The opt-in formal checker smoke command uses a machine-local
`ssss/local-storage.json` under the XDG configuration directory
(default: the user's `.config` directory). Override the configuration
file with `SSSS_LOCAL_STORAGE_CONFIG`. When a Lean toolchain relocation
is declared, the runner checks that the absolute local symlink resolves
to the configured external directory, the directory is beneath the
configured storage root, and that the external device is mounted.
On macOS, a supplied volume UUID must match the mounted volume.
Missing or mismatched storage fails before executing the checkers.
The optional `formal_smoke_timeout_ms` setting is bounded to 1,000–
180,000 milliseconds; `SSSS_FORMAL_SMOKE_TIMEOUT_MS` overrides it.
This setting controls fixed smoke fixtures, not arbitrary proof execution.
No node-specific paths, volume identifiers or configuration are packaged.

Verified import additionally requires the trusted gate to expose
`readAuthorizedTarget({workspaceId,path})`, returning exactly
`{authorized:true,bytes:Buffer|null}`. Explicit null represents authorized
confirmation that the target does not exist, not permission denial or an
unavailable read. Every target is checked against the signed destination
precondition before any engine invocation; stale identical-content replays
are rejected. The combined target-read byte budget is 64 MiB. The host must
bind these reads to the same authorized destination as the engine and
exclude competing writers and trust changes until import finishes. This is
not a cross-file transaction or proof of atomicity against external writers.

### Local host bundle import

The dedicated verification host optionally accepts a trusted
`resolveBundleImport({workspaceId,intentId,principal})` callback. It returns
`{options,policyHash,assertionHash,assumptionHashes}` from independently
configured import intent, or denies the request. The caller invokes
`host.importBundle(input,{intentId,principal})`. Only the detached bundle,
evidence and sidecar are supplied by the caller; verifier selection, target
preconditions, registry and dependency pool remain host-controlled.
The host resolves the pinned policy and revocation state under its existing
workspace lock, checks the complete plan against mutation and read ACLs,
then invokes its native kernel while holding the lock. The host's event
store and recovery journal are reused. An accepted receipt is not proof
replay, and a successful import is not a distributed transaction.
Every participating writer and trust administrator must use this gate.
The optional generic import host callback `authorizePlan(plan)` receives
a copy of the checked plan and must explicitly return true when provided.
