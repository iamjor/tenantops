import { Suspense } from "react";
import { redirect } from "next/navigation";
import { MfaForm } from "@/components/auth/forms";
import { currentSession } from "@/server/http/context";

export const metadata = { title: "Two-step verification" };

export default async function MfaPage() {
  const s = await currentSession();
  if (!s) redirect("/login");
  if (s.session.state !== "pending_mfa") redirect("/");
  return (
    <Suspense>
      <MfaForm />
    </Suspense>
  );
}
