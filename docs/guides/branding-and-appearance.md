# Branding, themes and languages

Audience: administrators (branding) and every user (theme and language). Reviewed 21 November 2026 for version 0.1.0.

## Theme and language

- The moon or sun icon in the top bar switches between light and dark. The globe icon opens the language menu (English, Deutsch).
- Both work on the sign-in, password reset and two-step verification pages too. Signed-in users keep the choice in their account; visitors keep it in a preference cookie.
- Light is the default. Reduced motion settings of the operating system are respected.
- The knowledge center content is written in English; navigation and controls follow the language setting.

## Footer text

Administration > Branding: "Organization name in footer" and "Footer label". Example: "Example Org" and "Internal Application" make the footer read "Internal Application", the copyright sign, "2026 Example Org | TenantOps v0.1.0". Leave both empty for no organization identity. Until an administrator saves this setting, the optional `BRAND_ORG_NAME` and `BRAND_FOOTER_LABEL` values in `.env` are used; empty values mean not set, and a fresh installation shows only "TenantOps v<version>". Saving needs strong reauthentication. Audit: `branding.update`.

## Organization logo

Administration > "Organization logo". A saved logo replaces the TenantOps T mark on the sign-in page and in the navigation; the TenantOps name stays. "Reset to TenantOps default" restores the T mark.

1. Choose a file for "Logo" (PNG, JPEG or WebP, up to 1 MB and 2048 px). Optional: "Logo for dark backgrounds" and "Square browser icon".
2. Check the preview. It is labelled "Preview, also shown on the sign-in page" and stays in your browser until you save.
3. Press "Save logo changes". Each file is checked and converted on the server.
4. To undo, press "Reset to TenantOps default" and confirm. All three images are removed; the footer text is not changed.

Expected: the logo instead of the T mark on the sign-in page and in the top bar, with the TenantOps name next to it; without a dark logo it sits on a light plate in dark mode and is never inverted; a saved square icon replaces the favicon. On phones the sign-in header shows the logo (the TenantOps name is visually hidden there but announced), and the card heading keeps the TenantOps name.

Errors: "Use a PNG, JPEG or WebP image...", "The file is larger than 1 MB.", "The file content does not match its type or file name extension.", "Animated images are not accepted.", "The browser icon must be square." Audit: `branding.asset_update`, `branding.asset_reset` (size, dimensions and a short hash only).

Images are stored in PostgreSQL and included in database backups. Technical details and provenance rules: [Branding (technical reference)](../branding.md). Do not commit real company logos to the repository; they are runtime data.
