---
type: overview
title: "OpenWiki — SSSS"
description: "An index of the SSSS reference implementation and the Total Recall tooling that can accompany an SSSS project."
tags: [ssss, openwiki, index, reference-implementation, total-recall]
verified:
  - by: openwiki/0.7.3
    at: 2026-11-07T21:30:52.865Z
sources:
  - id: openwiki-source-144fe0acf160c16ff2dd7859
    resource: repo://docs/help/overview.md
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
generated: { by: "openwiki/0.7.3", at: "2026-11-03T07:15:54.702Z" }
---

# OpenWiki — SSSS

This repository (`@gregiteen/ssss-cli`) is the **reference implementation of the
Structured Semantic Syntax System** — a database-free, Markdown-first schema and
mutation contract for portable AI-agent state. Its OpenWiki documents the two
distinct layers that coexist in the repo.

## The two layers

| Layer | What it is | Owned by |
|-------|------------|----------|
| **SSSS reference implementation** | The normative spec, registry, JSON Schemas, the shared mutation kernel, the Operation Contract engine, the workflow runtime, the multilingual semantic index, and the `.ucw` bundle/provisioning tooling. | This codebase. |
| **Total Recall brain / IDE** | The operational surface that runs the repo as a Total Recall brain: IDE connectors, durable memory, skills, and credentials. | The Total Recall CLI + plugins. |

The SSSS layer is the subject of this OpenWiki. The brain/IDE layer is documented
under [IDE connectors](ide.md), [Working memory](memory.md), [Skills](skills.md), and [Secrets](secrets.md).

## What SSSS defines

SSSS is a vendor-neutral standard plus a dependency-free reference engine. It
defines, at a high level:

- **Document primitives** — typed Markdown files with YAML frontmatter, validated
  against a registry rather than hand-written code.
- **The Operation Contract (spec §6)** — four envelope types
  (`operation` / `patch` / `event` / `delete`) for mutating a vault, with
  idempotency replay and audit.
- **The workflow runtime (spec §11.8)** — workflows and standalone triggers
  derive deterministic event/task/run envelopes from the vault.
- **Multilingual semantic runtime (spec §11.9)** — deterministic lexical
  evidence, injected embeddings, and runtime rendering with symbolic controls
  fixed.
- **Portability classification (spec §5.5)** — every primitive is
  `structural`, `tenant_private`, or `resource_bound`, so a vault can be sold or
  shared without leaking private data.
- **The `.ucw` bundle (spec §16) and provisioning contract (spec §17)** —
  package a vault, then `export → provision → import → upgrade` it into a fresh
  environment, deterministically and idempotently.

The reference package is **0.14.8** and declares zero runtime dependencies (`package.json:93`).
It provides a registry-driven validator and the shared mutation kernel.
See `package.json:2`, `src/validator.mjs:1`, and `src/kernel.mjs:87`.

## How the layers fit together

```mermaid
flowchart TD
  vault["Markdown vault (typed frontmatter)"]
  registry["Registry + JSON Schemas"]
  kernel["Kernel (shared mutation authority)"]
  engine["Operation Contract engine"]
  runtime["Workflow runtime planner"]
  semantic["Semantic index + rendering"]
  bundle[".ucw bundle / provisioning"]
  cli["ssss CLI + HTTP/bridge transports"]
  brain["Total Recall brain / IDE"]

  vault --> registry
  registry --> engine
  engine --> kernel
  runtime --> engine
  semantic --> vault
  bundle --> vault
  cli --> engine
  cli --> bundle
  cli --> semantic
  brain --> cli
```

The registry resolves types and portability. The [engine compatibility façade](architecture/engine.md)
binds the shared mutation kernel to the filesystem. See
[SSSS system architecture](architecture.md) and `src/engine.mjs:106`.

## Where to start

- **New to the codebase?** Start at the
  [Quickstart](quickstart.md) for a task-to-page routing map and the one-command
  entrypoints.
- **Need the mental model?** Read
  [SSSS system architecture](architecture.md), then the concept pages below.

## Pages by area

### Concepts

- [Registry, portability & schemas](concepts/registry-and-portability.md) —
  core registry primitives, extension composition, the three portability classes,
  the zero-dependency frontmatter parser, and Draft 2020-12 JSON Schemas.
- [Operation Contract & mutation kernel](concepts/operation-contract.md) — the
  four envelope types, the `kernel.execute` stages, idempotency replay,
  authorization, and the symbolic `ERROR_CODES` to HTTP status mapping.
- [Bundle format & provisioning contract](concepts/bundle-and-provisioning.md)
  — the `.ucw` manifest/files/provenance shape, parameters and link integrity,
  the `export → provision → import → upgrade` verbs, determinism, and
  idempotency.

### Architecture & Integrations

- [Architecture Overview](architecture.md) — high-level system architecture, layers, and pipeline.
- [SSSS Engine Architecture](architecture/engine.md) — the compatibility API, filesystem binding, and preview mode.
- [Host adapter contracts](integrations/host-adapters.md) — the host-injectable VFS, event store, lease, idempotency, intent, and projection adapters.

### Operations

- [Conformance and testing](operations/conformance-and-testing.md)
- [Event log indexes](operations/event-log-indexes.md)
- [Release artifacts](operations/release-artifacts.md)

### Total Recall

- [IDE connectors](ide.md) — editor integration and tooling hooks.
- [Working memory](memory.md) — SSSS memory vault primitives and lifecycle.
- [Skills](skills.md) — portable skills and agent capabilities.
- [Secrets](secrets.md) — secrets and credential isolation.

## Repository entry points

```bash
ssss new <dir> --install            # scaffold a starter vault + conformance test
ssss conformance --engine           # replay fixtures + round-trip the reference bundle
npm test                            # reference conformance and repository checks
ssss serve                          # reference HTTP server for operations
ssss bridge                         # stdin/stdout JSON transport for non-JS hosts
```

See the [Quickstart](quickstart.md) for common commands or run `ssss --help`
for the complete list. Browse all pages from the [OpenWiki index](index.md).
See `scripts/ssss.mjs:24` and `package.json:65`.
