/**
 * Deterministic synthetic tenant for demo workspaces and contract tests.
 * All names use reserved example domains (contoso.example) and the Microsoft documentation
 * placeholder SharePoint host. No real people, tenants or identifiers.
 *
 * The demo tenant intentionally lacks Microsoft Entra ID P2, so risky-user data is "not licensed",
 * which exercises honest coverage gaps in the UI.
 */

export const DEMO_TENANT_ID = "00000000-0000-4000-8000-00000000d3d0";
export const DEMO_SP_HOST = "contoso.sharepoint.com";
export const DEMO_EXO_ORG = "contoso.onmicrosoft.com";
const DOMAIN = "contoso.example";

const DAY = 86_400_000;

function uuid(n: number, prefix = "d"): string {
  const hex = n.toString(16).padStart(12, "0");
  return `${prefix.padEnd(8, "0").slice(0, 8)}-0000-4000-8000-${hex}`;
}

export const SKUS = {
  E3: "05e9a617-0261-4cee-bb44-138d3ef5d965",
  BP: "cbdc14ab-d96c-4c30-b9f4-6ada7cdc1d46",
  TEAMS_ESS: "3ab6abff-666f-4424-bfb7-f0bc274ec7bc",
  POWERBI: "a403ebcc-fae0-4ca2-8c8c-7a907fd6c235",
} as const;

const FIRST = [
  "Alex",
  "Bianca",
  "Chris",
  "Dana",
  "Eli",
  "Farah",
  "Gabe",
  "Hana",
  "Ivan",
  "Jules",
  "Kai",
  "Lena",
  "Milo",
  "Nora",
  "Omar",
  "Pia",
  "Quinn",
  "Rosa",
  "Sami",
  "Tara",
  "Uwe",
  "Vera",
  "Wim",
  "Xena",
  "Yuri",
  "Zoe",
  "Ari",
  "Bo",
  "Cleo",
  "Dev",
];
const LAST = ["Example", "Sample", "Demo", "Test", "Placeholder", "Fictional"];

export type DemoGraphState = {
  users: Record<string, unknown>[];
  deletedUsers: Record<string, unknown>[];
  skus: Record<string, unknown>[];
  groups: Record<string, unknown>[];
  groupMembers: Record<string, string[]>;
  groupOwners: Record<string, string[]>;
  devices: Record<string, unknown>[];
  apps: Record<string, unknown>[];
  servicePrincipals: Record<string, unknown>[];
  syncRequests: Record<string, string>;
  appOwners: Record<string, number>;
  /** Synthetic PIM-eligible role assignments (principal ids). Optional for older saved state. */
  eligibleRoles?: Array<{ id: string; principalId: string; roleDefinitionId: string }>;
};

