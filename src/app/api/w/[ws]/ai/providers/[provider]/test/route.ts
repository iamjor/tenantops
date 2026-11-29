import { api } from "@/server/http/api";
import { PROVIDERS, testProvider, type ProviderId } from "@/server/ai/settings";
import { DomainError } from "@/server/errors";

export const POST = api({ auth: "user" }, async ({ actor, param }) => {
  const p = await param("provider");
  if (!(PROVIDERS as readonly string[]).includes(p)) throw new DomainError("not_found");
  return testProvider(actor, await param("ws"), p as ProviderId);
});
