# Identity security

Audience: security staff with `tenant.read` and `tenant.security.read`. Reviewed 21 November 2026 for version 0.1.0.

## Purpose

Review MFA registration, Conditional Access and security defaults, recent sign-in failures, risky users and privileged role assignments. "Registration is not the same as enforcement."

## Setup

Read app: `AuditLog.Read.All` (registration, sign-in failures), `Policy.Read.All` (Conditional Access, security defaults), `IdentityRiskyUser.Read.All`, `RoleManagement.Read.Directory`. Registration and sign-in reports need Microsoft Entra ID P1 or P2; full risk detail needs P2. See the [permission matrix](../permission-matrix.md).

## Where and what

Monitor > Identity security (hidden without `tenant.security.read`). "Refresh" queues the Entra module.

| Tab                         | Columns                                                          | Note                                                                             |
| --------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| MFA registration            | User principal name, MFA registered, MFA capable, Admin, Methods | Registration, not enforcement                                                    |
| Conditional Access policies | Name, State, Policy                                              | Report-only policies are listed as such                                          |
| Sign-in failures            | User principal name, Application, Error code, Reason, Time       | Last 7 days; log retention depends on license                                    |
| Risky users                 | User principal name, Risk, Time                                  | "Risk data requires Microsoft Entra ID P2. Unavailable data is not \"no risk\"." |
| Privileged roles            | Role, Principal, Kind, Sign-in                                   | Direct role assignments                                                          |

## Routine

1. Weekly: MFA registration, filter for accounts without registration; confirm policies in Conditional Access enforce MFA.
2. Review sign-in failures for repeated error codes on the same account.
3. Monthly: Privileged roles, confirm every principal is expected.

Findings: "MFA not registered", "No MFA enforcement policy found", "Risky user". Create tasks from them on the Findings page.

## Limitations

- Read-only. Identity changes (block, unblock, revoke) are on the Users page and unavailable for live tenants in this release.
- PIM-eligible assignments and PIM for Groups are not listed here.
- A missing license makes a source "Not licensed", which is different from "no findings".
