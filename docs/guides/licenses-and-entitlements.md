# Licenses and entitlements

Audience: license owners and operators. Reviewed 21 November 2026 for version 0.1.0.

## Purpose

See subscription seats as Microsoft reports them, review inactive licensed users for reclamation, and keep evidence for licenses Microsoft does not report.

## Setup

Read app: `LicenseAssignment.Read.All` (subscriptions), `Reports.Read.All` (Microsoft 365 Apps activations). The report privacy setting in the Microsoft 365 admin center may conceal user names. See the [permission matrix](../permission-matrix.md).

## Where and what

Monitor > Licenses. "Refresh" queues the licensing module.

| Tab                            | Columns                                                                | Notes                                                               |
| ------------------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Subscriptions                  | Subscription, Status, Enabled, Assigned, Available, Warning, Suspended | "Renewal dates and prices are not available from this data source." |
| Reclamation review             | Users tab columns, fixed to inactive members                           | Actions as in [Users and guests](users-and-guests.md)               |
| Microsoft 365 Apps activations | User principal name, Product, Windows, macOS, Last activity            | Evidence, not seat pools                                            |

"Assigned exceeds enabled" marks anomalies. Device counts are not license pools.

## Entitlement register

Below the tabs. "Admin-maintained evidence for licenses Microsoft does not report (for example Windows OEM or volume). It does not verify legal entitlement or activation."

Fields: Product, License model (OEM, Retail, Volume, Subscription, Perpetual, Other), Quantity, Evidence source, Evidence date, Expires, Notes. Editing needs `entitlements.manage`. Product keys must not be stored ("Do not store product keys.").

Import: "Download CSV template", fill it, "Import CSV". The header must match ("The CSV header does not match the template."). Result: "{count} records imported."

Example: Product "Windows 11 Pro", model OEM, quantity 12, source "Purchase order PO-0000-SYNTH", evidence date 2026-10-01.

Audit: `entitlement.create`, `entitlement.update`, `entitlement.delete`, `entitlement.import`.

## Reclaiming a license

Use the Reclamation review tab: select users, "Remove direct license", choose the subscription, continue to Operation review, approve with `licenses.change`. Live workspaces need the write app with `LicenseAssignment.ReadWrite.All`, writes enabled and discovery showing the action available. Excluded reasons include "Assigned by group only", "Not assigned", "Usage location missing", "Protected target".

## Troubleshooting

| Symptom                                           | Cause                                                    |
| ------------------------------------------------- | -------------------------------------------------------- |
| Activations empty                                 | Report not available, privacy setting or no Apps license |
| "Not enough available seats for this assignment." | Seat count changed; refresh and review                   |

## Limitations

TenantOps does not read prices, renewal dates or billing. Register entries are evidence you enter, not verification.
