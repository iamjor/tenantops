# Branding

TenantOps has its own product identity. An installation administrator can upload an organization logo that replaces the TenantOps mark. The two are kept separate: the product mark ships in this repository, and organization logos are runtime data stored in the installation's database.

## Product mark

| Item       | Value                                                                                                                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Concept    | A "T" built from five equal tenant blocks on a 32-unit grid. Three blocks form the crossbar, two form the stem. Short bridges connect them and leave small notches of negative space.            |
| Provenance | Original geometric design created for this repository on 2026-11-21. It is not derived from Microsoft or other brand assets. No trademark search or legal clearance has been done.               |
| Source     | `src/lib/brand-mark.ts` (single geometry for the React component, the static SVG and all rasters)                                                                                                |
| Component  | `BrandMark`, `BrandName` and `BrandLockup` in `src/components/brand.tsx`                                                                                                                         |
| Assets     | `public/icon.svg`, `public/favicon.ico` (16, 32, 48 px), `public/icon-192.png`, `public/icon-512.png` (transparent), `public/apple-icon.png` (180 px on an opaque white tile)                    |
| Generation | `npx tsx scripts/gen-brand-assets.ts` regenerates every asset with sharp. `--preview <file.png>` also writes a synthetic review sheet (favicon pixels, sidebar and sign-in lockups, both themes) |

Palette:

| Token / use     | Light                 | Dark      | Note                                  |
| --------------- | --------------------- | --------- | ------------------------------------- |
| `--brand-spine` | `#1f5fbf`             | `#6ea4f0` | Centre column; same as `--primary`    |
| `--brand-arm`   | `#5b8ddb`             | `#4a7fd0` | Crossbar arms                         |
| Static assets   | `#1f5fbf` / `#5b8ddb` |           | Favicons cannot follow the page theme |

Contrast against the page background is at least 3:1 for both parts in the app themes. The static favicon centre column is 3.06:1 on a dark (`#0f1318`) browser tab.

Accessibility: the mark is decorative (`aria-hidden`) because the visible "TenantOps" wordmark always accompanies it. The collapsed sidebar adds a screen-reader-only "TenantOps" label. Favicons are symbol only.

## Organization logo (installation branding)

Admin area, card "Organization logo". It is installation-level, like the footer organization name, so it also appears on pre-login pages. No workspace setting is ever used for unauthenticated visitors.

| Slot                      | Use                                                                              | Stored as                      |
| ------------------------- | -------------------------------------------------------------------------------- | ------------------------------ |
| Logo                      | Sign-in page (header and desktop brand panel) and the authenticated sidebar      | PNG, fit within 1200 x 600 px  |
| Logo for dark backgrounds | Optional. Shown instead of the logo in dark mode                                 | PNG, fit within 1200 x 600 px  |
| Square browser icon       | Optional. Replaces the TenantOps favicon. A wide logo is never used as a favicon | PNG, 256 x 256 px, transparent |

Behavior:

- A saved organization logo replaces the TenantOps T mark in the navigation header, on the sign-in page and in the settings previews: one active logo per position, never the logo and the T side by side. The TenantOps name stays as text everywhere, so the software is not misidentified. "Reset to TenantOps default" removes the uploads and restores the T. Saved uploads from earlier releases follow this rule without a new upload. The square browser icon is unchanged by this rule.
- Without a dark variant, the logo is shown on a neutral light plate in dark mode. It is never inverted or recolored.
- The aspect ratio is preserved. CSS bounds the rendered size.
- Selecting a file shows a local preview (browser object URL) labelled "also shown on the sign-in page". Nothing is sent until the admin presses Save.
- "Reset to TenantOps default" removes all three images after a confirmation dialog. The footer organization name and label are separate settings and are not changed by the reset.

Upload rules (enforced on the server in `src/server/branding/assets.ts`; the browser check is only a convenience):

- PNG, JPEG or WebP only. SVG, HTML, GIF and anything else are rejected.
- At most 1 MiB input, at most 2048 px per side and 4,194,304 decoded pixels.
- The declared MIME type, the file extension and the magic bytes must agree, and the decoder's format must match.
- Animated PNG (APNG) and animated WebP are rejected.
- Decoding uses sharp (libvips) with `failOn: "warning"` and a pixel limit. The image is re-encoded as PNG, which strips EXIF, XMP, IPTC and ICC metadata. Only the normalized bytes are stored. Output above 1 MiB is rejected.
- Icons must be square within 5 % and at least 32 px. Logos must be at least 16 px high.

Security:

- Saving and resetting require an active admin, MFA (local accounts) and a recent strong reauthentication, the same as other privileged admin actions. Requests pass the same-origin check and a bounded JSON body (base64, about 1.37 MiB plus envelope).
- Audit events `branding.asset_update` and `branding.asset_reset` record kind, size, dimensions and a 12-character content hash only. Image bytes and request bodies are never logged.
- Public delivery is `GET /api/branding/logo`, `/api/branding/logo-dark` and `/api/branding/icon` only. Each returns the stored PNG with a fixed `image/png` content type, `nosniff`, a sandboxing CSP, `Cross-Origin-Resource-Policy: same-origin` and an ETag. Only a request carrying the current `?v=` version is cached as immutable; anything else revalidates. Unknown kinds and missing images return 404. No file system path is involved.

Storage and recovery:

- Table `branding_assets` (migration `0003`), one row per kind, bytes in PostgreSQL. Uploads never go to `public/`, the checkout, an image layer or a container path, so they survive the read-only containers and container recreation.
- Database backups include the images; they are not encrypted, so the key ring is not needed to restore them. See [backup-restore.md](backup-restore.md).
- Container recreation with saved branding was owner-tested on a test installation. Logo bytes survive the automated restore drill (synthetic database copy) and are part of the recovery manifest's image hashes; the owner's Docker restore drill on a test installation passed its data comparison. No restore has been run on a production installation.

Provenance: operator-uploaded company marks are the uploading organization's assets. They stay runtime data, are never committed, and are not covered by this repository's notices. Tests and screenshots use synthetic sample logos generated in memory.

## Sign in with Microsoft button

`src/components/auth/microsoft-button.tsx` follows Microsoft's published guidance ([branding guidelines for applications](https://learn.microsoft.com/en-us/entra/identity-platform/howto-add-branding-in-apps), checked 2026-11-21): the unaltered four-square symbol and the colors, height and padding of Microsoft's light and dark button assets, with the localized label "Sign in with Microsoft" / "Mit Microsoft anmelden". It is rendered only when Entra sign-in is fully configured. TenantOps is not affiliated with or endorsed by Microsoft.
