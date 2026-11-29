import Link from "next/link";
import { viewerPrefs } from "@/server/web/viewer";
import { translate } from "@/lib/i18n";
import { BrandMark } from "@/components/brand";

export default async function NotFound() {
  const { locale } = await viewerPrefs();
  return (
    <main id="main" className="flex min-h-dvh flex-col items-center justify-center gap-3 px-4 text-center">
      <BrandMark className="size-10" />
      <h1 className="text-2xl font-semibold">{translate(locale, "state.notFound")}</h1>
      <p className="max-w-md text-sm text-muted-foreground">{translate(locale, "state.notFoundHint")}</p>
      <Link href="/">{translate(locale, "app.back")}</Link>
    </main>
  );
}
