---
title: "Memory"
description: "SSSS defines the memory document primitive and Total Recall supplies commands for durable memory."
type: reference
tags: [ssss, total-recall, memory]
---

# Memory

The SSSS `memory` primitive declares `slug`, `category`, `status`, and
`schema_version` in addition to universal front matter. A
`schema_version: 2` memory also requires `confidence`, `importance`,
`modality`, `subject`, `predicate`, `object`, and
`sentiment_polarity`. The registry gives `memory` a default portability
class of `structural`. See `registry/core.json:5` and
`registry/core.json:12`.

The optional Total Recall scaffold shows how to save a fact with
`total-recall remember fact "<content>"` and retrieve it with
`total-recall recall "<query>"`. Run `total-recall remember --help` for the
accepted categories and options. See `scripts/cmd-new.mjs:283` and the
owning `total-recall-brain/src/cli/remember.mjs:12`.

See [Registry, portability, and schemas](concepts/registry-and-portability.md).
