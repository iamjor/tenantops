"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import { Globe, Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "@/components/ui/menu";
import { useI18n } from "@/components/providers";
import { api } from "@/lib/api-client";

/**
 * Icon-only theme toggle. Authenticated users persist the choice to their account; anonymous
 * visitors use a preference cookie scoped to the sign-in pages. Server rendering applies the theme
 * before paint, so there is no flash and no inline script.
 */
export function ThemeToggle({ initial }: { initial: "light" | "dark" }) {
  const { t, announce, authenticated } = useI18n();
  const [theme, setTheme] = React.useState(initial);
  const next = theme === "dark" ? "light" : "dark";
  const label = theme === "dark" ? t("theme.toLight") : t("theme.toDark");
  const toggle = async () => {
    document.documentElement.classList.toggle("dark", next === "dark");
    setTheme(next);
    announce(t("theme.changed", { theme: t(next === "dark" ? "theme.dark" : "theme.light") }));
    await api(authenticated ? "/api/account/preferences" : "/api/preferences", {
      method: "POST",
      body: { theme: next },
    });
  };
  return (
    <Tooltip label={label}>
      <Button variant="ghost" size="icon" aria-label={label} aria-pressed={theme === "dark"} onClick={toggle}>
        {theme === "dark" ? <Sun aria-hidden /> : <Moon aria-hidden />}
      </Button>
    </Tooltip>
  );
}

export function LanguageMenu() {
  const { t, locale, authenticated, announce } = useI18n();
  const router = useRouter();
  const change = async (l: string) => {
    if (l === locale) return;
    await api(authenticated ? "/api/account/preferences" : "/api/preferences", {
      method: "POST",
      body: { locale: l },
    });
    document.documentElement.lang = l;
    announce(t("lang.changed"));
    router.refresh();
  };
  return (
    <Menu>
      <Tooltip label={t("lang.menu")}>
        <MenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={`${t("lang.menu")} (${locale.toUpperCase()})`}>
            <Globe aria-hidden />
          </Button>
        </MenuTrigger>
      </Tooltip>
      <MenuContent label={t("lang.menu")}>
        <MenuRadioGroup value={locale} onValueChange={change}>
          <MenuRadioItem value="en" lang="en">
            {t("lang.en")}
          </MenuRadioItem>
          <MenuRadioItem value="de" lang="de">
            {t("lang.de")}
          </MenuRadioItem>
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}
