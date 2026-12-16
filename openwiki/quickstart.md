---
title: "Quickstart"
description: "Install the SSSS CLI, scaffold a vault, and find the command for each part of the workflow."
type: guide
tags: [ssss, quickstart, cli]
---

# Quickstart

SSSS defines typed Markdown documents with YAML front matter, an Operation
Contract for vault mutations, and a portable `.ucw` bundle format. The
reference package at this revision is `@gregiteen/ssss-cli` **0.17.0** and
requires Node.js 24.6 or newer. `ssss version` reads the package's `VERSION`
file. See `VERSION:1`, `package.json:3`, and `scripts/ssss.mjs:19`.

## Install and scaffold

```bash
npm install -g @gregiteen/ssss-cli@0.17.0
ssss version
ssss new my-app --install
```

`ssss new` creates a starter `vault/`, a project `package.json`, and
`node --test` conformance tests. The scaffold pins its SSSS dependency to
the Git tag for the running CLI version (`v0.17.0` at this revision). Use
`--ref <git-ref>` to override it or `--extension <name>` to add an extension
registry. `--install` runs `npm install` followed by `npm test`. With
`--with-total-recall`, the scaffold also adds the Total Recall dependency
and `--install` initializes the project brain before running the tests.
See `scripts/cmd-new.mjs:27`, `scripts/cmd-new.mjs:62`, and
`scripts/cmd-new.mjs:159`.

## Command guide

| Command | Purpose |
|---|---|
| `ssss primitive <verb>` | Create, validate, inspect or migrate documents, or emit types. |
| `ssss registry <verb>` / `ssss schema <verb>` | Compose and verify registries, or work with JSON Schemas. |
| `ssss export <vault> --profile sale --out bundle.ucw.json` | Export a sale bundle. The default profile is `backup`. |
| `ssss validate <bundle>` / `ssss inspect <bundle>` | Validate a bundle or inspect its manifest. |
| `ssss provision <bundle>` | Resolve parameters and generate an installation plan. |
| `ssss import <bundle> --vault <dir>` | Apply a bundle to a target vault. |
| `ssss upgrade <bundle> --vault <dir>` | Plan and apply an upgrade to an existing vault. |
| `ssss semantic <vault>` | Build or query a deterministic semantic projection. |
| `ssss serve` / `ssss bridge` | Submit operations over HTTP or stdin/stdout JSON. |
| `ssss conformance --engine` | Run conformance against the reference implementation. |
| `ssss events index <vault> [--check]` | Build or verify the sidecar indexes of closed event-log segments. See [Event log indexes](operations/event-log-indexes.md). |

Run `ssss --help` for the command list and `ssss help` for local help topics.
See `scripts/ssss.mjs:24`, `scripts/cmd-export.mjs:33`, and
`scripts/cmd-import.mjs:31`.

## Next steps

- [OpenWiki index](index.md)
- [System architecture](architecture.md)
- [Bundle format and provisioning](concepts/bundle-and-provisioning.md)
- [Conformance and testing](operations/conformance-and-testing.md)
- [Event log indexes](operations/event-log-indexes.md)
- [Release artifacts](operations/release-artifacts.md)