export function buildDemoGraphState(now = new Date()): DemoGraphState {
  const t = now.getTime();
  const iso = (offsetDays: number) => new Date(t + offsetDays * DAY).toISOString();
  const users: Record<string, unknown>[] = [];
  for (let i = 0; i < 30; i++) {
    const first = FIRST[i]!;
    const last = LAST[i % LAST.length]!;
    const id = uuid(i + 1, "a");
    const guest = i >= 27;
    const disabled = i === 24 || i === 25;
    const synced = i === 3 || i === 4;
    // Mix of active, inactive (>90 days), never-signed-in and new accounts.
    const lastSuccess = i % 7 === 6 ? null : i % 5 === 0 ? iso(-120 - i) : iso(-(i % 20));
    const created = i === 26 ? iso(-5) : iso(-400 - i * 3);
    const licenses = guest
      ? []
      : i < 12
        ? [{ skuId: SKUS.E3, disabledPlans: [] }]
        : i < 22
          ? [{ skuId: SKUS.BP, disabledPlans: [] }]
          : i < 24
            ? [
                { skuId: SKUS.BP, disabledPlans: [] },
                { skuId: SKUS.POWERBI, disabledPlans: [] },
              ]
            : [{ skuId: SKUS.BP, disabledPlans: [] }];
    users.push({
      id,
      displayName: `${first} ${last}`,
      userPrincipalName: guest
        ? `${first.toLowerCase()}_partner.example#EXT#@${DEMO_EXO_ORG}`
        : `${first.toLowerCase()}.${last.toLowerCase()}@${DOMAIN}`,
      mail: guest
        ? `${first.toLowerCase()}@partner.example`
        : `${first.toLowerCase()}.${last.toLowerCase()}@${DOMAIN}`,
      accountEnabled: !disabled,
      userType: guest ? "Guest" : "Member",
      createdDateTime: created,
      onPremisesSyncEnabled: synced ? true : null,
      usageLocation: guest ? null : "DE",
      externalUserState: guest ? (i === 29 ? "PendingAcceptance" : "Accepted") : null,
      externalUserStateChangeDateTime: guest ? iso(-60) : null,
      assignedLicenses: licenses,
      // Group-based assignment for user 14 to exercise direct vs inherited handling.
      licenseAssignmentStates: licenses.map((l) => ({
        skuId: l.skuId,
        disabledPlans: [],
        assignedByGroup: i === 14 ? uuid(3, "9") : null,
        state: "Active",
        error: "None",
      })),
      signInActivity: {
        lastSuccessfulSignInDateTime: lastSuccess,
        lastSignInDateTime: lastSuccess ?? (i % 7 === 6 ? iso(-3) : null),
        lastNonInteractiveSignInDateTime: lastSuccess,
      },
    });
  }
  // A shared/service-style account and an emergency access account.
  users.push({
    id: uuid(101, "a"),
    displayName: "Reception Shared",
    userPrincipalName: `reception@${DOMAIN}`,
    mail: `reception@${DOMAIN}`,
    accountEnabled: true,
    userType: "Member",
    createdDateTime: iso(-900),
    onPremisesSyncEnabled: null,
    usageLocation: "DE",
    assignedLicenses: [{ skuId: SKUS.BP, disabledPlans: [] }],
    licenseAssignmentStates: [
      { skuId: SKUS.BP, disabledPlans: [], assignedByGroup: null, state: "Active", error: "None" },
    ],
    signInActivity: {
      lastSuccessfulSignInDateTime: iso(-200),
      lastSignInDateTime: iso(-200),
      lastNonInteractiveSignInDateTime: null,
    },
  });
  users.push({
    id: uuid(102, "a"),
    displayName: "Break Glass 01",
    userPrincipalName: `breakglass01@${DEMO_EXO_ORG}`,
    mail: null,
    accountEnabled: true,
    userType: "Member",
    createdDateTime: iso(-1000),
    onPremisesSyncEnabled: null,
    usageLocation: "DE",
    assignedLicenses: [],
    licenseAssignmentStates: [],
    signInActivity: {
      lastSuccessfulSignInDateTime: iso(-300),
      lastSignInDateTime: iso(-300),
      lastNonInteractiveSignInDateTime: null,
    },
  });

  const deletedUsers = [2, 9, 16, 27, 31].map((d, i) => ({
    id: uuid(200 + i, "b"),
    displayName: `Former Staff ${i + 1}`,
    userPrincipalName: `former${i + 1}@${DOMAIN}`,
    deletedDateTime: iso(-d),
    userType: "Member",
  }));

  const consumed = (sku: string) =>
    users.filter((u) => (u.assignedLicenses as { skuId: string }[]).some((l) => l.skuId === sku)).length;
  const skus = [
    {
      skuId: SKUS.E3,
      skuPartNumber: "SPE_E3",
      capabilityStatus: "Enabled",
      appliesTo: "User",
      consumedUnits: consumed(SKUS.E3),
      prepaidUnits: { enabled: 12, suspended: 0, warning: 0, lockedOut: 0 },
      servicePlans: [
        {
          servicePlanId: "eec0eb4f-6444-4f95-aba0-50c24d67f998",
          servicePlanName: "AAD_PREMIUM",
          provisioningStatus: "Success",
          appliesTo: "User",
        },
        {
          servicePlanId: "c1ec4a95-1f05-45b3-a911-aa3fa01094f5",
          servicePlanName: "INTUNE_A",
          provisioningStatus: "Success",
          appliesTo: "User",
        },
        {
          servicePlanId: "5dbe027f-2339-4123-9542-606e4d348a72",
          servicePlanName: "SHAREPOINTENTERPRISE",
          provisioningStatus: "Success",
          appliesTo: "User",
        },
      ],
    },
    {
      skuId: SKUS.BP,
      skuPartNumber: "SPB",
      capabilityStatus: "Enabled",
      appliesTo: "User",
      consumedUnits: consumed(SKUS.BP),
      prepaidUnits: { enabled: 20, suspended: 0, warning: 2, lockedOut: 0 },
      servicePlans: [
        {
          servicePlanId: "41781fb2-bc02-4b7c-bd55-b576c07bb09d",
          servicePlanName: "AAD_PREMIUM",
          provisioningStatus: "Success",
          appliesTo: "User",
        },
        {
          servicePlanId: "c1ec4a95-1f05-45b3-a911-aa3fa01094f5",
          servicePlanName: "INTUNE_A",
          provisioningStatus: "Success",
          appliesTo: "User",
        },
        {
          servicePlanId: "bfc1bbd9-981b-4f71-9b82-17c35fd0e2a4",
          servicePlanName: "MDE_SMB",
          provisioningStatus: "Success",
          appliesTo: "User",
        },
      ],
    },
    {
      skuId: SKUS.POWERBI,
      skuPartNumber: "POWER_BI_PRO",
      capabilityStatus: "Enabled",
      appliesTo: "User",
      consumedUnits: consumed(SKUS.POWERBI),
      prepaidUnits: { enabled: 2, suspended: 0, warning: 0, lockedOut: 0 },
      servicePlans: [],
    },
    {
      skuId: SKUS.TEAMS_ESS,
      skuPartNumber: "TEAMS_ESSENTIALS",
      capabilityStatus: "Suspended",
      appliesTo: "User",
      consumedUnits: 0,
      prepaidUnits: { enabled: 0, suspended: 5, warning: 0, lockedOut: 0 },
      servicePlans: [],
    },
  ];

  const groups = [
    {
      id: uuid(1, "9"),
      displayName: "Finance Team",
      groupTypes: ["Unified"],
      securityEnabled: false,
      mailEnabled: true,
      onPremisesSyncEnabled: null,
      isAssignableToRole: false,
      resourceProvisioningOptions: ["Team"],
      createdDateTime: iso(-700),
      renewedDateTime: iso(-30),
      mail: `finance@${DOMAIN}`,
      visibility: "Private",
      assignedLicenses: [],
    },
    {
      id: uuid(2, "9"),
      displayName: "Project Atlas",
      groupTypes: ["Unified"],
      securityEnabled: false,
      mailEnabled: true,
      onPremisesSyncEnabled: null,
      isAssignableToRole: false,
      resourceProvisioningOptions: ["Team"],
      createdDateTime: iso(-500),
      renewedDateTime: iso(-200),
      mail: `atlas@${DOMAIN}`,
      visibility: "Private",
      assignedLicenses: [],
    },
    {
      id: uuid(3, "9"),
      displayName: "License - Business Premium",
      groupTypes: [],
      securityEnabled: true,
      mailEnabled: false,
      onPremisesSyncEnabled: null,
      isAssignableToRole: false,
      resourceProvisioningOptions: [],
      createdDateTime: iso(-800),
      mail: null,
      visibility: null,
      assignedLicenses: [{ skuId: SKUS.BP }],
    },
    {
      id: uuid(4, "9"),
      displayName: "Intune - Windows Devices",
      groupTypes: ["DynamicMembership"],
      membershipRule: '(device.deviceOSType -eq "Windows")',
      membershipRuleProcessingState: "On",
      securityEnabled: true,
      mailEnabled: false,
      onPremisesSyncEnabled: null,
      isAssignableToRole: false,
      resourceProvisioningOptions: [],
      createdDateTime: iso(-600),
      mail: null,
      assignedLicenses: [],
    },
    {
      id: uuid(5, "9"),
      displayName: "Helpdesk Operators",
      groupTypes: [],
      securityEnabled: true,
      mailEnabled: false,
      onPremisesSyncEnabled: null,
      isAssignableToRole: true,
      resourceProvisioningOptions: [],
      createdDateTime: iso(-650),
      mail: null,
      assignedLicenses: [],
    },
    {
      id: uuid(6, "9"),
      displayName: "Legacy File Share Users",
      groupTypes: [],
      securityEnabled: true,
      mailEnabled: false,
      onPremisesSyncEnabled: true,
      isAssignableToRole: false,
      resourceProvisioningOptions: [],
      createdDateTime: iso(-1500),
      mail: null,
      assignedLicenses: [],
    },
    {
      id: uuid(7, "9"),
      displayName: "Marketing Ideas",
      groupTypes: ["Unified"],
      securityEnabled: false,
      mailEnabled: true,
      onPremisesSyncEnabled: null,
      isAssignableToRole: false,
      resourceProvisioningOptions: [],
      createdDateTime: iso(-300),
      mail: `ideas@${DOMAIN}`,
      visibility: "Public",
      assignedLicenses: [],
    },
    {
      id: uuid(8, "9"),
      displayName: "VPN Users",
      groupTypes: [],
      securityEnabled: true,
      mailEnabled: false,
      onPremisesSyncEnabled: null,
      isAssignableToRole: false,
      resourceProvisioningOptions: [],
      createdDateTime: iso(-420),
      mail: null,
      assignedLicenses: [],
    },
  ];
  const ids = users.map((u) => String(u.id));
  const groupMembers: Record<string, string[]> = {
    [uuid(1, "9")]: ids.slice(0, 6),
    [uuid(2, "9")]: ids.slice(4, 12),
    [uuid(3, "9")]: [ids[14]!],
    [uuid(4, "9")]: [],
    [uuid(5, "9")]: ids.slice(0, 2),
    [uuid(6, "9")]: ids.slice(3, 5),
    [uuid(7, "9")]: ids.slice(10, 14),
    [uuid(8, "9")]: ids.slice(6, 9),
  };
  const groupOwners: Record<string, string[]> = {
    [uuid(1, "9")]: [ids[0]!],
    [uuid(2, "9")]: [ids[4]!, ids[5]!],
    [uuid(3, "9")]: [ids[0]!],
    [uuid(5, "9")]: [ids[0]!],
    [uuid(7, "9")]: [],
    [uuid(8, "9")]: [ids[1]!],
  };

  const os = [
    "Windows",
    "Windows",
    "Windows",
    "macOS",
    "Windows",
    "iOS",
    "Android",
    "Windows",
    "macOS",
    "Windows",
    "Windows",
    "iOS",
  ];
  const compliance = [
    "compliant",
    "noncompliant",
    "compliant",
    "compliant",
    "unknown",
    "compliant",
    "inGracePeriod",
    "compliant",
    "noncompliant",
    "error",
    "compliant",
    "compliant",
  ];
  const devices = os.map((o, i) => ({
    id: uuid(i + 1, "c"),
    deviceName: `${o === "Windows" ? "WIN" : o === "macOS" ? "MAC" : o.toUpperCase()}-DEMO-${String(i + 1).padStart(3, "0")}`,
    operatingSystem: o,
    osVersion: o === "Windows" ? "10.0.26100.2314" : o === "macOS" ? "15.1" : "18.1",
    complianceState: compliance[i],
    lastSyncDateTime: iso(-(i % 9)),
    managementState: "managed",
    managedDeviceOwnerType: i % 4 === 0 ? "personal" : "company",
    userPrincipalName: String(users[i]!.userPrincipalName),
    userId: String(users[i]!.id),
    enrolledDateTime: iso(-300),
    model: o === "Windows" ? "Example Laptop 14" : o === "macOS" ? "Example Book" : "Example Phone",
    manufacturer: "Example Corp",
    deviceEnrollmentType: "windowsAzureADJoin",
  }));

  const cred = (kind: "secret" | "certificate", endOffsetDays: number, name: string) => ({
    keyId: uuid(Math.abs(endOffsetDays) + (kind === "secret" ? 500 : 900), "e"),
    displayName: name,
    startDateTime: iso(-365),
    endDateTime: iso(endOffsetDays),
    ...(kind === "certificate" ? { type: "AsymmetricX509Cert", usage: "Verify" } : { hint: "Ab1" }),
  });
  const apps = [
    {
      id: uuid(1, "f"),
      appId: uuid(1001, "f"),
      displayName: "HR Sync Connector",
      signInAudience: "AzureADMyOrg",
      createdDateTime: iso(-700),
      passwordCredentials: [cred("secret", 12, "prod")],
      keyCredentials: [],
    },
    {
      id: uuid(2, "f"),
      appId: uuid(1002, "f"),
      displayName: "Backup Agent",
      signInAudience: "AzureADMyOrg",
      createdDateTime: iso(-500),
      passwordCredentials: [],
      keyCredentials: [cred("certificate", 45, "backup-cert")],
    },
    {
      id: uuid(3, "f"),
      appId: uuid(1003, "f"),
      displayName: "Legacy Reporting",
      signInAudience: "AzureADMyOrg",
      createdDateTime: iso(-1200),
      passwordCredentials: [cred("secret", -20, "old")],
      keyCredentials: [],
    },
    {
      id: uuid(4, "f"),
      appId: uuid(1004, "f"),
      displayName: "Intranet Portal",
      signInAudience: "AzureADMyOrg",
      createdDateTime: iso(-400),
      passwordCredentials: [cred("secret", 80, "portal")],
      keyCredentials: [],
    },
    {
      id: uuid(5, "f"),
      appId: uuid(1005, "f"),
      displayName: "TenantOps Read (demo)",
      signInAudience: "AzureADMyOrg",
      createdDateTime: iso(-10),
      passwordCredentials: [],
      keyCredentials: [cred("certificate", 350, "tenantops-read")],
    },
  ];
  const appOwners: Record<string, number> = {
    [uuid(1, "f")]: 1,
    [uuid(2, "f")]: 2,
    [uuid(3, "f")]: 0,
    [uuid(4, "f")]: 1,
    [uuid(5, "f")]: 1,
  };
  const servicePrincipals = [
    ...apps.map((a) => ({
      id: a.id.replace(/^f/, "5"),
      appId: a.appId,
      displayName: a.displayName,
      accountEnabled: true,
      servicePrincipalType: "Application",
      passwordCredentials: [],
      keyCredentials: [],
      preferredSingleSignOnMode: null,
      preferredTokenSigningKeyEndDateTime: null,
      appOwnerOrganizationId: DEMO_TENANT_ID,
    })),
    {
      id: uuid(9, "5"),
      appId: uuid(1009, "5"),
      displayName: "Expense SaaS (SAML)",
      accountEnabled: true,
      servicePrincipalType: "Application",
      passwordCredentials: [],
      keyCredentials: [],
      preferredSingleSignOnMode: "saml",
      preferredTokenSigningKeyEndDateTime: iso(25),
      appOwnerOrganizationId: "00000000-0000-4000-8000-0000000000aa",
    },
  ];
  return {
    users,
    deletedUsers,
    skus,
    groups,
    groupMembers,
    groupOwners,
    devices,
    apps,
    servicePrincipals,
    syncRequests: {},
    eligibleRoles: [],
    appOwners,
  };
}

