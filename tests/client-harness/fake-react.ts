export { useState, useRef, useMemo, useCallback, useEffect } from "./runtime.ts";

export const Fragment = "Fragment";

export function createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): unknown {
  return { type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children }, key: null };
}
