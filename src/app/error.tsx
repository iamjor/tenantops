"use client";
import { Button } from "@/components/ui/button";

/** Generic error boundary. Shows a reference digest only, never stack traces. */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main id="main" className="flex min-h-[60vh] flex-col items-center justify-center gap-3 px-4 text-center">
      <h1 className="text-xl font-semibold">Something went wrong / Etwas ist schiefgelaufen</h1>
      <p className="text-sm text-muted-foreground">Reference: {error.digest ?? "-"}</p>
      <Button onClick={reset}>Retry / Erneut versuchen</Button>
    </main>
  );
}
