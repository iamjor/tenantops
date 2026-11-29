import { NextResponse } from "next/server";
import { APP_VERSION } from "@/lib/version";

/** Liveness: the process serves requests. No dependency checks, no internal detail. */
export function GET() {
  return NextResponse.json(
    { status: "ok", version: APP_VERSION },
    { headers: { "Cache-Control": "no-store" } },
  );
}
