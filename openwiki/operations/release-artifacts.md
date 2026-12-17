---
title: SSSS release artifacts
description: The CLI version, portable skill, reference bundle, and SBOM identify the SSSS package release.
type: reference
tags: [ssss, release, package, sbom, bundle]
---

# SSSS release artifacts

Package release **0.18.0** (`VERSION`) adds experimental durable action journals and nonce indexes, independently verified checkpoint CAS and authenticated post-quantum HTTPS witness transport, and an opt-in verification snapshot. It retains the authorization wire contract of 0.17.0 and event/recovery features of 0.16.0. The protocol version in the core registry remains **0.9**. See `CHANGELOG.md`, `package.json`, and `registry/core.json`. See [Post-quantum event security](post-quantum-security.md) for compatibility and deployment boundaries.

| Artifact | What identifies this release | Source |
|---|---|---|
| CLI package | `@gregiteen/ssss-cli` at `0.18.0`; Node 24.6+ | `package.json`, `VERSION` |
| Portable skill | Release `0.18.0` | `skills/ssss/SKILL.md` |
| Reference bundle | Versioned exporter `@gregiteen/ssss-cli@0.18.0` | `conformance/reference-bundle.ucw.json` |
| SPDX SBOM | Package inventory and file hashes | `artifacts/sbom-0.18.0.spdx.json` |

`node scripts/build-reference-bundle.mjs` rebuilds and validates the reference
bundle and stamps the package name and version in its exporter field.
`node scripts/generate-sbom.mjs` writes
`artifacts/sbom-<package-version>.spdx.json`. The release preparation script
`scripts/release.sh <new-version>` invokes both as part of the version bump
and then runs portable skill maintenance. See
`scripts/build-reference-bundle.mjs:132`, `scripts/generate-sbom.mjs:82`,
and `scripts/release.sh:83`.

See [Bundle format and provisioning](../concepts/bundle-and-provisioning.md)
for the manifest and [Conformance and testing](conformance-and-testing.md)
for the fixture round-trip.
