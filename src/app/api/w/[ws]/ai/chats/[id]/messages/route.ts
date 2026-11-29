import { api } from "@/server/http/api";
import { sendMessage, sendInput } from "@/server/ai/assistant";
import { DomainError } from "@/server/errors";

/** Streams one assistant turn as server-sent events. Aborting the request cancels the provider call. */
export const POST = api(
  { auth: "user", body: sendInput, maxBody: 16 * 1024 },
  async ({ req, body, actor, param }) => {
    const ws = await param("ws");
    const id = await param("id");
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        const send = (e: unknown) => controller.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
        try {
          await sendMessage(actor, ws, id, body, req.signal, send);
        } catch (e) {
          send({
            type: "error",
            reason: e instanceof DomainError ? String(e.details?.reason ?? e.code) : "internal",
          });
        }
        controller.close();
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      },
    });
  },
);
