// Test helper: loads the real TenantOps configuration from this process's environment and prints
// only non-secret facts about it (host and port of the database URL, which integrations are on).
import { loadConfig, ssoConfigured } from "../../src/server/config";

const c = loadConfig();
const db = new URL(c.databaseUrl);
console.log(
  JSON.stringify({
    dbHost: db.hostname,
    dbPort: db.port,
    sso: ssoConfigured(c),
    smtp: Boolean(c.smtpUrl),
    envKeys: Object.keys(process.env).sort(),
  }),
);
