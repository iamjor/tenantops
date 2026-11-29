/** Generates docs/permission-matrix.md from src/server/microsoft/catalog.ts. Run: npx tsx scripts/gen-permission-matrix.ts */
import { writeFileSync } from "node:fs";
import { ACTIONS, SOURCES } from "../src/server/microsoft/catalog";
import { LIVE_UNAVAILABLE_ACTIONS } from "../src/server/operations/availability";

const esc = (s: string) => s.replace(/\|/g, "\\|");
const lines: string[] = [];
lines.push("# Permission matrix");
lines.push("");
lines.push(
  "Generated from `src/server/microsoft/catalog.ts` by `scripts/gen-permission-matrix.ts`. Do not edit by hand.",
);
lines.push("");
lines.push(
  'Columns: endpoint or cmdlet, API status, permission type, least permission or resource role, required entitlement, consent owner, read/write, verification. "Docs reviewed" means the endpoint and permission were checked against Microsoft Learn or the PnP documentation and module on that date. Live validation is pending for every row until an operator records a result against the real tenant; no row has been live-tested by this build.',
);
lines.push("");
lines.push(
  "Write operations use a separate app registration (write credential). Read collection never needs any write permission. Do not grant `Directory.ReadWrite.All` or tenant-wide `Sites.FullControl.All` for convenience; see the notes per row.",
);
lines.push("");
lines.push("## Read collection");
lines.push("");
lines.push(
  "| Source key | Module | Endpoint / cmdlet | Status | Type | Least permission or role | Entitlement | Consent owner | Access | Scope | Verification |",
);
lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
for (const s of SOURCES) {
  const type = s.backend.startsWith("graph")
    ? "Application (app-only, certificate)"
    : "App-only certificate (PowerShell)";
  const perm = [...s.permissions, ...(s.resourceRole ? [s.resourceRole] : [])].join("; ");
  lines.push(
    `| \`${s.key}\` | ${s.module} | ${esc(s.api)} | ${s.stability} | ${type} | ${esc(perm)} | ${esc(s.entitlement)} | ${esc(s.consentOwner)} | read | ${s.scope} | ${s.docsReviewed ? `Docs reviewed ${s.docsReviewed}; live pending` : "Docs reference; live pending"} |`,
  );
}
lines.push("");
lines.push("## Write operations (separate write app, preview and approval required)");
lines.push("");
lines.push(
  "| Action key | Module | Endpoint / cmdlet | Type | Least permission or role | Entitlement | TenantOps capability | Access | Live availability | Notes | Verification |",
);
lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
for (const a of ACTIONS) {
  const type =
    a.backend === "graph" ? "Application (app-only, certificate)" : "App-only certificate (PnP.PowerShell)";
  lines.push(
    `| \`${a.key}\` | ${a.module} | ${esc(a.api)} | ${type} | ${esc([...a.permissions, ...(a.resourceRole ? [a.resourceRole] : [])].join("; "))} | ${esc(a.entitlement)} | \`${a.capability}\` | write | ${LIVE_UNAVAILABLE_ACTIONS[a.key] ? `Unavailable (\`${LIVE_UNAVAILABLE_ACTIONS[a.key]}\`)` : "Available after consent and probe"} | ${esc(a.notes)} | ${a.docsReviewed ? `Docs reviewed ${a.docsReviewed}; live pending` : "Docs reference; live pending"} |`,
  );
}
lines.push("");
lines.push("## Live availability");
lines.push("");
lines.push(
  "- `retention_coverage_unverified`: purge and trim need retention evidence with verified case-hold visibility and verified coverage of retention labels already applied to items. A successful `Get-CaseHoldPolicy` can be limited to the eDiscovery cases the caller may see, and no supported read here proves that no item carries an applied label. The production collector therefore always reports both as unverified and the gate blocks live cleanup. Unblocking requires separately authorized live-read validation that proves complete case visibility for the read identity and an item-level label check for the scope; neither is implemented.",
);
lines.push(
  "- `privilege_coverage_unverified`: identity and group actions check, immediately before each change, direct active role assignments (`RoleManagement.Read.Directory`), PIM-eligible role assignments (`GET /roleManagement/directory/roleEligibilityScheduleInstances`, `RoleEligibilitySchedule.Read.Directory`) and transitive membership of role-assignable groups and directory roles (`GET /users/{id}/transitiveMemberOf` with `ConsistencyLevel: eventual`, `User.Read.All`). PIM for Groups eligible membership is not checked and the transitive index is eventually consistent, so live identity and group actions stay unavailable.",
);
lines.push("");
lines.push("## SharePoint scope notes");
lines.push("");
lines.push(
  "- Tenant-wide site discovery with storage (`sharepoint.storage`, `Get-PnPTenantSite` on the admin site) needs app-only `Sites.FullControl.All` on the SharePoint resource. That is broader than cleanup needs and is only used for optional admin storage detail. If that is not acceptable, leave it ungranted: the Sites tab lists sites from `sharepoint.sites` (Graph `Sites.Read.All`) and shows storage from `sharepoint.site_usage` (`Reports.Read.All`, joined by site collection GUID) where the report has a row; the admin source then shows as failed or unavailable on its own status line.",
);
lines.push(
  "- Deep scans (`sharepoint.file_versions`, experimental `sharepoint.recycle_bin_beta`) use the read app's Graph `Sites.Read.All` for operator-selected sites only and are never part of a refresh. The recycle bin read is a Graph beta API without stage information; it does not replace the PowerShell recycle bin source.\n- Selected-site operations (libraries, recycle bin, version reports, purge, trim) can use `Sites.Selected` with an explicit per-site `fullcontrol` grant on the write app. `Sites.Selected` does not grant tenant enumeration.",
);
lines.push(
  "- The version report job writes a CSV into the operator-configured report library. The write app needs write access to that library.",
);
lines.push(
  "- Retention evidence uses Security & Compliance PowerShell (`Connect-IPPSSession`) app-only; assign a Purview role group that can read retention and hold policies. The cmdlet names were confirmed against documentation; they are only available after connecting, so they could not be listed with `Get-Command` offline.",
);
lines.push("");
lines.push("## Exchange notes");
lines.push("");
lines.push(
  "- Exchange Online PowerShell app-only needs `Exchange.ManageAsApp` (connect only) plus authorization for `Get-EXOMailbox`, `Get-EXOMailboxStatistics` and `Get-EXOMailboxPermission`: either the Entra role Global Reader on the app's service principal (read-only, broader than mailboxes) or an Exchange role group containing those cmdlets with the service principal as member (check with `Get-ManagementRole -Cmdlet <name>`). Exchange RBAC for Applications roles are not documented to authorize these cmdlets. Record the role used here after live validation; see [connector setup](connector-setup.md#exchange-shared-mailboxes-read).",
);
lines.push("");
lines.push("## SSO (separate app registration)");
lines.push("");
lines.push(
  "- Delegated `openid profile email` only. No Microsoft Graph permission is needed for sign-in. Optional app roles map to workspace capabilities (never admin). Step-up for privileged actions uses a Conditional Access authentication context (`ENTRA_SSO_REQUIRED_ACRS`).",
);
writeFileSync("docs/permission-matrix.md", lines.join("\n") + "\n");
console.log("docs/permission-matrix.md written");
