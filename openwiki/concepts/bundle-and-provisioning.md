---
type: concept
title: "Bundle format & provisioning contract"
openwiki_generated: true
sources:
  - id: openwiki-source-37cd88c89f71e9ab3ec7327b
    resource: repo://conformance/README.md
  - id: openwiki-source-416391d5b4b26a4ed5858d58
    resource: repo://conformance/reference-bundle.ucw.json
  - id: openwiki-source-97926ccd14bb86634caee3c5
    resource: repo://docs/help/export.md
  - id: openwiki-source-84d56d04820591764514b77e
    resource: repo://docs/help/import.md
  - id: openwiki-source-dee8b94f27da73e8c52bbaa5
    resource: repo://docs/help/provisioning.md
  - id: openwiki-source-4c08542e2dd81ff9f4aa53de
    resource: repo://registry/core.json
  - id: openwiki-source-dd952db8d3217594407176bc
    resource: repo://schemas/bundle.schema.json
  - id: openwiki-source-af605f82946d4de6a8f309a6
    resource: repo://src/bundle.mjs
generated: { by: "openwiki/0.7.3", at: "2026-11-05T03:00:17.523Z" }
verified:
  - by: openwiki/0.7.3
    at: 2026-11-07T21:30:52.865Z
description: "The .ucw bundle carries portable vault files and the manifest needed to plan an installation or upgrade."
tags: [bundle, portability, provisioning, imports, upgrades]
---


# Bundle format & provisioning contract

The `.ucw` bundle is the transportable package of a vault — "a festival in a
box." It pairs a manifest that declares *what the vault is and what it needs to
run* with the vault's path-sorted files, content-hashed for integrity. The
provisioning contract is the set of three deterministic, idempotent verbs that
move a bundle between vaults: **export**, **provision**, and **import**, plus
**upgrade** for version steps. Both are spec §16 (bundle format) and §17
(provisioning contract); the runtime authority lives in `src/bundle.mjs`, and
the contract vocabulary is declared in `registry/core.json`.

## The bundle shape

A bundle is plain JSON with two required top-level members — `manifest` and
`files`:

```jsonc
{
  "manifest": {
    "name": "Festival in a Box",
    "description": "...",
    "version": "1.0.0",
    "exported_at": "1970-01-01T00:00:00.000Z",   // frozen → deterministic export
    "ssss_core_version": "0.9",
    "required_extensions": [],
    "export_profile": "sale",                      // backup | template | sale
    "primitive_inventory": { "workflow": 1, "page": 1, "rule": 1, ... },
    "provisioning": [ /* binding steps, see below */ ],
    "parameters":  [ /* template variables, see below */ ],
    "file_count": 14,
    "provenance": {
      "content_hash": "sha256:…",                   // over the canonical file serialization
      "exporter": "@gregiteen/ssss-cli@0.18.0"
    }
  },
  "files": [ { "path": "assistants/concierge.md", "content": "---\n…" }, ... ]
}
```

The manifest-required fields are fixed by the `bundle` contract in
`registry/core.json`: `name`, `description`, `version`, `exported_at`,
`ssss_core_version`, `required_extensions`, `export_profile`,
`primitive_inventory`, `provisioning`, `file_count`, and `provenance`. Optional
manifest fields are `parameters`, `source_workspace_id` (operator-identifying —
carried **only** in a `backup` profile), and `branding`. The reference validator expects `parameters` to be an array,
and the exporter emits one even when it is empty. Each exported file entry
is `{ path, content }`. The exporter counts typed files by their front matter
`type` and can also include untyped `index.md` and `log.md` files. See
`registry/core.json:288`, `src/bundle.mjs:170`, and `src/bundle.mjs:273`.

### Integrity and canonical serialization

