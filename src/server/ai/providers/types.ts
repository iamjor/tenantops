/** Provider-neutral chat contract used by the assistant loop. */
export type ChatMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export type ToolCall = { id: string; name: string; args: unknown };

export type ToolSpec = { name: string; description: string; parameters: Record<string, unknown> };

export type ChatRequest = {
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  maxOutputTokens: number;
  signal: AbortSignal;
  onText?: (delta: string) => void;
};

export type ChatResult = {
  text: string;
  toolCalls: ToolCall[];
  usage?: { inputTokens?: number; outputTokens?: number };
  stopReason?: string;
};

export interface ChatAdapter {
  readonly provider: "anthropic" | "openai" | "openrouter" | "gemini" | "ollama" | "test";
  readonly model: string;
  chat(req: ChatRequest): Promise<ChatResult>;
  listModels?(signal: AbortSignal): Promise<string[]>;
}
