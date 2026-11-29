"use client";

export type ApiError = {
  code: string;
  reason: string;
  details?: Record<string, unknown>;
  correlationId?: string;
};
export type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number; error: ApiError };

/** Same-origin JSON API call. Session cookies are HttpOnly; nothing is stored in localStorage. */
export async function api<T = unknown>(
  path: string,
  opts: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
      headers:
        opts.body === undefined
          ? { Accept: "application/json" }
          : { "Content-Type": "application/json", Accept: "application/json" },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      credentials: "same-origin",
      cache: "no-store",
      signal: opts.signal,
    });
  } catch {
    return { ok: false, status: 0, error: { code: "network", reason: "offline" } };
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (res.ok) return { ok: true, data: json as T };
  const err = (json as { error?: ApiError; correlationId?: string } | null)?.error ?? {
    code: "internal",
    reason: "internal",
  };
  if (res.status === 401 && typeof window !== "undefined" && !path.startsWith("/api/auth/")) {
    window.location.assign(
      new URL(`/login?expired=1&next=${encodeURIComponent(window.location.pathname)}`, window.location.origin)
        .href,
    );
  }
  return {
    ok: false,
    status: res.status,
    error: { ...err, correlationId: (json as { correlationId?: string } | null)?.correlationId },
  };
}

export function query(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  const s = sp.toString();
  return s ? `?${s}` : "";
}
