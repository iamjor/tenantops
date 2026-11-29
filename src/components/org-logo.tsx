import * as React from "react";
import { cn } from "@/lib/utils";
import type { PublishedBranding } from "@/lib/branding";
import { BrandMark, BrandName } from "@/components/brand";

/**
 * Admin-uploaded organization logo (installation branding). With a dark variant the matching
 * image is shown per theme; without one, the light logo sits on a neutral plate in dark mode
 * instead of being inverted or recolored. Width/height come from the stored image, so the aspect
 * ratio is preserved while CSS bounds the rendered size. The hidden variant is display:none and is
 * therefore not announced twice.
 */
export function OrgLogo({
  branding,
  alt,
  className,
  imgClassName = "max-h-8 max-w-[11rem]",
}: {
  branding: PublishedBranding;
  alt: string;
  className?: string;
  imgClassName?: string;
}) {
  const { logo, logo_dark: dark } = branding;
  if (!logo) return null;
  const img = (a: NonNullable<typeof logo>, extra?: string) => (
    // eslint-disable-next-line @next/next/no-img-element -- same-origin, versioned, already normalized
    <img
      src={a.url}
      alt={alt}
      data-brand="logo"
      width={a.width}
      height={a.height}
      decoding="async"
      className={cn("block h-auto w-auto object-contain", imgClassName, extra)}
    />
  );
  if (dark)
    return (
      <span className={cn("inline-flex items-center", className)}>
        {img(logo, "dark:hidden")}
        {img(dark, "hidden dark:block")}
      </span>
    );
  return (
    <span
      className={cn("inline-flex items-center rounded-md dark:bg-logo-plate dark:px-2 dark:py-1", className)}
    >
      {img(logo)}
    </span>
  );
}

/**
 * The single identity mark: a saved organization logo replaces the TenantOps T mark (one active
 * logo per position, never both); without one the T is shown. The TenantOps product name is kept
 * as text in both cases. The dark variant is used in dark mode when uploaded, otherwise the main
 * logo on a readable plate.
 */
export function BrandIdentity({
  branding,
  alt,
  markClassName,
  imgClassName,
  nameClassName,
  nameAs,
  children,
}: {
  branding: PublishedBranding;
  alt: string;
  markClassName?: string;
  imgClassName?: string;
  nameClassName?: string;
  /** Render the product name through a custom element (for example a styled heading text). */
  nameAs?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      {branding.logo ? (
        <OrgLogo branding={branding} alt={alt} imgClassName={imgClassName} />
      ) : (
        <BrandMark className={markClassName} />
      )}
      {nameAs ?? <BrandName className={nameClassName} />}
      {children}
    </span>
  );
}
