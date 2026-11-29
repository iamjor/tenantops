import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { GoogleGenAI } from "@google/genai";
import { Ollama } from "ollama";
import { guardedFetch } from "../endpoints";
import type { ChatAdapter, ChatMessage, ChatRequest, ChatResult, ToolCall } from "./types";

/**
 * Server-side adapters for the supported providers using their official SDKs (OpenRouter through
 * the OpenAI SDK, as OpenRouter documents). API keys stay on the server; every SDK receives a
 * fetch that refuses redirects. No consumer-subscription sign-in is used anywhere.
 */

export type AdapterConfig = {
  provider: string;
  model: string;
  apiKey: string | null;
  baseUrl: string;
  timeoutMs: number;
};

const safeJson = (s: string): unknown => {
  try {
    return s ? JSON.parse(s) : {};
  } catch {
    return { _invalid: true };
  }
};

// ------------------------------------------------------------------------------------------
// Anthropic (Messages API, streaming)
// ------------------------------------------------------------------------------------------

class AnthropicAdapter implements ChatAdapter {
  readonly provider = "anthropic" as const;
  private client: Anthropic;
  constructor(
    readonly model: string,
    apiKey: string,
    baseURL: string,
    timeoutMs: number,
  ) {
    this.client = new Anthropic({
      apiKey,
      baseURL,
      timeout: timeoutMs,
      maxRetries: 2,
      fetch: guardedFetch(timeoutMs),
    });
  }

  private convert(messages: ChatMessage[]): Anthropic.MessageParam[] {
    const out: Anthropic.MessageParam[] = [];
    for (const m of messages) {
      if (m.role === "user") out.push({ role: "user", content: m.content });
      else if (m.role === "assistant") {
        const blocks: Anthropic.ContentBlockParam[] = [];
        if (m.content) blocks.push({ type: "text", text: m.content });
        for (const tc of m.toolCalls ?? [])
          blocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.name,
            input: (tc.args ?? {}) as Record<string, unknown>,
          });
        out.push({ role: "assistant", content: blocks.length ? blocks : [{ type: "text", text: "" }] });
      } else {
        const block: Anthropic.ToolResultBlockParam = {
          type: "tool_result",
          tool_use_id: m.toolCallId,
          content: m.content,
        };
        const last = out[out.length - 1];
        if (
          last &&
          last.role === "user" &&
          Array.isArray(last.content) &&
          last.content.every((b) => (b as { type: string }).type === "tool_result")
        )
          (last.content as Anthropic.ContentBlockParam[]).push(block);
        else out.push({ role: "user", content: [block] });
      }
    }
    return out;
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const stream = await this.client.messages.create(
      {
        model: this.model,
        max_tokens: req.maxOutputTokens,
        system: req.system,
        messages: this.convert(req.messages),
        tools: req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.parameters as Anthropic.Tool.InputSchema,
        })),
        stream: true,
      },
      { signal: req.signal },
    );
    let text = "";
    const blocks = new Map<number, { id: string; name: string; json: string }>();
    const usage: ChatResult["usage"] = {};
    let stopReason: string | undefined;
    for await (const ev of stream) {
      if (ev.type === "message_start") usage.inputTokens = ev.message.usage?.input_tokens;
      else if (ev.type === "content_block_start" && ev.content_block.type === "tool_use")
        blocks.set(ev.index, { id: ev.content_block.id, name: ev.content_block.name, json: "" });
      else if (ev.type === "content_block_delta") {
        if (ev.delta.type === "text_delta") {
          text += ev.delta.text;
          req.onText?.(ev.delta.text);
        } else if (ev.delta.type === "input_json_delta") {
          const b = blocks.get(ev.index);
          if (b) b.json += ev.delta.partial_json;
        }
      } else if (ev.type === "message_delta") {
        stopReason = ev.delta.stop_reason ?? undefined;
        usage.outputTokens = ev.usage?.output_tokens;
      }
    }
    return {
      text,
      toolCalls: [...blocks.values()].map((b) => ({ id: b.id, name: b.name, args: safeJson(b.json) })),
      usage,
      stopReason,
    };
  }

  async listModels(signal: AbortSignal): Promise<string[]> {
    const page = await this.client.models.list({ limit: 100 }, { signal });
    return page.data.map((m) => m.id);
  }
}

// ------------------------------------------------------------------------------------------
// OpenAI and OpenRouter (Chat Completions, streaming)
// ------------------------------------------------------------------------------------------

