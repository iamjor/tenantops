import { randomUUID } from "node:crypto";

/**
 * Minimal Microsoft Graph client.
 *
 * - Reads retry on 429/503/504 and network errors, honouring Retry-After, otherwise jittered
 *   exponential backoff. Bounded attempts. A throttle wait applies to every read of the same
 *   client (shared gate), so concurrent requests pause together instead of retrying in a storm.
 *   A Retry-After longer than the inline limit or past the caller's deadline is never shortened:
 *   the read fails with GraphDeferredError so the caller can continue later.
 * - Mutations are retried only on 429 (request was throttled and not processed). Any other
 *   transport failure or 5xx is reported as "uncertain" and must be reconciled by a read; it is
 *   never blindly replayed.
 * - @odata.nextLink pagination is restricted to the Graph host to prevent following hostile links.
 * - Every request carries a client-request-id correlation header and the caller's AbortSignal.
 */

export const GRAPH_ROOT = "https://graph.microsoft.com/v1.0";
const GRAPH_ORIGIN = "https://graph.microsoft.com";

export type GraphRequest = {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  url: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
};

export type GraphResponse = { status: number; headers: Headers; body: unknown; text: string };

/** Transport abstraction: live HTTPS with an app-only token, or synthetic fixtures (demo/tests). */
export interface GraphTransport {
  readonly kind: "live" | "fixture";
  send(req: GraphRequest): Promise<GraphResponse>;
  /** Application permissions granted in the current access token (from its `roles` claim). */
  grantedRoles(): Promise<string[]>;
}

export class GraphError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly safeMessage: string,
    readonly retryAfterMs?: number,
  ) {
    super(`Graph ${status} ${code}`);
  }
}

/**
 * A read was throttled and the server-requested wait ends after the caller's deadline (or exceeds
 * the inline wait limit). Nothing was retried early; `waitMs` is the remaining wait.
 */
export class GraphDeferredError extends GraphError {
  constructor(
    status: number,
    readonly waitMs: number,
  ) {
    super(status, "retry_after_beyond_budget", "Throttled; retry not yet permitted", waitMs);
  }
}

export class GraphUncertainError extends Error {
  constructor(override readonly cause: unknown) {
    super("Mutation outcome uncertain");
  }
}

export type GraphClientOptions = {
  correlationId?: string;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Clock for throttle gates and deadlines (tests inject a fake clock). */
  now?: () => number;
  /** Longest server-requested wait a read sleeps through inline (default 300 s). */
  maxInlineWaitMs?: number;
  onThrottle?: (info: { status: number; waitMs: number; attempt: number }) => void;
};

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(signal.reason ?? new Error("aborted"));
      },
      { once: true },
    );
  });

/** Retry-After in milliseconds (seconds or HTTP date). Not shortened; bounded only to 24 hours. */
export function parseRetryAfter(h: string | null): number | undefined {
  if (!h) return undefined;
  const secs = Number(h);
  if (Number.isFinite(secs)) return Math.min(Math.max(secs, 0), 86_400) * 1000;
  const date = Date.parse(h);
  return Number.isFinite(date) ? Math.min(Math.max(date - Date.now(), 0), 86_400_000) : undefined;
}

const MUTATION_MAX_WAIT_MS = 300_000;

function errorFrom(res: GraphResponse): GraphError {
  const b = res.body as
    { error?: { code?: string; message?: string; innerError?: { code?: string } } } | undefined;
  const code = String(b?.error?.code ?? `http_${res.status}`).slice(0, 120);
  // The message is kept internally for classification only and is never shown verbatim to users.
  const msg = String(b?.error?.message ?? "").slice(0, 300);
  return new GraphError(res.status, code, msg, parseRetryAfter(res.headers.get("retry-after")));
}

export function resolveGraphUrl(pathOrUrl: string): string {
  if (pathOrUrl.startsWith("https://")) {
    const u = new URL(pathOrUrl);
    if (u.origin !== GRAPH_ORIGIN)
      throw new GraphError(0, "untrusted_next_link", "Pagination link outside Microsoft Graph");
    return u.href;
  }
  if (!pathOrUrl.startsWith("/")) throw new GraphError(0, "invalid_path", "Relative Graph path required");
  return GRAPH_ROOT + pathOrUrl;
}

export class GraphClient {
  readonly correlationId: string;
  private readonly o: Required<Omit<GraphClientOptions, "signal" | "onThrottle" | "correlationId">> &
    Pick<GraphClientOptions, "signal" | "onThrottle">;
  /** Shared throttle gate: no read of this client starts before this time. */
  private pausedUntil = 0;

  constructor(
    readonly transport: GraphTransport,
    opts: GraphClientOptions = {},
  ) {
    this.correlationId = opts.correlationId ?? randomUUID();
    this.o = {
      maxRetries: opts.maxRetries ?? 5,
      baseDelayMs: opts.baseDelayMs ?? 1000,
      maxDelayMs: opts.maxDelayMs ?? 30_000,
      sleep: opts.sleep ?? defaultSleep,
      now: opts.now ?? Date.now,
      maxInlineWaitMs: opts.maxInlineWaitMs ?? 300_000,
      signal: opts.signal,
      onThrottle: opts.onThrottle,
    };
  }

  private backoff(attempt: number): number {
    const exp = Math.min(this.o.maxDelayMs, this.o.baseDelayMs * 2 ** attempt);
    return Math.round(exp / 2 + Math.random() * (exp / 2));
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return { "client-request-id": this.correlationId, "return-client-request-id": "true", ...extra };
  }

