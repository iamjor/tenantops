# Connector setup (Microsoft 365)

Nothing in this document has been performed by this build. Every step needs a tenant administrator, and every permission must be confirmed against the tenant before it is relied on. Exact permissions per endpoint are in [permission-matrix.md](permission-matrix.md).

## Overview

| App registration | Purpose                                  | Credential                                                     | Used by |
| ---------------- | ---------------------------------------- | -------------------------------------------------------------- | ------- |
| TenantOps Read   | Read collection and capability discovery | Certificate (app-only)                                         | worker  |
| TenantOps Write  | Approved operations only (optional)      | Separate certificate (app-only)                                | worker  |
| TenantOps SSO    | User sign-in (optional)                  | Client secret or certificate, delegated `openid profile email` | web     |

Keep the read and write apps separate. A compromised read credential must not be able to change the tenant.

## 1. Certificates

Create one certificate per app on an administrator workstation (not in the repository):

```bash
openssl req -x509 -newkey rsa:3072 -sha256 -days 365 -nodes \
  -subj "/CN=TenantOps Read" -keyout read.key -out read.crt
cat read.key read.crt > read.pem                         # Graph (MSAL Node)
openssl pkcs12 -export -inkey read.key -in read.crt -out read.pfx   # PnP / Exchange PowerShell
```

- Upload `read.crt` (public part only) to the app registration under Certificates & secrets.
- Copy `read.pem` and `read.pfx` (same basename) to `secrets/connector/` on the host with mode 0600. If the PFX has a password, store it next to it as `read.pfx.password`.
- PowerShell loads the PFX locally before connecting and reports "Certificate could not be used" when it is unreadable with the password file, has no private key or is outside its validity period. The PFX and the PEM must hold the same certificate; Graph can work while PowerShell fails if they differ.
- Enter the reference (for example `read.pfx`) and the thumbprint in Connection settings. TenantOps checks that the reference stays below `TENANTOPS_SECRET_DIR` and never shows paths or key material in the browser.
- Delete `read.key` and `read.crt` from the workstation after the copy, or store them in the organization's vault.
- Calendar a rotation before expiry. The connection page shows the certificate expiry date.

## 2. Read app

