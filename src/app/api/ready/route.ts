import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/server/db/client";
import { loadKeyRing } from "@/server/crypto/keyring";

/** Readiness: database reachable and key ring loadable. Returns only coarse status. */
export async function GET() {
  try {
    await db().execute(sql`select 1`);
    loadKeyRing();
    return NextResponse.json({ status: "ready" }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json(
      { status: "not_ready" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
