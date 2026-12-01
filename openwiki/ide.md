---
title: "IDE personalization"
description: "Total Recall owns IDE connection setup for projects that use it alongside SSSS."
type: reference
tags: [total-recall, ide, scaffold]
---

# IDE personalization

The SSSS scaffold opts in to Total Recall with
`ssss new <dir> --with-total-recall`. Adding `--install` runs
`npx -p total-recall-brain total-recall init --project` in the scaffolded
directory. See `scripts/cmd-new.mjs:27` and `scripts/cmd-new.mjs:159`.

Client configuration belongs to the Total Recall CLI. Run
`total-recall connect --help` for the supported client IDs and options.
Examples include `total-recall connect codex` and
`total-recall connect claude-code`. The former `gemini` client ID is absent
from the connector list, which includes `antigravity`. See the owning
`total-recall-brain/src/cli/connect.mjs:264`.

See [Quickstart](quickstart.md) for SSSS scaffold options.
