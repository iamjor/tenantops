import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { z, type ZodType } from "zod";
import { config } from "../config";
import { DomainError } from "../errors";
import { log } from "../log";
import { loadSession, sessionCookieName, type SessionRow, type UserRow } from "../auth/sessions";
import type { Actor } from "../rbac/access";
import { clientIpFrom } from "./context";
import type { RequestMeta } from "../auth/service";

const DEFAULT_MAX_BODY = 64 * 1024;

export type ApiContext<B> = {
  req: NextRequest;
  body: B;
  meta: RequestMeta;
  correlationId: string;
  // Present when auth is "user" or "any-session".
  actor: Extract<Actor, { kind: "user" }>;
  rawSession: { session: SessionRow; user: UserRow } | null;
  /** Reads a dynamic route segment (Next 16 async params). */
  param: (name: string) => Promise<string>;
};

type Options<S extends ZodType | undefined> = {
  /** "user": fully authenticated session. "pending": any session including pending MFA/enrollment. "none": public. */
  auth: "user" | "pending" | "none";
  body?: S;
  maxBody?: number;
};

/** Same-origin check for state-changing requests (CSRF defence alongside SameSite cookies). */
export function isSameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  const expected = config().baseOrigin;
  if (origin) return origin === expected;
  // Browsers send Origin on cross-site POST; absence on unsafe methods is treated as untrusted
  // unless Sec-Fetch-Site confirms same-origin.
  return req.headers.get("sec-fetch-site") === "same-origin";
}

async function readJson(req: Request, max: number): Promise<unknown> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > max) throw new DomainError("payload_too_large");
  const ct = req.headers.get("content-type") ?? "";
  if (!ct.toLowerCase().startsWith("application/json")) throw new DomainError("bad_request", "json_required");
  const reader = req.body?.getReader();
  if (!reader) return {};
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new DomainError("payload_too_large");
    }
    chunks.push(value);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new DomainError("bad_request", "invalid_json");
  }
}

export function errorResponse(e: unknown, correlationId: string): NextResponse {
  if (e instanceof DomainError) {
    const headers: Record<string, string> = { "Cache-Control": "no-store" };
    if (e.code === "rate_limited" && typeof e.details?.retryAfterSeconds === "number")
      headers["Retry-After"] = String(e.details.retryAfterSeconds);
    return NextResponse.json(
      {
        error: { code: e.code, reason: e.details?.reason ?? e.message, details: e.details ?? {} },
        correlationId,
      },
      { status: e.status, headers },
    );
  }
  if (e instanceof z.ZodError) {
    return NextResponse.json(
      {
        error: {
          code: "validation_failed",
          reason: "validation_failed",
          details: { issues: e.issues.slice(0, 20).map((i) => ({ path: i.path.join("."), code: i.code })) },
        },
        correlationId,
      },
      { status: 422, headers: { "Cache-Control": "no-store" } },
    );
  }
  log("error", "unhandled_api_error", {
    correlationId,
    error: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
  });
  return NextResponse.json(
    { error: { code: "internal", reason: "internal" }, correlationId },
    { status: 500, headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * Wraps a route handler with origin validation, bounded JSON parsing, schema validation,
 * session resolution and safe error mapping. Responses are never cacheable.
 */
export function api<S extends ZodType | undefined = undefined>(
  opts: Options<S>,
  fn: (ctx: ApiContext<S extends ZodType ? z.infer<S> : undefined>) => Promise<unknown>,
) {
  return async (req: NextRequest, routeCtx?: unknown): Promise<Response> => {
    const correlationId = randomUUID();
    try {
      const unsafe = !["GET", "HEAD", "OPTIONS"].includes(req.method);
      if (unsafe && !isSameOrigin(req))
        throw new DomainError("forbidden", "cross_origin", { reason: "cross_origin" });
      let rawSession: { session: SessionRow; user: UserRow } | null = null;
      if (opts.auth !== "none") {
        rawSession = await loadSession(req.cookies.get(sessionCookieName())?.value);
        if (!rawSession) throw new DomainError("unauthenticated");
        if (opts.auth === "user" && rawSession.session.state !== "active") {
          throw new DomainError(
            rawSession.session.state === "pending_mfa" ? "mfa_required" : "mfa_enrollment_required",
          );
        }
      }
      let body: unknown = undefined;
      if (opts.body) {
        const raw = unsafe
          ? await readJson(req, opts.maxBody ?? DEFAULT_MAX_BODY)
          : Object.fromEntries(req.nextUrl.searchParams);
        body = opts.body.parse(raw);
      }
      const meta: RequestMeta = { ip: clientIpFrom(req.headers), userAgent: req.headers.get("user-agent") };
      const actor = rawSession
        ? ({ kind: "user", user: rawSession.user, session: rawSession.session } as const)
        : (undefined as never);
      const param = (name: string) => routeParam(routeCtx, name);
      const result = await fn({ req, body: body as never, meta, correlationId, actor, rawSession, param });
      if (result instanceof Response) {
        result.headers.set("Cache-Control", "no-store");
        return result;
      }
      return NextResponse.json(result ?? { ok: true }, { headers: { "Cache-Control": "no-store" } });
    } catch (e) {
      return errorResponse(e, correlationId);
    }
  };
}

/** Route params helper for Next 16 async params. */
export async function routeParam(ctx: unknown, name: string): Promise<string> {
  const p = (await (ctx as { params: Promise<Record<string, string>> }).params)[name];
  if (!p || p.length > 100) throw new DomainError("not_found");
  return p;
}
