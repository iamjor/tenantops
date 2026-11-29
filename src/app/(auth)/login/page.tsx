import type { Metadata } from "next";
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { LoginForm } from "@/components/auth/forms";
import { ssoConfigured } from "@/server/config";
import { currentSession } from "@/server/http/context";

export const metadata: Metadata = { title: "Sign in" };

export default async function LoginPage() {
  const s = await currentSession();
  if (s?.session.state === "active") redirect("/");
  return (
    <Suspense>
      <LoginForm ssoConfigured={ssoConfigured()} />
    </Suspense>
  );
}
