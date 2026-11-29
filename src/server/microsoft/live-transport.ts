import type { GraphRequest, GraphResponse, GraphTransport } from "./graph";
import { acquireGraphToken, rolesFromAccessToken, type AppCredential } from "./credentials";

const REQUEST_TIMEOUT_MS = 60_000;
// Report downloads redirect to pre-authenticated Microsoft storage URLs.
const REPORT_REDIRECT_HOSTS = [
  /\.microsoft\.com$/i,
  /\.office\.com$/i,
  /\.office\.net$/i,
  /\.microsoftonline\.com$/i,
];

async function toResponse(res: Response): Promise<GraphResponse> {
  const text = await res.text();
  let body: unknown = undefined;
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("json") && text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
  }
  return { status: res.status, headers: res.headers, body, text };
}

/** Test seams: an HTTP implementation and a token provider (production uses fetch and MSAL). */
export type LiveTransportDeps = {
  fetch?: typeof fetch;
  token?: (cred: AppCredential) => Promise<string>;
};

/** Live HTTPS transport using an app-only certificate credential. Never used in demo workspaces. */
export class LiveGraphTransport implements GraphTransport {
  readonly kind = "live" as const;
  private readonly fetchImpl: typeof fetch;
  private readonly token: (cred: AppCredential) => Promise<string>;
  constructor(
    private readonly cred: AppCredential,
    deps: LiveTransportDeps = {},
  ) {
    this.fetchImpl = deps.fetch ?? fetch;
    this.token = deps.token ?? acquireGraphToken;
  }

  async grantedRoles(): Promise<string[]> {
    return rolesFromAccessToken(await this.token(this.cred));
  }

  async send(req: GraphRequest): Promise<GraphResponse> {
    const token = await this.token(this.cred);
    const signal = req.signal
      ? AbortSignal.any([req.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
      : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    // Accept defaults to JSON; a caller can ask for another type (for example text/plain for $count).
    const res = await this.fetchImpl(req.url, {
      method: req.method,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...req.headers },
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
      redirect: "manual",
      signal,
    });
    if (req.method === "GET" && (res.status === 302 || res.status === 301 || res.status === 307)) {
      const loc = res.headers.get("location");
      if (!loc) return toResponse(res);
      const target = new URL(loc);
      if (target.protocol !== "https:" || !REPORT_REDIRECT_HOSTS.some((r) => r.test(target.hostname))) {
        return {
          status: 502,
          headers: new Headers(),
          body: { error: { code: "untrusted_redirect" } },
          text: "",
        };
      }
      // Pre-signed download: do not forward the bearer token.
      return toResponse(await this.fetchImpl(target, { redirect: "error", signal }));
    }
    return toResponse(res);
  }
}