  now(): number {
    return this.o.now();
  }

  /** Waits for the shared gate, or defers when the wait would end after the deadline. */
  private async waitFor(waitMs: number, status: number, deadlineAt?: number): Promise<void> {
    if (waitMs <= 0) return;
    if (waitMs > this.o.maxInlineWaitMs || (deadlineAt !== undefined && this.now() + waitMs > deadlineAt))
      throw new GraphDeferredError(status, waitMs);
    await this.o.sleep(waitMs, this.o.signal);
  }

  /**
   * Safe read with retries. Throws GraphError for definitive failures and GraphDeferredError when
   * a required throttle wait would end after `opts.deadlineAt`.
   */
  async get<T = unknown>(
    pathOrUrl: string,
    headers?: Record<string, string>,
    opts: { deadlineAt?: number } = {},
  ): Promise<T> {
    const url = resolveGraphUrl(pathOrUrl);
    let throttledStatus = 429;
    for (let attempt = 0; ; attempt++) {
      this.o.signal?.throwIfAborted();
      // One wait per attempt: the shared gate covers this request's own Retry-After and waits
      // started by concurrent reads of the same client.
      await this.waitFor(this.pausedUntil - this.now(), throttledStatus, opts.deadlineAt);
      let res: GraphResponse;
      try {
        res = await this.transport.send({
          method: "GET",
          url,
          headers: this.headers(headers),
          signal: this.o.signal,
        });
      } catch (e) {
        if (this.o.signal?.aborted) throw e;
        if (attempt >= this.o.maxRetries)
          throw new GraphError(0, "network_error", "Network failure contacting Microsoft Graph");
        await this.o.sleep(this.backoff(attempt), this.o.signal);
        continue;
      }
      if (res.status >= 200 && res.status < 300) return (res.body ?? res.text) as T;
      if (res.status === 429 || res.status === 503 || res.status === 504) {
        const wait = parseRetryAfter(res.headers.get("retry-after")) ?? this.backoff(attempt);
        // Every read of this client respects the wait, including after the last attempt.
        this.pausedUntil = Math.max(this.pausedUntil, this.now() + wait);
        if (attempt < this.o.maxRetries) {
          this.o.onThrottle?.({ status: res.status, waitMs: wait, attempt });
          throttledStatus = res.status;
          continue;
        }
      }
      throw errorFrom(res);
    }
  }

  /** Iterates collection pages following @odata.nextLink. `start` allows resuming from a checkpoint. */
  async *pages<T = Record<string, unknown>>(
    path: string,
    opts: { start?: string; headers?: Record<string, string>; maxPages?: number; deadlineAt?: number } = {},
  ): AsyncGenerator<{ items: T[]; nextLink: string | null }> {
    let next: string | null = opts.start ?? path;
    let n = 0;
    while (next) {
      if (opts.maxPages && n >= opts.maxPages) return;
      const body: { value?: T[]; "@odata.nextLink"?: string } = await this.get(next, opts.headers, {
        deadlineAt: opts.deadlineAt,
      });
      next = body["@odata.nextLink"] ?? null;
      if (next) resolveGraphUrl(next); // validates origin before it is persisted as a checkpoint
      n++;
      yield { items: Array.isArray(body.value) ? body.value : [], nextLink: next };
    }
  }

  /**
   * Mutation. Returns the response body for 2xx. Throws GraphError for definitive 4xx responses
   * (the request was rejected, nothing changed) and GraphUncertainError when the outcome is unknown.
   */
  async mutate<T = unknown>(
    method: "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: T }> {
    const url = resolveGraphUrl(path);
    for (let attempt = 0; ; attempt++) {
      this.o.signal?.throwIfAborted();
      let res: GraphResponse;
      try {
        res = await this.transport.send({
          method,
          url,
          body,
          headers: this.headers({ "Content-Type": "application/json" }),
          signal: this.o.signal,
        });
      } catch (e) {
        throw new GraphUncertainError(e);
      }
      if (res.status >= 200 && res.status < 300) return { status: res.status, body: res.body as T };
      if (res.status === 429 && attempt < Math.min(this.o.maxRetries, 3)) {
        const wait = Math.min(
          parseRetryAfter(res.headers.get("retry-after")) ?? this.backoff(attempt),
          MUTATION_MAX_WAIT_MS,
        );
        this.o.onThrottle?.({ status: 429, waitMs: wait, attempt });
        await this.o.sleep(wait, this.o.signal);
        continue;
      }
      // 5xx, 429 after retries and 408 (request timeout) do not prove the change was rejected.
      if (res.status >= 500 || res.status === 429 || res.status === 408)
        throw new GraphUncertainError(errorFrom(res));
      throw errorFrom(res);
    }
  }
}

// ------------------------------------------------------------------------------------------
// CSV (Microsoft 365 usage reports)
// ------------------------------------------------------------------------------------------

/** RFC 4180 CSV parser with a row cap. Strips a UTF-8 BOM. */
export function parseCsv(text: string, maxRows = 200_000): Record<string, string>[] {
  const src = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      if (rows.length > maxRows) break;
    } else field += ch;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.length > 0)) rows.push(row);
  }
  const [header, ...data] = rows;
  if (!header) return [];
  return data.slice(0, maxRows).map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), r[i] ?? ""])));
}
