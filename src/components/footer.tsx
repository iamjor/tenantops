import { APP_NAME, APP_VERSION } from "@/lib/version";
import { getBranding } from "@/server/branding/service";
import { translate, type Locale } from "@/lib/i18n";

/**
 * Footer: "<label> (c) <year> <org> | TenantOps v<version>", rendered with the real copyright
 * symbol. Organization branding is configurable; without it only the product and version show.
 */
export async function Footer({ locale }: { locale: Locale }) {
  const b = await getBranding();
  const year = new Date().getFullYear();
  const label = b.footerLabel ?? (b.orgName ? translate(locale, "footer.label") : null);
  return (
    <footer className="border-t border-border px-4 py-3 text-center text-xs text-muted-foreground">
      {b.orgName ? (
        <>
          {label ? `${label} ` : ""}
          {`\u00a9 ${year} ${b.orgName} | ${APP_NAME} v${APP_VERSION}`}
        </>
      ) : (
        <>{`${APP_NAME} v${APP_VERSION}`}</>
      )}
    </footer>
  );
}
