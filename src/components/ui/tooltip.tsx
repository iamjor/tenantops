"use client";
import * as React from "react";
import { Tooltip as T } from "radix-ui";

export function TooltipProvider({ children }: { children: React.ReactNode }) {
  return <T.Provider delayDuration={300}>{children}</T.Provider>;
}

export function Tooltip({ label, children }: { label: string; children: React.ReactElement }) {
  return (
    <T.Root>
      <T.Trigger asChild>{children}</T.Trigger>
      <T.Portal>
        <T.Content
          sideOffset={6}
          className="z-[60] max-w-xs rounded-md bg-foreground px-2 py-1 text-xs text-background shadow"
        >
          {label}
        </T.Content>
      </T.Portal>
    </T.Root>
  );
}
