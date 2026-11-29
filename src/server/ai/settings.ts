import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../db/client";
import { config } from "../config";
import { DomainError, notFound } from "../errors";
import { audit } from "../audit/audit";
import { decrypt, encrypt } from "../crypto/keyring";
import { requirePrivileged, requireWorkspaceCap, type Actor } from "../rbac/access";
import { resolveEndpoint } from "./endpoints";
import { createAdapter, type AdapterConfig } from "./providers/adapters";
import type { AiDataPolicy } from "../db/schema";

export const PROVIDERS = ["anthropic", "openai", "openrouter", "gemini", "ollama", "test"] as const;
export type ProviderId = (typeof PROVIDERS)[number];

/**
 * Authentication support matrix (reviewed 2026-11-18). TenantOps uses API keys (or no key for a
 * local Ollama) only. No provider offers an officially supported "sign in with your consumer chat
 * subscription" flow for third-party server applications that TenantOps could implement and test,
 * so sign-in is shown as unavailable rather than offered as a fake button.
 */
export const AUTH_SUPPORT: Record<ProviderId, { apiKey: boolean; signIn: "unavailable"; note: string }> = {
  anthropic: {
    apiKey: true,
    signIn: "unavailable",
    note: "Claude API key from the Claude Console. A Claude.ai subscription does not grant API access.",
  },
  openai: {
    apiKey: true,
    signIn: "unavailable",
    note: "OpenAI API key (platform). A ChatGPT subscription does not grant API access.",
  },
  openrouter: {
    apiKey: true,
    signIn: "unavailable",
    note: "OpenRouter API key. OpenRouter's OAuth PKCE flow issues user keys for browser apps; not implemented in this release.",
  },
  gemini: {
    apiKey: true,
    signIn: "unavailable",
    note: "Gemini API key from Google AI Studio. Vertex AI service accounts are not supported in this release.",
  },
  ollama: {
    apiKey: false,
    signIn: "unavailable",
    note: "No key. Host must be listed in AI_ALLOWED_PRIVATE_ENDPOINTS by the operator.",
  },
  test: {
    apiKey: false,
    signIn: "unavailable",
    note: "Deterministic test provider. Only available when TENANTOPS_ENABLE_TEST_PROVIDER is set.",
  },
};

export type ProviderRow = typeof schema.aiProviderSettings.$inferSelect;

const providerInput = z
  .object({
    provider: z.enum(PROVIDERS),
    enabled: z.boolean(),
    baseUrl: z.string().max(300).nullish(),
    model: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[A-Za-z0-9._:/@-]+$/),
    maxOutputTokens: z.number().int().min(64).max(16000).default(1024),
    maxToolSteps: z.number().int().min(0).max(8).default(4),
    timeoutMs: z.number().int().min(5000).max(300000).default(60000),
    maxTurnTokens: z.number().int().min(1000).max(1_000_000).default(60000),
    maxTurnCost: z.number().min(0).max(1000).nullable().default(null),
    // Write-only: undefined keeps the stored key, null clears it.
    apiKey: z.string().min(8).max(400).nullish(),
    costRates: z
      .object({
        inputPerMTok: z.number().min(0).max(1000),
        outputPerMTok: z.number().min(0).max(1000),
        currency: z.string().max(5),
        sourceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        source: z.string().max(200),
      })
      .nullish(),
    version: z.number().int().optional(),
  })
  .strict();

function providerAllowed(p: string): boolean {
  return p !== "test" || Boolean(config().TENANTOPS_ENABLE_TEST_PROVIDER);
}

/** Browser-safe view. The key itself never leaves the server; only a short hint is shown. */
export function providerView(r: ProviderRow, canManage: boolean) {
  return {
    provider: r.provider,
    enabled: r.enabled,
    model: r.model,
    baseUrl: canManage ? r.baseUrl : undefined,
    hasApiKey: Boolean(r.apiKeyEnc),
    apiKeyHint: canManage ? r.apiKeyHint : undefined,
    maxOutputTokens: r.maxOutputTokens,
    maxToolSteps: r.maxToolSteps,
    timeoutMs: r.timeoutMs,
    maxTurnTokens: r.maxTurnTokens,
    maxTurnCost: r.maxTurnCost ?? null,
    costRates: r.costRates ?? null,
    updatedAt: r.updatedAt,
    version: r.version,
  };
}