1. Entra admin center: App registrations, New registration, single tenant, no redirect URI.
2. API permissions: add the Microsoft Graph application permissions listed under "Read collection" in the permission matrix that you intend to use. Do not add write permissions.
3. SharePoint: the Sites list needs only Microsoft Graph `Sites.Read.All`, and usage report storage only `Reports.Read.All`. The operator-selected file version scan and the experimental beta recycle bin read use the same `Sites.Read.All`; no additional permission is needed or requested. PnP collection is optional: per-site scans (libraries, recycle bin) can use SharePoint `Sites.Selected` (application) with a per-site read or fullcontrol grant. Tenant-wide admin storage detail (`Get-PnPTenantSite` on the admin site) needs SharePoint `Sites.FullControl.All`; `Sites.Selected` cannot enumerate the tenant. Grant `Sites.FullControl.All` only if the organization accepts that scope for the optional detail; nothing else depends on it.
4. Exchange (only for shared mailboxes): see [Exchange shared mailboxes (read)](#exchange-shared-mailboxes-read).
5. Purview retention evidence: assign a Purview role group that can read retention and hold policies to the same service principal. Evidence for group-connected sites also needs collected site storage inventory (site `GroupId`) and groups inventory (group mail). Live purge and trim stay unavailable in this release even with these permissions: a successful hold listing does not prove the identity sees every eDiscovery case, and applied item labels are not checked. Do not grant broader eDiscovery or compliance roles to work around this; it needs a separately authorized live-read validation.
6. Privilege checks before identity and group changes (read app, needed only if the write app is used): PIM for Groups eligibility (`PrivilegedEligibilitySchedule.Read.AzureADGroup`, PIM licensing applies) and owners of role-assignable groups (`GroupMember.Read.All`), plus `RoleManagement.Read.Directory` (active and PIM-eligible role assignments; `RoleEligibilitySchedule.Read.Directory` is the documented least permission for eligibility) and `User.Read.All` (transitive membership). Live identity and group actions stay unavailable in this release because PIM for Groups eligibility is not checked and the reads are not live-verified.
7. A Global Administrator or Privileged Role Administrator grants admin consent.
8. In TenantOps, as admin: Connection, enter tenant ID, read client ID, certificate reference, SharePoint host (`contoso.sharepoint.com` form) and Exchange organization (`contoso.onmicrosoft.com` form), then run capability discovery. Each source reports one of the nine states with evidence. Missing Graph permissions show as `missing_consent` only when the token's roles were read and lack the permission; missing licenses as `not_licensed`. The Exchange organization is also passed to PnP as `-Tenant` (PnP.PowerShell 3.5.0 documents the tenant name form); without it the tenant ID is used. A successful discovery run does not mean every source works: per-site PnP sources stay "unknown" until a scan runs, and risky users and Defender data also depend on licensing.

### Exchange shared mailboxes (read)

TenantOps runs `Connect-ExchangeOnline -AppId -Organization -CertificateFilePath [-CertificatePassword]` (ExchangeOnlineManagement 3.9.2), then `Get-EXOMailbox -RecipientTypeDetails SharedMailbox`, `Get-EXOMailboxStatistics` (and `-Archive` for active archives) and `Get-EXOMailboxPermission`. No message content is read.

1. Read app, API permissions: Office 365 Exchange Online, application permission `Exchange.ManageAsApp`, admin consent. This allows app-only connection only.
2. Authorize the cmdlets, one of:
   - Entra role assignment to the read app's service principal: Global Reader (read-only across Microsoft 365, broader than mailboxes). Microsoft lists Global Reader among the roles supported for app-only Exchange PowerShell.
   - Exchange RBAC (narrower): register the service principal in Exchange (`New-ServicePrincipal -AppId <app id> -ObjectId <enterprise app object id>`), create a role group with roles that contain the three cmdlets, and add the service principal as a member. Check which roles contain them first: `Get-ManagementRole -Cmdlet Get-Mailbox`, `Get-ManagementRole -Cmdlet Get-MailboxStatistics`, `Get-ManagementRole -Cmdlet Get-MailboxPermission` (the EXO cmdlets follow the same role entries; verify in the tenant).
3. Do not use Exchange RBAC for Applications roles (for example `Application Mail.Read`) for this: they are documented for mailbox data access, not for these administrative cmdlets. Do not assign Exchange Administrator or Global Administrator for read collection.
4. Run capability discovery. A refusal after connecting shows as "Insufficient role or scope" with category "The service refused the authenticated request" or "Command not available in this session".

The exact role entries for the EXO cmdlets and whether a custom role group behaves as documented were not verified against a tenant by this build.

### Optional: tenant admin storage app

Only if the organization accepts SharePoint `Sites.FullControl.All` for tenant-wide storage figures (`Get-PnPTenantSite`): register a separate app with its own certificate, grant only that SharePoint application permission, admin consent, and enter its client ID and certificate reference under "Optional: tenant admin storage" on the Connection page. TenantOps uses it only for those storage reads; it must not be the write app (refused) and is not needed for the Sites list, usage storage, libraries through Graph or file version scans. Run capability discovery afterwards; "Site storage" is probed with this credential only.

## 3. Write app (optional)

1. Register a second app with its own certificate.
2. Add only the permissions for the operations you plan to enable (permission matrix, "Write operations").
3. For SharePoint cleanup prefer `Sites.Selected` with a per-site `fullcontrol` grant. Grant it only to sites intended for cleanup and to the version report library.
4. Grant consent, enter the write client ID and certificate in Connection settings, enable writes, and rerun discovery.
5. Configure the version report location: an HTTPS URL of a document library folder on the configured SharePoint host. The write app needs write access there.

Writes stay disabled until both write fields are present and an admin enables them. Every write still needs a preview, an approval with strong reauthentication and a worker job.

## 4. Entra SSO (optional)

Status: configuration and UI are implemented and covered by fake-provider tests (`tests/integration/sso.test.ts`, `tests/e2e/07-branding-sso.spec.ts`). **Real Microsoft sign-in has not been tested.** Local accounts keep working without any of this, and a local admin with TOTP remains the recovery path.

What the code does (`src/server/auth/oidc.ts`): authorization code flow with PKCE, state and nonce via openid-client; ID token signature, issuer (`https://login.microsoftonline.com/<tenant-id>/v2.0`), audience, expiry and nonce validated; single-use transactions; the tenant (`tid`) must equal the configured tenant; the account is bound to tenant ID plus object ID (`oid`), never to email; new SSO accounts are always standard users; access needs a pending invitation or an app-role mapping. The only credential type implemented is a **client secret** (`client_secret_post`). Certificate credentials are not supported.

Operator checklist (Microsoft facts checked against Microsoft Learn on 2026-11-21):

1. **Separate app registration.** Entra admin center > App registrations > New registration. Supported account types: this organizational directory only (single tenant). Do not reuse the tenant data-collection app.
2. **Redirect URI.** Platform **Web**. Value: `<APP_BASE_URL origin>/api/auth/entra/callback`, for example `https://tenantops.example.com/api/auth/entra/callback`. This path comes from `redirectUri()` in `src/server/auth/oidc.ts` and the route `src/app/api/auth/entra/callback/route.ts`. It must be HTTPS (Microsoft allows HTTP only for localhost), is case-sensitive and must match `APP_BASE_URL` exactly, including no trailing slash. Leave the implicit-grant and hybrid checkboxes (access tokens, ID tokens) off.
3. **Scopes.** TenantOps requests `openid profile email` only. No Microsoft Graph or other API permission is needed for sign-in, so no admin consent beyond sign-in is required.
4. **Token configuration.** `tid`, `oid`, `name` and `preferred_username` are in the v2.0 ID token by default with the `profile` scope. `email` is optional and used only as a display label. If you use step-up (item 9), add the optional claim `acrs` to the ID token; Microsoft documents that each token type must opt in to `acrs` separately.
5. **Client secret.** Certificates & secrets > New client secret. The value is shown only once. Microsoft limits the lifetime to 24 months and recommends less than 12 months. Write it straight into the secret file on the host, without echoing it into the shell history, logs or chat:

   ```bash
   cd ~/tenantops
   ( umask 077; read -rs -p "Client secret value: " v; printf '%s\n' "$v" > secrets/entra_sso_client_secret; unset v; echo )
   # Must be readable by the web container user (UID 1000 on a standard Docker host; check `docker compose exec tenantops-web id`).
   chmod 600 secrets/entra_sso_client_secret
   ```

   Microsoft recommends certificates over client secrets for production. TenantOps does not implement certificate credentials, so treat secret-based SSO as UAT-grade and record that limitation before production use.

6. **Configuration.** In `.env`, set `ENTRA_SSO_TENANT_ID` and `ENTRA_SSO_CLIENT_ID` (directory and application IDs from the app's Overview page) and `COMPOSE_FILE=compose.yaml:compose.sso.yaml`. `compose.sso.yaml` mounts `secrets/entra_sso_client_secret` read-only into the web service only and sets `ENTRA_SSO_CLIENT_SECRET_FILE`. The worker always gets blank SSO settings (`compose.yaml`). Never put the secret value in `.env`. The three values must be set together; a partial setting stops the web service at startup with a configuration error that names the setting, not the value.
7. **Apply.** `docker compose -p "${tenantops_project:?}" up -d --wait tenantops-web` (recreates web with the new environment; select and check `tenantops_project` as in [step 0 of the update procedure](deployment.md#0-select-the-installations-compose-project)). Check `docker compose -p "${tenantops_project:?}" logs --tail 50 tenantops-web` for a configuration error.
8. **Who can sign in.**
   - Recommended: Enterprise applications > the app > Properties > **Assignment required = Yes**, then assign the users or groups. Unassigned users are then stopped by Entra. Microsoft notes that Global Administrators are exempt from this requirement.
   - TenantOps additionally requires one of: an Entra invitation created in the admin area (tenant ID plus object ID, optionally with a workspace and capabilities), or an app role whose value is mapped to workspace capabilities in Admin > Role mappings. App roles appear in the ID token `roles` claim. Mappings never grant TenantOps admin.
   - A user with neither is refused with "not authorized" and no account is created. Guests (external identities) need an invitation unless `ENTRA_SSO_ALLOW_GUESTS_BY_ROLE=true`. Disabled TenantOps accounts are refused.
   - TenantOps admins are promoted only by an existing admin in the admin area.
9. **Step-up for privileged actions.** Without step-up, SSO users can sign in and read, but cannot approve operations or perform admin actions. To enable it, create a Conditional Access authentication context (for example `c1`) with a policy that requires strong MFA, add the `acrs` optional claim (item 4) and set `ENTRA_SSO_REQUIRED_ACRS=c1`. TenantOps trusts step-up only when the returned token carries that value in `acrs` and a fresh `auth_time`. Conditional Access needs Microsoft Entra ID P1 or higher; authentication context is not available in Entra ID Free. `ENTRA_SSO_TRUST_AMR_MFA=true` is a weaker alternative (trusts `amr` containing `mfa`) and is not recommended.
10. **Unchanged limits.** SSO does not enable any tenant action. Live purge, trim, identity and group actions stay unavailable regardless of sign-in method.
11. **Acceptance test (real tenant, owner-run).**
    1. Sign out. The sign-in page shows "Sign in with Microsoft" above the local-account form.
    2. An assigned, invited user signs in and lands in TenantOps as a standard user with only the invited or mapped workspaces. Audit shows `auth.sso_login` success.
    3. An unassigned user is stopped by Entra; an assigned user without invitation or mapping sees "not authorized". Audit shows `auth.sso_login` denied.
    4. With step-up configured, an SSO user opening an approval gets the Microsoft prompt and afterwards `auth.sso_reauth` success.
    5. The local admin still signs in with password and TOTP.
       Record date, operator and results in docs/testing.md.
12. **Rollback.** Remove `COMPOSE_FILE` (or the `compose.sso.yaml` override), clear both IDs in `.env` and recreate web. The Microsoft button disappears and local sign-in continues. Existing SSO accounts remain but cannot sign in until SSO is restored; local accounts are unaffected.
13. **Rotation.** Create a new secret in Entra before the old one expires, overwrite `secrets/entra_sso_client_secret` with the same procedure, recreate web, verify one sign-in, then delete the old secret in Entra.

## Verification record

After setup, record for every row you enabled: date, operator, result of capability discovery, and the result of one read. Update the "Verification" column only through the catalog (`src/server/microsoft/catalog.ts`) and regenerate the matrix.
