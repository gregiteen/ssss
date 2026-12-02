---
title: "Skills"
description: "The SSSS npm package ships the versioned SSSS Protocol Reference skill."
type: reference
tags: [ssss, skills, protocol]
---

# Skills

The npm package includes `skills/ssss/`. Its entry point,
`skills/ssss/SKILL.md`, declares version `0.14.8` and routes to
`skills/ssss/core/SKILL.md`. The portable core points to its bundled
copies of the normative spec and core registry in
`skills/ssss/core/references/`. See `package.json:50`,
`skills/ssss/SKILL.md:7`, and `skills/ssss/core/SKILL.md:1`.

Where the Total Recall SSSS plugin is installed,
`total-recall ssss status --scope project` inspects the project's engine,
skill, and scaffold. The plugin also supports `--scope global` and
`--scope auto`. See the owning `tr-plugin-ssss/cli.mjs:22`.

See [Release artifacts](operations/release-artifacts.md) for versioning.
