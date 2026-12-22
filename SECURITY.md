# Security policy

## Reporting a vulnerability

Write to **support@figala.dev** with "Security" in the subject: what is affected, the version (`figala --version`), the
steps to reproduce it, and when you plan to publish. Please do not open a public issue.

We confirm the report within 2 business days and tell you within 10 business days whether we can reproduce it and how
severe it is. The full policy, the scope and the testing rules: https://figala.dev/docs/security

## Supported versions

Security fixes ship in the latest release, which is free for everyone; we do not backport. The CLI receives security
updates for at least five years: until at least December 2031.

## Software bill of materials

Each release has a CycloneDX SBOM: `dist/figala.cdx.json` in the npm package, `figala.cdx.json` and
`figala-binaries.cdx.json` with the GitHub release (listed in `SHA256SUMS`).