export async function listProviders(actor: Actor, workspaceId: string) {
  const access = await requireWorkspaceCap(actor, workspaceId, "ai.use");
  // Stable order (provider enum order): the assistant preselects the first enabled provider, so
  // an undefined row order would change the default between page loads.
  const rows = await db()
    .select()
    .from(schema.aiProviderSettings)
    .where(eq(schema.aiProviderSettings.workspaceId, workspaceId))
    .orderBy(asc(schema.aiProviderSettings.provider));
  const canManage = access.capabilities.has("ai.settings");
  return {
    providers: rows
      .filter((r) => providerAllowed(r.provider) && (canManage || r.enabled))
      .map((r) => providerView(r, canManage)),
    available: PROVIDERS.filter(providerAllowed),
    authSupport: AUTH_SUPPORT,
    policy: access.workspace.settings.aiDataPolicy ?? { mode: "sanitized" },
    canManage,
  };
}

export async function saveProvider(actor: Actor, workspaceId: string, raw: unknown) {
  const input = providerInput.parse(raw);
  await requirePrivileged(actor, workspaceId, "ai.settings");
  if (!providerAllowed(input.provider))
    throw new DomainError("validation_failed", "provider_unavailable", { field: "provider" });
  const baseUrl = resolveEndpoint(input.provider, input.baseUrl ?? null);
  if (AUTH_SUPPORT[input.provider].apiKey && input.enabled && input.apiKey === null)
    throw new DomainError("validation_failed", "api_key_required", { field: "apiKey" });
  return db().transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(schema.aiProviderSettings)
      .where(
        and(
          eq(schema.aiProviderSettings.workspaceId, workspaceId),
          eq(schema.aiProviderSettings.provider, input.provider),
        ),
      )
      .limit(1);
    if (existing && input.version !== undefined && existing.version !== input.version)
      throw new DomainError("stale_version");
    const [row] = existing
      ? await tx
          .update(schema.aiProviderSettings)
          .set({
            enabled: input.enabled,
            baseUrl: input.baseUrl ? baseUrl : null,
            model: input.model,
            maxOutputTokens: input.maxOutputTokens,
            maxToolSteps: input.maxToolSteps,
            timeoutMs: input.timeoutMs,
            maxTurnTokens: input.maxTurnTokens,
            maxTurnCost: input.maxTurnCost,
            costRates: input.costRates ?? null,
            updatedBy: actor.kind === "user" ? actor.user.id : null,
            updatedAt: new Date(),
            version: sql`${schema.aiProviderSettings.version} + 1`,
          })
          .where(eq(schema.aiProviderSettings.id, existing.id))
          .returning()
      : await tx
          .insert(schema.aiProviderSettings)
          .values({
            workspaceId,
            provider: input.provider,
            enabled: input.enabled,
            baseUrl: input.baseUrl ? baseUrl : null,
            model: input.model,
            maxOutputTokens: input.maxOutputTokens,
            maxToolSteps: input.maxToolSteps,
            timeoutMs: input.timeoutMs,
            maxTurnTokens: input.maxTurnTokens,
            maxTurnCost: input.maxTurnCost,
            costRates: input.costRates ?? null,
            updatedBy: actor.kind === "user" ? actor.user.id : null,
          })
          .returning();
    if (input.apiKey !== undefined) {
      const enc = input.apiKey === null ? null : encrypt(input.apiKey, `ai:${row!.id}`);
      const hint = input.apiKey === null ? null : `...${input.apiKey.slice(-4)}`;
      await tx
        .update(schema.aiProviderSettings)
        .set({ apiKeyEnc: enc, apiKeyHint: hint })
        .where(eq(schema.aiProviderSettings.id, row!.id));
    }
    await audit(
      {
        actorType: "user",
        actorUserId: actor.kind === "user" ? actor.user.id : null,
        workspaceId,
        action: "ai.provider.save",
        targetType: "ai_provider",
        targetId: input.provider,
        result: "success",
        detail: { enabled: input.enabled, model: input.model, keyChanged: input.apiKey !== undefined },
      },
      tx,
    );
    const [fresh] = await tx
      .select()
      .from(schema.aiProviderSettings)
      .where(eq(schema.aiProviderSettings.id, row!.id));
    return providerView(fresh!, true);
  });
}

