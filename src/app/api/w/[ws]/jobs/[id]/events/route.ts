import { api } from "@/server/http/api";
import { getJobDetail, TERMINAL_STATES } from "@/server/jobs/queue";

/**
 * Server-sent events for one job. Authorization is checked on connect and on every poll, so a
 * revoked session or membership stops the stream. Bounded to 10 minutes per connection.
 */
export const GET = api({ auth: "user" }, async ({ req, actor, param }) => {
  const ws = await param("ws");
  const id = await param("id");
  await getJobDetail(actor, ws, id);
  const enc = new TextEncoder();
  let lastEvent = 0;
  const started = Date.now();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: unknown) =>
        controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      try {
        while (!req.signal.aborted && Date.now() - started < 600_000) {
          const d = await getJobDetail(actor, ws, id, { afterEventId: lastEvent });
          if (d.events.length) lastEvent = d.events[d.events.length - 1]!.id;
          send("update", d);
          if (TERMINAL_STATES.includes(d.job.state) || d.job.state === "awaiting_approval") break;
          await new Promise((r) => setTimeout(r, 2000));
        }
      } catch {
        send("error", { reason: "unavailable" });
      }
      controller.close();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
});
