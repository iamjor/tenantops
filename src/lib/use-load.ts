"use client";
import * as React from "react";

/**
 * Runs an async loader after mount and whenever it (or `key`) changes. The call is deferred to a
 * microtask so state updates happen in an async callback, not synchronously in the effect body.
 */
export function useLoad(load: () => unknown, key?: unknown) {
  React.useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void load();
    });
    return () => {
      active = false;
    };
  }, [load, key]);
}
