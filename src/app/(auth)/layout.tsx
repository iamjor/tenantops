import { BrandMark } from "@/components/brand";
import { BrandIdentity, OrgLogo } from "@/components/org-logo";
import { Footer } from "@/components/footer";
import { LanguageMenu, ThemeToggle } from "@/components/prefs-controls";
import { viewerPrefs } from "@/server/web/viewer";
import { getPublishedBranding } from "@/server/branding/assets";
import { getBranding } from "@/server/branding/service";
import { translate } from "@/lib/i18n";

/**
 * Sign-in, MFA, recovery and password pages. Uses installation branding only (never a workspace's
 * settings), so nothing private is shown to unauthenticated visitors. Desktop adds a brand panel;
 * mobile keeps a single focused column. TenantOps stays named next to any organization logo.
 */
export default async function AuthLayout({ children }: { children: React.ReactNode }) {
  const p = await viewerPrefs();
  const [assets, branding] = await Promise.all([getPublishedBranding(), getBranding()]);
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) =>
    translate(p.locale, k, v);
  const logoAlt = branding.orgName
    ? t("brand.orgLogoAltNamed", { name: branding.orgName })
    : t("brand.orgLogoAlt");
  return (
    <div className="flex min-h-dvh flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:rounded focus:bg-surface focus:px-3 focus:py-2"
      >
        {t("app.skip")}
      </a>
      <header className="flex items-center justify-between gap-3 px-4 py-3">
        <div className="flex min-w-0 items-center gap-3 lg:invisible">
          {/* The organization logo replaces the T mark when saved; the product name stays. */}
          <BrandIdentity
            branding={assets}
            alt={logoAlt}
            imgClassName="max-h-7 max-w-[6rem] sm:max-w-[9rem]"
            nameClassName={assets.logo ? "max-sm:sr-only" : undefined}
          />
        </div>
        <div className="flex items-center gap-1">
          <LanguageMenu />
          <ThemeToggle initial={p.theme} />
        </div>
      </header>
      <main
        id="main"
        className="mx-auto grid w-full max-w-6xl flex-1 items-start gap-8 px-4 pb-10 pt-4 sm:items-center lg:grid-cols-2 lg:pt-0"
      >
        <section
          aria-labelledby="auth-brand-heading"
          className="hidden h-full max-h-[34rem] flex-col justify-between rounded-2xl border border-border bg-surface-muted p-10 lg:flex"
        >
          <div className="space-y-6">
            <div className="flex items-center gap-3">
              {assets.logo ? (
                <OrgLogo branding={assets} alt={logoAlt} imgClassName="max-h-14 max-w-[16rem]" />
              ) : (
                <BrandMark className="size-12" />
              )}
              {/* Not a heading: the page's h1 is the form title; this panel is supporting identity. */}
              <p id="auth-brand-heading" className="text-3xl font-semibold tracking-tight">
                TenantOps
              </p>
            </div>
            <p className="max-w-sm text-lg text-foreground">{t("auth.brandTagline")}</p>
            <p className="max-w-sm text-sm text-muted-foreground">{t("auth.brandDetail")}</p>
          </div>
          <p className="text-xs text-muted-foreground">{t("auth.brandFootnote")}</p>
        </section>
        <div className="flex justify-center lg:justify-start lg:pl-6">
          <div className="w-full max-w-md rounded-xl border border-border bg-surface p-6 shadow-card sm:p-8">
            {children}
          </div>
        </div>
      </main>
      <Footer locale={p.locale} />
    </div>
  );
}