export function demoStaticResponses(state: DemoGraphState, now = new Date()): Record<string, unknown> {
  const t = now.getTime();
  const iso = (offsetDays: number) => new Date(t + offsetDays * DAY).toISOString();
  const users = state.users;
  return {
    healthOverviews: [
      "Exchange Online",
      "Microsoft Teams",
      "SharePoint Online",
      "Microsoft Intune",
      "Microsoft Entra",
    ].map((svc, i) => ({
      id: svc.replace(/\s/g, ""),
      service: svc,
      status: i === 1 ? "serviceDegradation" : "serviceOperational",
    })),
    issues: [
      {
        id: "TM000001",
        title: "Some users may see delays when joining meetings",
        service: "Microsoft Teams",
        status: "serviceDegradation",
        classification: "incident",
        startDateTime: iso(-1),
        lastModifiedDateTime: iso(0),
        impactDescription: "Synthetic demo incident.",
        feature: "Meetings",
      },
      {
        id: "EX000002",
        title: "Admins may see delayed message trace results",
        service: "Exchange Online",
        status: "investigating",
        classification: "advisory",
        startDateTime: iso(-2),
        lastModifiedDateTime: iso(-1),
        impactDescription: "Synthetic demo advisory.",
        feature: "Message trace",
      },
    ],
    registration: users
      .filter((u) => u.accountEnabled !== false)
      .map((u, i) => ({
        id: u.id,
        userPrincipalName: u.userPrincipalName,
        userDisplayName: u.displayName,
        isAdmin: i < 2 || u.displayName === "Break Glass 01",
        userType: String(u.userType).toLowerCase(),
        isMfaRegistered: i % 6 !== 5,
        isMfaCapable: i % 6 !== 5,
        isPasswordlessCapable: i % 4 === 0,
        isSsprRegistered: i % 3 === 0,
        methodsRegistered: i % 6 === 5 ? [] : ["microsoftAuthenticatorPush", "softwareOneTimePasscode"],
        lastUpdatedDateTime: iso(-1),
      })),
    conditionalAccess: [
      {
        id: "ca-1",
        displayName: "Require MFA for all users",
        state: "enabled",
        conditions: {
          users: {
            includeUsers: ["All"],
            excludeUsers: [String(users[users.length - 1]!.id)],
            includeGroups: [],
            excludeGroups: [],
          },
        },
        grantControls: { builtInControls: ["mfa"] },
        modifiedDateTime: iso(-90),
      },
      {
        id: "ca-2",
        displayName: "Block legacy authentication",
        state: "enabled",
        conditions: {
          users: { includeUsers: ["All"], excludeUsers: [], includeGroups: [], excludeGroups: [] },
        },
        grantControls: { builtInControls: ["block"] },
        modifiedDateTime: iso(-200),
      },
      {
        id: "ca-3",
        displayName: "Require compliant device (report-only)",
        state: "enabledForReportingButNotEnforced",
        conditions: {
          users: { includeUsers: [], excludeUsers: [], includeGroups: ["g"], excludeGroups: [] },
        },
        grantControls: { builtInControls: ["compliantDevice"] },
        modifiedDateTime: iso(-20),
      },
    ],
    securityDefaults: { isEnabled: false },
    signIns: Array.from({ length: 14 }, (_, i) => ({
      id: uuid(i + 1, "51"),
      createdDateTime: iso(-(i % 6) - 0.1),
      userId: users[i % 8]!.id,
      userPrincipalName: users[i % 8]!.userPrincipalName,
      appId: state.apps[i % 3]!.appId,
      appDisplayName: i % 2 ? "Office 365 Exchange Online" : String(state.apps[i % 3]!.displayName),
      resourceDisplayName: "Microsoft Graph",
      status: {
        errorCode: i % 3 === 0 ? 50126 : i % 3 === 1 ? 50074 : 53003,
        failureReason:
          i % 3 === 0
            ? "Invalid username or password."
            : i % 3 === 1
              ? "Strong authentication is required."
              : "Access has been blocked by Conditional Access policies.",
      },
      conditionalAccessStatus: i % 3 === 2 ? "failure" : "notApplied",
      clientAppUsed: "Browser",
      isInteractive: true,
      ipAddress: `192.0.2.${10 + i}`,
      riskLevelDuringSignIn: "none",
    })),
    roleDefinitions: [
      {
        id: "62e90394-69f5-4237-9190-012177145e10",
        displayName: "Global Administrator",
        templateId: "62e90394-69f5-4237-9190-012177145e10",
        isBuiltIn: true,
      },
      {
        id: "fe930be7-5e62-47db-91af-98c3a49a38b1",
        displayName: "User Administrator",
        templateId: "fe930be7-5e62-47db-91af-98c3a49a38b1",
        isBuiltIn: true,
      },
    ],
    roleAssignments: [
      {
        id: "ra-1",
        roleDefinitionId: "62e90394-69f5-4237-9190-012177145e10",
        principalId: users[0]!.id,
        directoryScopeId: "/",
        principal: {
          "@odata.type": "#microsoft.graph.user",
          displayName: users[0]!.displayName,
          userPrincipalName: users[0]!.userPrincipalName,
          accountEnabled: true,
        },
      },
      {
        id: "ra-2",
        roleDefinitionId: "62e90394-69f5-4237-9190-012177145e10",
        principalId: users[users.length - 1]!.id,
        directoryScopeId: "/",
        principal: {
          "@odata.type": "#microsoft.graph.user",
          displayName: users[users.length - 1]!.displayName,
          userPrincipalName: users[users.length - 1]!.userPrincipalName,
          accountEnabled: true,
        },
      },
      {
        id: "ra-3",
        roleDefinitionId: "fe930be7-5e62-47db-91af-98c3a49a38b1",
        principalId: users[1]!.id,
        directoryScopeId: "/",
        principal: {
          "@odata.type": "#microsoft.graph.user",
          displayName: users[1]!.displayName,
          userPrincipalName: users[1]!.userPrincipalName,
          accountEnabled: true,
        },
      },
    ],
    alerts: [
      {
        id: "da-1",
        title: "Suspicious inbox forwarding rule",
        severity: "high",
        status: "new",
        category: "Exfiltration",
        serviceSource: "microsoftDefenderForOffice365",
        detectionSource: "microsoftDefenderForOffice365",
        createdDateTime: iso(-1),
        lastUpdateDateTime: iso(-1),
        incidentId: "di-1",
        alertWebUrl: "https://security.microsoft.com/alerts/da-1",
        classification: null,
        determination: null,
        evidence: [
          { "@odata.type": "#microsoft.graph.security.mailboxEvidence" },
          { "@odata.type": "#microsoft.graph.security.userEvidence" },
        ],
      },
      {
        id: "da-2",
        title: "Multiple failed sign-in attempts",
        severity: "medium",
        status: "inProgress",
        category: "CredentialAccess",
        serviceSource: "microsoftDefenderForIdentity",
        detectionSource: "microsoftDefenderForIdentity",
        createdDateTime: iso(-3),
        lastUpdateDateTime: iso(-2),
        incidentId: "di-2",
        alertWebUrl: "https://security.microsoft.com/alerts/da-2",
        classification: null,
        determination: null,
        evidence: [{ "@odata.type": "#microsoft.graph.security.userEvidence" }],
      },
      {
        id: "da-3",
        title: "Malware detected on endpoint",
        severity: "high",
        status: "new",
        category: "Malware",
        serviceSource: "microsoftDefenderForEndpoint",
        detectionSource: "antivirus",
        createdDateTime: iso(-0.5),
        lastUpdateDateTime: iso(-0.5),
        incidentId: "di-1",
        alertWebUrl: "https://security.microsoft.com/alerts/da-3",
        classification: null,
        determination: null,
        evidence: [
          { "@odata.type": "#microsoft.graph.security.deviceEvidence" },
          { "@odata.type": "#microsoft.graph.security.fileEvidence" },
        ],
      },
    ],
    incidents: [
      {
        id: "di-1",
        displayName: "Multi-stage incident involving initial access and malware",
        severity: "high",
        status: "active",
        classification: null,
        determination: null,
        createdDateTime: iso(-1),
        lastUpdateDateTime: iso(-0.5),
        incidentWebUrl: "https://security.microsoft.com/incidents/di-1",
      },
      {
        id: "di-2",
        displayName: "Password spray on one account",
        severity: "medium",
        status: "inProgress",
        classification: null,
        determination: null,
        createdDateTime: iso(-3),
        lastUpdateDateTime: iso(-2),
        incidentWebUrl: "https://security.microsoft.com/incidents/di-2",
      },
    ],
    sites: DEMO_SITES.map((s, i) => ({
      id: `${DEMO_SP_HOST},${uuid(i + 1, "5e")},${uuid(i + 50, "5e")}`,
      webUrl: `https://${DEMO_SP_HOST}${s.path}`,
      displayName: s.title,
      createdDateTime: iso(-800 + i * 30),
      lastModifiedDateTime: iso(-(i * 9)),
      isPersonalSite: false,
      sharepointIds: {
        siteId: uuid(i + 1, "5e"),
        webId: uuid(i + 50, "5e"),
        siteUrl: `https://${DEMO_SP_HOST}${s.path}`,
      },
    })),
    activationsCsv: [
      "Report Refresh Date,User Principal Name,Display Name,Product Type,Last Activated Date,Windows,Mac,Windows 10 Mobile,iOS,Android,Activated On Shared Computer",
      ...users
        .slice(0, 22)
        .map(
          (u, i) =>
            `${iso(-1).slice(0, 10)},${u.userPrincipalName},${u.displayName},MICROSOFT 365 APPS FOR ENTERPRISE,${iso(-(i * 5)).slice(0, 10)},${i % 4 === 3 ? 0 : 1 + (i % 2)},${i % 4 === 3 ? 1 : 0},0,${i % 3 === 0 ? 1 : 0},0,False`,
        ),
    ].join("\n"),
    siteUsageCsv: [
      "Report Refresh Date,Site Id,Site URL,Owner Display Name,Is Deleted,Last Activity Date,File Count,Active File Count,Storage Used (Byte),Storage Allocated (Byte),Root Web Template,Owner Principal Name,Report Period",
      ...DEMO_SITES.map(
        (s, i) =>
          `${iso(-1).slice(0, 10)},${uuid(i + 1, "5e")},https://${DEMO_SP_HOST}${s.path},Owner ${i},False,${iso(-(i * 9)).slice(0, 10)},${1000 + i * 731},${100 + i * 17},${Math.round(s.usedMB * 1048576)},${Math.round(s.quotaMB * 1048576)},${s.template},owner${i}@${DOMAIN},7`,
      ),
    ].join("\n"),
    teamsCsv: [
      "Report Refresh Date,Team Id,Team Name,Team Type,Last Activity Date,Report Period,Active Users,Is Deleted",
      `${iso(-1).slice(0, 10)},${uuid(1, "9")},Finance Team,Private,${iso(-2).slice(0, 10)},30,6,False`,
      `${iso(-1).slice(0, 10)},${uuid(2, "9")},Project Atlas,Private,${iso(-95).slice(0, 10)},30,0,False`,
    ].join("\n"),
  };
}