`provenance.content_hash` is `sha256` over the **canonical** (path-sorted)
serialization of `files`: files are sorted by JavaScript string comparison of `path`, then
serialized as `{ path, content }` objects inside a JSON array. The same files
yield the same hash. With equal export options and manifest metadata, the
exported JSON is also the same. See `src/bundle.mjs:53`,
`src/bundle.mjs:116`, and `src/bundle.mjs:142`.
`validateBundle` recomputes the hash and rejects any mismatch — a bundle
cannot be silently edited. Validation also checks that `file_count` matches
the actual array length, that `dependencies.integrity.content_hash` (if
present) matches `provenance.content_hash`, and that every file path is a safe
relative path (no leading `/`, no `\`, no `..`/`.` traversal, no null bytes).

Bundle validation applies the registry's field-level schema and
document-reference rules to every file, and it fails closed on compatibility:
a bundle whose `ssss_core_version` the host does not support, or that names a
`required_extensions` entry the host has not loaded, is rejected before any
file is committed. The registry load is scoped to the bundle's own
`required_extensions`; when a named extension is absent the validator reports
it as an error rather than crashing, so the caller sees every problem at once.

## Export profiles and portability filtering

`exportBundle(vault, opts)` walks every `*.md` under the vault (skipping
dotfiles and the `.events` log, and refusing to follow symlinks), reads each
file's `type` from frontmatter, resolves its **portability class** (§5.5) from
the registry, and keeps only the classes the profile permits. The
`PROFILE_INCLUDES` map is the filter:

| Profile | Includes | `resource_bound` | `tenant_private` |
|---------|----------|------------------|------------------|
| `backup` | `structural`, `tenant_private`, `resource_bound` | kept whole | kept |
| `template` | `structural`, `resource_bound` | requirement declaration only | excluded |
| `sale` | `structural`, `resource_bound` | requirement declaration only | excluded |

`tenant_private` primitives (conversations, runs, tasks, customer data) never
ship in a valid `template` or `sale` bundle. The reference CLI serializes
`backup` bundles as plain JSON. The registry requires hosts to protect
private backup data with encryption at rest. See `src/bundle.mjs:34`,
`src/bundle.mjs:189`, `scripts/cmd-export.mjs:68`, and `registry/core.json:269`.

### Requirement declarations for `resource_bound` primitives

In a `template` or `sale` profile a `resource_bound` file (a domain, phone
number, mailbox, API connection, etc.) is never shipped with the seller's bound
value. Instead `reduceResourceBoundFile` reads the registry type's
`resource.binds` field list and rewrites each bound field to the literal
`REQUIREMENT`, tagging the file with `x_portability: resource_bound`. The
seller's resource value is stripped; only the *requirement* ships.

At the same time `ensureRequirementDeclarations` generates the manifest
machinery a buyer uses to satisfy those requirements:

- a `bind-<type>` **provisioning step** (`{ id, label, system, mode: 'provision', required: true, notes }`) whose `system` is mapped from the resource kind (`domain` → `domains`, `email` or `mailbox` → `email`, `phone` → `phone`, `api_connection` → `automation`, otherwise `accounts`); and
- a **parameter** per bound field (`{ key, label, type: 'string', scope: 'workspace', source: 'user', required: false, description }`), unless an alias for that field already exists in the manifest's `parameters`.

For example, the reference bundle's `resources/domain.md` (a `resource` with
`kind: domain`, `binds: REQUIREMENT`) ships in the `sale` profile and yields a
`bind-resource` step. The fixture already declares the `domain` parameter
so the exporter skips adding a redundant `resource_binds` parameter.
Provisioning accepts `domain` as a binding alias for the resource’s `binds`
field. See `src/bundle.mjs:58` and `scripts/build-reference-bundle.mjs:134`.

## Parameters

Each `parameters[]` entry is a template variable resolved at provision time:
`{ key, label, type, scope, source }` where `source ∈ user | llm | graph |
system` and `type` is checked against `string | boolean | number`. Required
parameters must be supplied (e.g. `ssss provision --param key=value`) or
defaulted, or the plan is rejected. The registry notes that `resource_bound`
requirements ship as parameters of `source` `user`/`system`.

## The three verbs

```mermaid
sequenceDiagram
    participant V as vault dir
    participant E as exportBundle
    participant B as .ucw bundle
    participant P as provisionBundle
    participant Plan as plan.json
    participant I as importBundle
    participant K as engine.processOperation
    V->>E: vault + profile
    E->>B: pure, content-hashed, profile-filtered
    B->>P: bundle + --param, --prefix
    P->>Plan: ordered envelopes (no filesystem)
    Plan->>I: plan + vault
    I->>K: preflight every envelope (dry_run)
    I->>K: commit each envelope
    K-->>I: replay / unchanged / committed
```

| Verb | Signature | What it does |
|------|-----------|--------------|
| `export` | vault + profile → bundle | Pure. Profile-filtered, content-hashed; equal vault contents and export options yield the same bundle. |
| `provision` | bundle + params → plan | Resolves parameters, link integrity under id-remap → an ordered list of Operation Contract envelopes. Touches no filesystem. |
| `import` | plan + engine → state | Replays each envelope through the §6 engine. Idempotent. |

```bash
ssss export ./vault --profile sale --out fest.ucw.json
ssss provision fest.ucw.json --param domain=tenant.example --out plan.json
ssss import --plan plan.json --vault ./new-tenant
# or in one step:
ssss import fest.ucw.json --vault ./new-tenant --param domain=tenant.example
```

## Determinism & idempotency

Export determinism comes from the **frozen timestamp** (`exported_at` defaults
to `1970-01-01T00:00:00.000Z`) and the **path-sorted canonical serialization**
of files, which makes the `content_hash` stable and the bundle diffable.

### Id-remap and prefix

`provisionBundle` honors a `--prefix` that relocates every file under a target
path. When a prefix is applied it remaps each file's `slug` and `id` to a
prefix-scoped value ending in the first 12 hex characters of
`sha256(workspaceId + ":" + originalValue)`. It updates an existing
`workspace_id` field and rewrites typed front matter references and matching
body links. The dangling-link check scans `[[...]]` links for a matching slug,
target path without `.md`, or basename without `.md`. Registry-declared
references are checked separately. See `src/bundle.mjs:443`,
`src/bundle.mjs:589`, and `src/bundle.mjs:682`.

### Idempotency keys

Each provisioned envelope gets a deterministic idempotency key:

```
prov- + sha256(workspace_id + ':' + path + ':' + contentDigest).slice(0,24)
```

Because the key is a pure function of the workspace, the file's target path,
and its content, re-importing the same plan commits nothing new — `import`
reports the `unchanged (idempotent)` count for a successful re-import. The conformance
runner round-trips the reference bundle as **validate → provision → import →
re-import**, proving the re-import is a no-op.

## Import: preflight then commit

`importBundle(plan, vaultRoot, engine)` is a two-phase replay. It refuses a
plan that mixes `dry_run` and commit envelopes, then **preflights every
envelope** with `engine.processOperation` under `dry_run: true` (using
in-plan references resolved against the planned documents) *before the first
real commit*. Only if every preflight succeeds does it replay the plan for
real, one envelope at a time. A failed preflight prevents all commits.
A failure during the commit pass can leave earlier successful envelopes
applied. The library reports `wouldCommit` for a plan marked `dry_run`.
`ssss import <bundle> --vault <dir> --dry-run` marks the generated envelopes
for preview, but the CLI still creates the vault directory if absent. With
`--plan`, preview mode comes from the saved envelopes. Generate a preview plan
with `ssss provision <bundle> --dry-run --out plan.json`. See
`src/bundle.mjs:768`, `scripts/cmd-import.mjs:31`, and
`scripts/cmd-provision.mjs:54`.

## Provisioning steps & binding vocabulary

`manifest.provisioning[]` describes the real-world resources an importer must
wire up. Each step is `{ id, label, system, mode, required, notes? }`:

- `system ∈ workspace | branding | email | phone | domains | accounts | deployments | marketplace | tabs | automation`
- `mode ∈ existing | provision | install | generate | configure`

Binding edges use relations like `uses_brand`, `owns_domain`,
`routes_calls_to`, `deploys_to`, `installs_pack`, `connects_to`. Composition
across bundles uses `installMode ∈ optional | recommended | required`, and a
`required` bundle dependency that is missing is an error. Provision resolves
`resource_bound` fields by matching their `REQUIREMENT` placeholder to a
parameter supplied by the caller (by field key or an alias) and records the
binding. Dry-run planning suppresses the unbound resource error, while
unresolved required parameters still make the plan fail. See
`src/bundle.mjs:454` and `src/bundle.mjs:650`.

## Upgrades via structural patches (§17.4)

`upgradeBundle(installed, next, opts)` moves an installed bundle to a new
version. It plans changes for non-private files. A `tenant_private` file in
the next bundle is skipped or reported as an error if it targets an existing
path. The kernel also guards installed tenant-private state when it receives
an upgrade envelope. For each eligible file the planner either emits a full
**`operation`** envelope (new
file), skips an identical file, or emits a **`patch`** envelope (frontmatter or
`__body__` diff) with an `expected_before_hash` guarding the installed
pre-image. Every upgrade also emits a `migration` primitive document recording
`from_version`/`to_version`, `status: applied`, and the list of modified paths.
Create keys use the workspace, target path, and target version. Patch keys
also include the pre-image hash. The migration key uses the workspace, path,
and migration ID. Reuse the same plan for an identical replay, since creating
a new plan can change the migration timestamp. See `src/bundle.mjs:827` and
`src/kernel.mjs:359`.

## Commands & references

- `ssss export`, `ssss validate`, `ssss inspect` — see `docs/help/bundle.md`,
  `docs/help/export.md`.
- `ssss provision`, `ssss import` — see `docs/help/provision.md`,
  `docs/help/import.md`.
- The bundle/provisioning vocabulary is declared in
  `registry/core.json` under the `bundle` and
  `provisioning` contracts.
- The canonical reference bundle lives at
  `conformance/reference-bundle.ucw.json`
  and is round-tripped by `ssss conformance --engine`.

See also the [Operation Contract](operation-contract.md) (§6 envelopes and the
engine replay path), [Registry & portability](registry-and-portability.md)
(§5.5 portability classes and the registry), and
[Conformance and testing](../operations/conformance-and-testing.md) for the
reference-bundle round-trip. See [Release artifacts](../operations/release-artifacts.md)
for the versioned fixture and SBOM.

### Qualified primitive portability (0.15.1)

Bundle export and validation use the canonical registry resolver for qualified and aliased primitive identifiers. Sale and template exports exclude tenant-private records, and validation refuses a bundle carrying those records under either profile. Backup retains them. The synthetic qualified-record regression in `scripts/conformance.mjs` covers export, validation and backup behavior.
