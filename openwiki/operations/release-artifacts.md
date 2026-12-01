---
title: SSSS release artifacts
description: The CLI version, portable skill, reference bundle, and SBOM identify the SSSS package release.
type: reference
tags: [ssss, release, package, sbom, bundle]
---

# SSSS release artifacts

Package release **0.14.6** is a documentation refresh over 0.14.5. The engine,
registry, schemas, and normative spec retain the 0.14.5 behavior. The protocol
version in the core registry is **0.9**. See `CHANGELOG.md:10`,
`package.json:2`, and `registry/core.json:4`.

| Artifact | What 0.14.6 records | Source |
|---|---|---|
| CLI package | `@gregiteen/ssss-cli` at `0.14.6`, with the `ssss` binary mapped to `scripts/ssss.mjs`. The CLI reads `VERSION`. | `package.json:2`, `package.json:43`, `VERSION:1`, `scripts/ssss.mjs:19` |
| Portable skill | The shipped SSSS protocol skill and its portable core identify release `0.14.6`. | `skills/ssss/SKILL.md:1`, `skills/ssss/core/SKILL.md:1` |
| Reference bundle | The sale fixture retains bundle version `1.0.0`, core version `0.9`, and its existing file content hash. Its provenance exporter is `@gregiteen/ssss-cli@0.14.6`. | `conformance/reference-bundle.ucw.json:2`, `conformance/reference-bundle.ucw.json:93`, `scripts/build-reference-bundle.mjs:132` |
| SPDX SBOM | `artifacts/sbom-0.14.6.spdx.json` records SPDX 2.3 package metadata and SHA-256 hashes of files selected by `npm pack --dry-run --json --ignore-scripts`. | `artifacts/sbom-0.14.6.spdx.json:1`, `scripts/generate-sbom.mjs:13` |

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
