# ADR 0005: Configurable organization branding and light default theme

Status: accepted (v0.1.0)

## Context

The project's original web application template defaulted to a dark theme and a personal developer footer. TenantOps is meant to be installed by any organization, so neither default fits.

## Decision

- Light theme is the default on first visit. Dark is available through an icon-only toggle and persisted per account.
- The footer renders "<label> (c) <year> <organization> | TenantOps v<version>" with the real copyright symbol. Label and organization come from `BRAND_FOOTER_LABEL` and `BRAND_ORG_NAME` (or the admin branding setting). Both are empty by default; an installation sets its own values.
- Without configuration, only "TenantOps v<version>" is shown. No personal credit or downstream attribution obligation is added.
- The version comes from `src/lib/version.ts`, checked against `package.json` by a unit test.

These intentionally replace the template's dark default and footer.
