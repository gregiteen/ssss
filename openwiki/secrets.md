---
title: "Secrets and API keys"
description: "The Total Recall auth plugin manages credentials and SSSS can carry resource requirements in portable bundles."
type: reference
tags: [total-recall, credentials, portability]
---

# Secrets and API keys

For Total Recall deployments, `total-recall auth secret list` shows key
names and metadata, and `total-recall auth secret audit` shows recent usage
without printing values. Use `total-recall auth secret set <key> --stdin`
or `total-recall auth secret rotate <key> --stdin` to supply a value to the
encrypted store. See the owning `tr-plugin-auth/src/cli-secret.mjs:194`.

For SSSS exports, `sale` and `template` filter by the document's effective
portability class. They drop `tenant_private` documents and replace fields
declared in `resource.binds` with the literal `REQUIREMENT`. Keep credential
values in the auth store. The bundle exporter preserves structural files and
the remaining fields and bodies of resource-bound files. See
`src/bundle.mjs:29`, `src/bundle.mjs:104`, and `src/bundle.mjs:188`.

See [Bundle format and provisioning](concepts/bundle-and-provisioning.md).