export async function adapterConfigFor(
  workspaceId: string,
  provider: ProviderId,
): Promise<AdapterConfig & { row: ProviderRow }> {
  const [row] = await db()
    .select()
    .from(schema.aiProviderSettings)
    .where(
      and(
        eq(schema.aiProviderSettings.workspaceId, workspaceId),
        eq(schema.aiProviderSettings.provider, provider),
      ),
    )
    .limit(1);
  if (!row || !row.enabled || !providerAllowed(provider))
    throw new DomainError("capability_unavailable", "provider_not_enabled", {
      reason: "provider_not_enabled",
    });
  const apiKey = row.apiKeyEnc ? decrypt(row.apiKeyEnc, `ai:${row.id}`) : null;
  if (AUTH_SUPPORT[provider].apiKey && !apiKey)
    throw new DomainError("capability_unavailable", "api_key_missing", { reason: "api_key_missing" });
  return {
    provider,
    model: row.model ?? "",
    apiKey,
    baseUrl: resolveEndpoint(provider, row.baseUrl),
    timeoutMs: row.timeoutMs,
    row,
  };
}

/** Test connection: lists models where the provider supports it. Sends no tenant data. */
export async function testProvider(actor: Actor, workspaceId: string, provider: ProviderId) {
  await requirePrivileged(actor, workspaceId, "ai.settings");
  const cfg = await adapterConfigFor(workspaceId, provider);
  const adapter = createAdapter(cfg);
  try {
    const models = adapter.listModels ? await adapter.listModels(AbortSignal.timeout(cfg.timeoutMs)) : [];
    await audit({
      actorType: "user",
      actorUserId: actor.kind === "user" ? actor.user.id : null,
      workspaceId,
      action: "ai.provider.test",
      targetType: "ai_provider",
      targetId: provider,
      result: "success",
    });
    return {
      ok: true,
      models: models.slice(0, 200),
      modelListed: models.length ? models.includes(cfg.model) : null,
    };
  } catch (e) {
    const status = (e as { status?: number }).status ?? null;
    await audit({
      actorType: "user",
      actorUserId: actor.kind === "user" ? actor.user.id : null,
      workspaceId,
      action: "ai.provider.test",
      targetType: "ai_provider",
      targetId: provider,
      result: "failure",
      detail: { status },
    });
    return {
      ok: false,
      error:
        status === 401 || status === 403
          ? "authentication_failed"
          : status
            ? `http_${status}`
            : "unreachable",
    };
  }
}

const policyInput = z
  .object({
    mode: z.enum(["sanitized", "extended"]),
    includeCategories: z
      .array(z.enum(["names", "upns", "urls", "device_names"]))
      .max(4)
      .default([]),
  })
  .strict();

/** Broader external data processing requires an explicit, attributed admin decision. */
export async function setDataPolicy(actor: Actor, workspaceId: string, raw: unknown) {
  const input = policyInput.parse(raw);
  await requirePrivileged(actor, workspaceId, "ai.settings");
  if (actor.kind !== "user") throw notFound();
  const policy: AiDataPolicy =
    input.mode === "sanitized"
      ? { mode: "sanitized" }
      : {
          mode: "extended",
          includeCategories: input.includeCategories,
          approvedBy: actor.user.id,
          approvedAt: new Date().toISOString(),
        };
  await db()
    .update(schema.workspaces)
    .set({
      settings: sql`${schema.workspaces.settings} || ${JSON.stringify({ aiDataPolicy: policy })}::jsonb`,
      updatedAt: new Date(),
    })
    .where(eq(schema.workspaces.id, workspaceId));
  await audit({
    actorType: "user",
    actorUserId: actor.user.id,
    workspaceId,
    action: "ai.data_policy",
    result: "success",
    detail: policy,
  });
  return policy;
}