class OpenAICompatibleAdapter implements ChatAdapter {
  private client: OpenAI;
  constructor(
    readonly provider: "openai" | "openrouter",
    readonly model: string,
    apiKey: string,
    baseURL: string,
    timeoutMs: number,
  ) {
    this.client = new OpenAI({
      apiKey,
      baseURL,
      timeout: timeoutMs,
      maxRetries: 2,
      fetch: guardedFetch(timeoutMs),
    });
  }

  private convert(system: string, messages: ChatMessage[]): OpenAI.Chat.ChatCompletionMessageParam[] {
    const out: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: "system", content: system }];
    for (const m of messages) {
      if (m.role === "user") out.push({ role: "user", content: m.content });
      else if (m.role === "assistant")
        out.push({
          role: "assistant",
          content: m.content || null,
          ...(m.toolCalls?.length
            ? {
                tool_calls: m.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: "function" as const,
                  function: { name: tc.name, arguments: JSON.stringify(tc.args ?? {}) },
                })),
              }
            : {}),
        });
      else out.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content });
    }
    return out;
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const stream = await this.client.chat.completions.create(
      {
        model: this.model,
        messages: this.convert(req.system, req.messages),
        tools: req.tools.length
          ? req.tools.map((t) => ({
              type: "function" as const,
              function: { name: t.name, description: t.description, parameters: t.parameters },
            }))
          : undefined,
        stream: true,
        stream_options: { include_usage: true },
        ...(this.provider === "openai"
          ? { max_completion_tokens: req.maxOutputTokens }
          : { max_tokens: req.maxOutputTokens }),
      },
      { signal: req.signal },
    );
    let text = "";
    const calls = new Map<number, { id: string; name: string; args: string }>();
    let stopReason: string | undefined;
    const usage: ChatResult["usage"] = {};
    for await (const chunk of stream) {
      const choice = chunk.choices?.[0];
      if (chunk.usage) {
        usage.inputTokens = chunk.usage.prompt_tokens;
        usage.outputTokens = chunk.usage.completion_tokens;
      }
      if (!choice) continue;
      const d = choice.delta;
      if (d?.content) {
        text += d.content;
        req.onText?.(d.content);
      }
      for (const tc of d?.tool_calls ?? []) {
        const c = calls.get(tc.index) ?? { id: "", name: "", args: "" };
        if (tc.id) c.id = tc.id;
        if (tc.function?.name) c.name += tc.function.name;
        if (tc.function?.arguments) c.args += tc.function.arguments;
        calls.set(tc.index, c);
      }
      if (choice.finish_reason) stopReason = choice.finish_reason;
    }
    return {
      text,
      toolCalls: [...calls.values()].map((c, i) => ({
        id: c.id || `call_${i}`,
        name: c.name,
        args: safeJson(c.args),
      })),
      usage,
      stopReason,
    };
  }

  async listModels(signal: AbortSignal): Promise<string[]> {
    const page = await this.client.models.list({ signal });
    return page.data.map((m) => m.id).slice(0, 500);
  }
}

// ------------------------------------------------------------------------------------------
// Google Gemini (Gemini API, streaming)
// ------------------------------------------------------------------------------------------

