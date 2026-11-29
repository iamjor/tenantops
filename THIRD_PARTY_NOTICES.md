# Third-party assets

| Asset            | Source                             | License                   | Use                                                                                                |
| ---------------- | ---------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------- |
| Inter (variable) | @fontsource-variable/inter 5.3.0   | SIL Open Font License 1.1 | UI typeface, served locally                                                                        |
| Lucide icons     | lucide-react 1.75.0                | ISC                       | UI icons                                                                                           |
| TenantOps mark   | Original (this repository)         | Owner                     | Logo and favicons; geometry in `src/lib/brand-mark.ts`, assets in `public/` (see docs/branding.md) |
| Microsoft symbol | Microsoft branding guidelines      | Microsoft trademark       | Unaltered, only inside the "Sign in with Microsoft" button when Entra sign-in is configured        |
| sharp            | sharp 0.35.5                       | Apache-2.0                | Server-side decoding and PNG re-encoding of uploaded logos; favicon generation                     |
| libvips          | @img/sharp-libvips-linux-x64 1.3.4 | LGPL-3.0-or-later         | Image library used by sharp, shipped as an unmodified prebuilt shared library                      |

The TenantOps mark is an original geometric design and does not imitate Microsoft branding. Organization logos uploaded by an administrator are runtime data owned by that organization and are not part of this repository. TenantOps is not affiliated with or endorsed by Microsoft. npm dependency licenses are listed in the SBOM produced by `npx @cyclonedx/cyclonedx-npm` (see docs/testing.md).

Production npm dependencies reviewed on 25 November 2026 (316 packages): permissive licenses (MIT, ISC, Apache-2.0, BSD-2-Clause, BSD-3-Clause, 0BSD, MIT-0, Unlicense) except the two rows above and `caniuse-lite` (CC-BY-4.0, browser support data used by the Next.js build tooling). Container images additionally download PnP.PowerShell and ExchangeOnlineManagement from the PowerShell Gallery at build time; they are not part of this repository, and redistributing built images is subject to their licenses.
