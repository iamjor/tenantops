import { api } from "@/server/http/api";
import { beginTotpEnrollment } from "@/server/auth/service";
import { DomainError } from "@/server/errors";

export const POST = api({ auth: "pending" }, async ({ rawSession }) => {
  if (rawSession!.session.state === "pending_mfa") throw new DomainError("mfa_required");
  const r = await beginTotpEnrollment(rawSession!.session, rawSession!.user);
  return { secret: r.secret, qr: `data:image/svg+xml;base64,${Buffer.from(r.qrSvg).toString("base64")}` };
});