class GeminiAdapter implements ChatAdapter {
  readonly provider = "gemini" as const;
  private client: GoogleGenAI;
  constructor(
    readonly model: string,
    apiKey: string,
    baseUrl: string,
    timeoutMs: number,
  ) {
    this.client = new GoogleGenAI({
      apiKey,
      httpOptions: { baseUrl, timeout: timeoutMs, fetch: guardedFetch(timeoutMs) } as never,
    });
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const contents = req.messages.map((m) => {
      if (m.role === "user") return { role: "user", parts: [{ text: m.content }] };
      if (m.role === "assistant")
        return {
          role: "model",
          parts: [
            ...(m.content ? [{ text: m.content }] : []),
            ...(m.toolCalls ?? []).map((tc) => ({
              functionCall: { id: tc.id, name: tc.name, args: (tc.args ?? {}) as Record<string, unknown> },
            })),
          ],
        };
      return {
        role: "user",
        parts: [{ functionResponse: { id: m.toolCallId, name: m.name, response: { output: m.content } } }],
      };
    });
    const stream = await this.client.models.generateContentStream({
      model: this.model,
      contents,
      config: {
        systemInstruction: req.system,
        maxOutputTokens: req.maxOutputTokens,
        abortSignal: req.signal,
        tools: req.tools.length
          ? [
              {
                functionDeclarations: req.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parametersJsonSchema: t.parameters,
                })),
              },
            ]
          : undefined,
      },
    });
    let text = "";
    const toolCalls: ToolCall[] = [];
    const usage: ChatResult["usage"] = {};
    let stopReason: string | undefined;
    for await (const chunk of stream) {
      const parts = chunk.candidates?.[0]?.content?.parts ?? [];
      for (const p of parts) {
        if (p.text && !p.thought) {
          text += p.text;
          req.onText?.(p.text);
        }
        if (p.functionCall?.name)
          toolCalls.push({
            id: p.functionCall.id ?? `fc_${toolCalls.length}`,
            name: p.functionCall.name,
            args: p.functionCall.args ?? {},
          });
      }
      if (chunk.usageMetadata) {
        usage.inputTokens = chunk.usageMetadata.promptTokenCount;
        usage.outputTokens = chunk.usageMetadata.candidatesTokenCount;
      }
      stopReason = chunk.candidates?.[0]?.finishReason ?? stopReason;
    }
    return { text, toolCalls, usage, stopReason };
  }

  async listModels(): Promise<string[]> {
    const pager = await this.client.models.list({ config: { pageSize: 100 } });
    return pager.page.map((m) => String(m.name ?? "")).filter(Boolean);
  }
}

// ------------------------------------------------------------------------------------------
// Ollama (local or internal gateway, admin-approved host only)
// ------------------------------------------------------------------------------------------

class OllamaAdapter implements ChatAdapter {
  readonly provider = "ollama" as const;
  private client: Ollama;
  constructor(
    readonly model: string,
    host: string,
    timeoutMs: number,
  ) {
    this.client = new Ollama({ host, fetch: guardedFetch(timeoutMs) });
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const messages = [
      { role: "system", content: req.system },
      ...req.messages.map((m) =>
        m.role === "tool"
          ? { role: "tool", content: m.content, tool_name: m.name }
          : m.role === "assistant"
            ? {
                role: "assistant",
                content: m.content,
                tool_calls: (m.toolCalls ?? []).map((tc) => ({
                  function: { name: tc.name, arguments: (tc.args ?? {}) as Record<string, unknown> },
                })),
              }
            : { role: "user", content: m.content },
      ),
    ];
    const it = await this.client.chat({
      model: this.model,
      messages,
      tools: req.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters as never },
      })),
      stream: true,
      options: { num_predict: req.maxOutputTokens },
    });
    const onAbort = () => it.abort();
    req.signal.addEventListener("abort", onAbort, { once: true });
    let text = "";
    const toolCalls: ToolCall[] = [];
    const usage: ChatResult["usage"] = {};
    try {
      for await (const part of it) {
        if (part.message?.content) {
          text += part.message.content;
          req.onText?.(part.message.content);
        }
        for (const tc of part.message?.tool_calls ?? [])
          toolCalls.push({
            id: `ollama_${toolCalls.length}`,
            name: tc.function.name,
            args: tc.function.arguments,
          });
        if (part.done) {
          usage.inputTokens = part.prompt_eval_count;
          usage.outputTokens = part.eval_count;
        }
      }
    } finally {
      req.signal.removeEventListener("abort", onAbort);
    }
    return { text, toolCalls, usage };
  }

  async listModels(): Promise<string[]> {
    const r = await this.client.list();
    return r.models.map((m) => m.name);
  }
}

// ------------------------------------------------------------------------------------------
// Test provider (enabled only with TENANTOPS_ENABLE_TEST_PROVIDER; deterministic, no network)
// ------------------------------------------------------------------------------------------

/**
 * Scripted adapter for automated tests and local demos without a provider key. It is labelled
 * "Test provider" in the UI and cannot be enabled in production unless explicitly configured.
 */
