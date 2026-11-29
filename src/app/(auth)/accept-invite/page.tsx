import { Suspense } from "react";
import { SetPasswordForm } from "@/components/auth/forms";

export const metadata = { title: "Activate account", referrer: "no-referrer" };

export default function AcceptInvitePage() {
  return (
    <Suspense>
      <SetPasswordForm mode="invite" />
    </Suspense>
  );
}
