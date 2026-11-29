import { describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, schema } from "../../src/server/db/client";
import { makeUser, makeWorkspace } from "../helpers/fixtures";
import { listProviders } from "../../src/server/ai/settings";

// The assistant preselects the first enabled provider from this list, so its order must not depend
// on the query plan: without ORDER BY an index scan returns provider order and a sequential scan
// returns physical order (changed by updates). This checks the contract; it cannot force a plan.
describe("AI provider list order", () => {
  it("is the stable provider order regardless of insertion and updates", async () => {
    const admin = await makeUser({ role: "admin" });
    const { ws } = await makeWorkspace("demo");
    for (const provider of ["openrouter", "openai", "anthropic"] as const)
      await db().insert(schema.aiProviderSettings).values({ workspaceId: ws.id, provider, enabled: true });
    // Updating the first row moves its row version to the end of the table.
    await db()
      .update(schema.aiProviderSettings)
      .set({ model: "synthetic-model" })
      .where(
        and(
          eq(schema.aiProviderSettings.workspaceId, ws.id),
          eq(schema.aiProviderSettings.provider, "openrouter"),
        ),
      );
    for (let i = 0; i < 3; i++) {
      const r = await listProviders(admin.actor, ws.id);
      expect(r.providers.map((p) => p.provider)).toEqual(["anthropic", "openai", "openrouter"]);
    }
  });
});