export const DEMO_SITES = [
  {
    path: "",
    title: "Communication site",
    template: "SITEPAGEPUBLISHING#0",
    usedMB: 2_400,
    quotaMB: 26_214_400,
  },
  {
    path: "/sites/Finance",
    title: "Finance Team",
    template: "GROUP#0",
    usedMB: 61_200,
    quotaMB: 66_560,
    groupId: uuid(1, "9"),
  },
  {
    path: "/sites/ProjectAtlas",
    title: "Project Atlas",
    template: "GROUP#0",
    usedMB: 12_800,
    quotaMB: 102_400,
    groupId: uuid(2, "9"),
  },
  {
    path: "/sites/ProjectAtlas-Design",
    title: "Project Atlas - Design (private channel)",
    template: "TEAMCHANNEL#1",
    usedMB: 3_100,
    quotaMB: 102_400,
  },
  { path: "/sites/Archive2019", title: "Archive 2019", template: "STS#3", usedMB: 98_000, quotaMB: 102_400 },
  { path: "/sites/IT", title: "IT Operations", template: "STS#3", usedMB: 4_000, quotaMB: 51_200 },
  { path: "/sites/Legal", title: "Legal", template: "STS#3", usedMB: 22_000, quotaMB: 51_200 },
];

/** Synthetic Purview policy that targets one Microsoft 365 group location (by group mail). */
export const DEMO_GROUP_POLICY = { name: "Project Atlas group 2y (synthetic)", groupMail: `atlas@${DOMAIN}` };
