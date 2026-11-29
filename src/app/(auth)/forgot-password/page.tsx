import { ForgotForm } from "@/components/auth/forms";
import { emailDeliveryAvailable } from "@/server/mail/mailer";

export const metadata = { title: "Reset password" };

export default function ForgotPage() {
  return <ForgotForm emailAvailable={emailDeliveryAvailable()} />;
}
