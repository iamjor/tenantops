/**
 * "Sign in with Microsoft" button following Microsoft's published branding guidance
 * (learn.microsoft.com/entra/identity-platform/howto-add-branding-in-apps): unaltered four-square
 * symbol, 41 px height, Segoe UI semibold 15 px, light (#fff, #8c8c8c border, #5e5e5e text) and
 * dark (#2f2f2f, #fff text) schemes taken from Microsoft's button assets, localized label.
 * Render it only when Entra sign-in is fully configured, so it always starts real authentication.
 */
export function MicrosoftSignInButton({ href, label }: { href: string; label: string }) {
  return (
    <a
      href={href}
      // Inline colors keep Microsoft's exact button values independent of the app's link styling.
      style={{
        color: "var(--ms-btn-fg)",
        background: "var(--ms-btn-bg)",
        borderColor: "var(--ms-btn-border)",
      }}
      className="flex h-[41px] w-full items-center justify-center gap-3 border px-3 text-[15px] font-semibold no-underline hover:brightness-95 [font-family:'Segoe_UI',system-ui,-apple-system,sans-serif]"
    >
      <svg width="21" height="21" viewBox="0 0 21 21" aria-hidden focusable="false" className="shrink-0">
        <rect x="1" y="1" width="9" height="9" fill="#f25022" />
        <rect x="1" y="11" width="9" height="9" fill="#00a4ef" />
        <rect x="11" y="1" width="9" height="9" fill="#7fba00" />
        <rect x="11" y="11" width="9" height="9" fill="#ffb900" />
      </svg>
      <span>{label}</span>
    </a>
  );
}
