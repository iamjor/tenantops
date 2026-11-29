import { redirect } from "next/navigation";
import { EnrollForm } from "@/components/auth/forms";
import { currentSession } from "@/server/http/context";

export const metadata = { title: "Set up two-step verification" };

export default async function MfaSetupPage() {
  const s = await currentSession();
  if (!s) redirect("/login");
  if (s.session.state === "pending_mfa") redirect("/login/mfa");
  if (s.session.state === "active") redirect("/account");
  return <EnrollForm />;
}
