"use client";
import * as React from "react";
import { DropdownMenu as M } from "radix-ui";
import { cn } from "@/lib/utils";

export const Menu = M.Root;
export const MenuTrigger = M.Trigger;

export function MenuContent({
  children,
  align = "end",
  label,
}: {
  children: React.ReactNode;
  align?: "start" | "end";
  label?: string;
}) {
  return (
    <M.Portal>
      <M.Content
        aria-label={label}
        align={align}
        sideOffset={6}
        className="z-50 min-w-48 rounded-md border border-border bg-surface p-1 shadow-lg"
      >
        {children}
      </M.Content>
    </M.Portal>
  );
}

export function MenuItem({ className, ...p }: React.ComponentProps<typeof M.Item>) {
  return (
    <M.Item
      className={cn(
        "flex cursor-pointer select-none items-center gap-2 rounded px-2 py-1.5 text-sm outline-none data-[highlighted]:bg-surface-muted [&_svg]:size-4",
        className,
      )}
      {...p}
    />
  );
}

export function MenuRadioGroup(p: React.ComponentProps<typeof M.RadioGroup>) {
  return <M.RadioGroup {...p} />;
}

export function MenuRadioItem({ className, children, ...p }: React.ComponentProps<typeof M.RadioItem>) {
  return (
    <M.RadioItem
      className={cn(
        "flex cursor-pointer select-none items-center gap-2 rounded px-2 py-1.5 text-sm outline-none data-[highlighted]:bg-surface-muted data-[state=checked]:font-semibold",
        className,
      )}
      {...p}
    >
      <M.ItemIndicator className="w-3 text-primary" aria-hidden>
        *
      </M.ItemIndicator>
      {children}
    </M.RadioItem>
  );
}

export function MenuLabel({ className, ...p }: React.ComponentProps<typeof M.Label>) {
  return (
    <M.Label className={cn("px-2 py-1.5 text-xs font-semibold text-muted-foreground", className)} {...p} />
  );
}

export const MenuSeparator = () => <M.Separator className="my-1 h-px bg-border" />;
