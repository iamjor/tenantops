import { GraphClient, type GraphClientOptions, type GraphTransport } from "./graph";
import { LiveGraphTransport } from "./live-transport";
import { LivePowerShellRunner, type PowerShellRunner } from "../powershell/runner";
import { FixtureGraphTransport } from "../demo/fixture-transport";
import { DemoPowerShellRunner } from "../demo/demo-powershell";
import type { ConnectionRow } from "../workspace/service";

export type ClientPurpose = "read" | "write";

export type TenantClients = {
  mode: "demo" | "live";
  graph: GraphClient | null;
  transport: GraphTransport | null;
  ps: PowerShellRunner | null;
  psConnection: Record<string, unknown> | null;
  /**
   * Optional, separate connection for privileged tenant-admin storage reads. Null unless that
   * credential is configured; never derived from the read or write credential.
   */
  psAdminStorageConnection?: Record<string, unknown> | null;
  missing: string[];
};

// Demo fixtures share one transport per connection so reads observe the same synthetic state as writes.
const demoTransports = new Map<string, FixtureGraphTransport>();

/**
 * Test-only fault injection. Decorators wrap the PowerShell runner and Graph transport handed to
 * handlers so tests can drop responses, kill processes or fail reads at exact boundaries and count
 * remote calls. Ignored unless NODE_ENV is "test".
 */
type RunnerDecorator = (base: PowerShellRunner, purpose: ClientPurpose) => PowerShellRunner;
type TransportDecorator = (base: GraphTransport, purpose: ClientPurpose) => GraphTransport;
let runnerDecorator: RunnerDecorator | null = null;
let transportDecorator: TransportDecorator | null = null;

export function setClientDecoratorsForTests(d: {
  runner?: RunnerDecorator | null;
  transport?: TransportDecorator | null;
}) {
  if (process.env.NODE_ENV !== "test") throw new Error("test hook outside tests");
  if (d.runner !== undefined) runnerDecorator = d.runner;
  if (d.transport !== undefined) transportDecorator = d.transport;
}

function decorate(c: TenantClients, purpose: ClientPurpose, opts: GraphClientOptions): TenantClients {
  if (process.env.NODE_ENV !== "test" || (!runnerDecorator && !transportDecorator)) return c;
  const transport =
    c.transport && transportDecorator ? transportDecorator(c.transport, purpose) : c.transport;
  return {
    ...c,
    transport,
    graph:
      transport && transport !== c.transport
        ? new GraphClient(transport, { ...opts, baseDelayMs: 10, maxDelayMs: 50 })
        : c.graph,
    ps: c.ps && runnerDecorator ? runnerDecorator(c.ps, purpose) : c.ps,
  };
}

/**
 * Builds Microsoft clients for a connection. Demo workspaces always get the synthetic fixture
 * back end; live workspaces always get real credentials and never fall back to fixtures when
 * something fails. Read and write use separate app registrations/certificates.
 */
export async function tenantClients(
  connection: ConnectionRow,
  mode: "demo" | "live",
  purpose: ClientPurpose,
  opts: GraphClientOptions = {},
): Promise<TenantClients> {
  if (mode === "demo") {
    const key = `demo:graph:${connection.id}`;
    let transport = demoTransports.get(key);
    if (!transport) {
      transport = await FixtureGraphTransport.create({ persistKey: key });
      demoTransports.set(key, transport);
    }
    return decorate(
      {
        mode,
        transport,
        graph: new GraphClient(transport, { ...opts, baseDelayMs: 10, maxDelayMs: 50 }),
        ps: new DemoPowerShellRunner(`demo:sp:${connection.id}`),
        psConnection: { demo: true, sharepointHost: connection.sharepointHost },
        psAdminStorageConnection: { demo: true, sharepointHost: connection.sharepointHost },
        missing: [],
      },
      purpose,
      opts,
    );
  }
  const clientId = purpose === "read" ? connection.readClientId : connection.writeClientId;
  const certRef = purpose === "read" ? connection.readCertRef : connection.writeCertRef;
  const missing: string[] = [];
  if (!connection.tenantId) missing.push("tenantId");
  if (!clientId) missing.push(`${purpose}ClientId`);
  if (!certRef) missing.push(`${purpose}CertRef`);
  if (purpose === "write" && !connection.writesEnabled) missing.push("writesEnabled");
  if (missing.length) return { mode, transport: null, graph: null, ps: null, psConnection: null, missing };
  const transport = new LiveGraphTransport({
    tenantId: connection.tenantId!,
    clientId: clientId!,
    certRef: certRef!,
  });
  return {
    mode,
    transport,
    graph: new GraphClient(transport, opts),
    ps: new LivePowerShellRunner(),
    // Paths only; the scripts read certificate files from the mounted secret directory.
    psConnection: {
      tenantId: connection.tenantId,
      clientId,
      certPath: certRef,
      sharepointHost: connection.sharepointHost,
      organization: connection.exchangeOrganization,
    },
    psAdminStorageConnection:
      purpose === "read" && connection.adminStorageClientId && connection.adminStorageCertRef
        ? {
            tenantId: connection.tenantId,
            clientId: connection.adminStorageClientId,
            certPath: connection.adminStorageCertRef,
            sharepointHost: connection.sharepointHost,
            organization: connection.exchangeOrganization,
          }
        : null,
    missing: [],
  };
}
