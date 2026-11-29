import { Suspense } from "react";
import { SetPasswordForm } from "@/components/auth/forms";

export const metadata = { title: "Set password", referrer: "no-referrer" };

export default async function ResetPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const sp = await searchParams;
  return (
    <Suspense>
      <SetPasswordForm mode={sp.setup ? "setup" : "reset"} />
    </Suspense>
  );
}