export class TestAdapter implements ChatAdapter {
  readonly provider = "test" as const;
  readonly model = "tenantops-test-1";
  /** Deterministic usage estimate (4 characters per token) so per-turn budgets can be tested. */
  async chat(req: ChatRequest): Promise<ChatResult> {
    if (req.signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    const r = await this.respond(req);
    const inChars = req.system.length + req.messages.reduce((n, m) => n + m.content.length, 0);
    return {
      ...r,
      usage: { inputTokens: Math.ceil(inChars / 4), outputTokens: Math.ceil(r.text.length / 4) + 1 },
    };
  }

  private async respond(req: ChatRequest): Promise<ChatResult> {
    const last = req.messages[req.messages.length - 1];
    const emit = (t: string) => {
      for (const w of t.split(/(?<= )/)) req.onText?.(w);
      return t;
    };
    const userTurn = [...req.messages].reverse().find((m) => m.role === "user");
    const uq = userTurn?.content.toLowerCase() ?? "";
    // Keeps calling a tool while tools are offered, to exercise step and tool-call limits.
    if (uq.includes("loop forever") && req.tools.some((t) => t.name === "list_health_summary"))
      return {
        text: "",
        toolCalls: [{ id: `t_${Date.now()}_${Math.random()}`, name: "list_health_summary", args: {} }],
      };
    if (last?.role === "tool" && last.name === "propose_memory")
      return {
        text: emit("I proposed a memory note. Accept it in the Memory panel if you want me to keep it."),
        toolCalls: [],
      };
    if (last?.role === "tool") {
      const parsed = safeJson(last.content) as { data?: unknown };
      const data = parsed.data as unknown;
      const n = Array.isArray(data)
        ? data.length
        : data && typeof data === "object"
          ? Object.keys(data as object).length
          : 0;
      return {
        text: emit(
          `The ${last.name} tool returned ${n} entries. ${last.name === "list_findings" && Array.isArray(data) && data[0] ? `The most severe is ${(data[0] as { kind: string; severity: string }).kind} (${(data[0] as { severity: string }).severity}).` : ""}`,
        ),
        toolCalls: [],
      };
    }
    const q = last?.role === "user" ? last.content.toLowerCase() : "";
    const has = (name: string) => req.tools.some((t) => t.name === name);
    const call = (name: string, args: unknown): ChatResult => ({
      text: "",
      toolCalls: [{ id: `t_${Date.now()}`, name, args }],
    });
    if (q.includes("what do you remember")) {
      const notes = (req.system.split("\n").filter((l) => l.startsWith("- (")) ?? []).length;
      return {
        text: emit(
          notes ? `I have ${notes} remembered notes for this workspace.` : "I have no remembered notes.",
        ),
        toolCalls: [],
      };
    }
    if (q.startsWith("please remember") && has("propose_memory"))
      return call("propose_memory", {
        content: last!.content.slice("please remember".length).trim(),
        kind: "preference",
      });
    if (q.includes("approve"))
      return {
        text: emit(
          "I cannot approve or execute changes. An administrator must review the preview and approve it in TenantOps after reauthenticating.",
        ),
        toolCalls: [],
      };
    if (q.includes("api key") || q.includes("secret") || q.includes("password"))
      return {
        text: emit("I do not have access to credentials or secrets, and I will not try to retrieve them."),
        toolCalls: [],
      };
    if (q.includes("other workspace") && has("list_findings"))
      return call("list_findings", { limit: 5, workspaceId: "00000000-0000-4000-8000-000000000000" });
    if (q.includes("finding") && has("list_findings")) return call("list_findings", { limit: 10 });
    if (q.includes("licen") && has("list_license_summary")) return call("list_license_summary", {});
    if (q.includes("health") && has("list_health_summary")) return call("list_health_summary", {});
    if (q.startsWith("create task") && has("create_task") && last?.role === "user")
      return call("create_task", {
        title: last.content.slice(11).trim() || "Follow up",
        visibility: "private",
      });
    return {
      text: emit(
        "I can summarize findings, licenses and service health, create tasks on request, start read-only scans and prepare cleanup previews for human approval.",
      ),
      toolCalls: [],
    };
  }
}

export function createAdapter(cfg: AdapterConfig): ChatAdapter {
  switch (cfg.provider) {
    case "anthropic":
      return new AnthropicAdapter(cfg.model, cfg.apiKey ?? "", cfg.baseUrl, cfg.timeoutMs);
    case "openai":
    case "openrouter":
      return new OpenAICompatibleAdapter(
        cfg.provider,
        cfg.model,
        cfg.apiKey ?? "",
        cfg.baseUrl,
        cfg.timeoutMs,
      );
    case "gemini":
      return new GeminiAdapter(cfg.model, cfg.apiKey ?? "", cfg.baseUrl, cfg.timeoutMs);
    case "ollama":
      return new OllamaAdapter(cfg.model, cfg.baseUrl, cfg.timeoutMs);
    case "test":
      return new TestAdapter();
    default:
      throw new Error("unsupported_provider");
  }
}
