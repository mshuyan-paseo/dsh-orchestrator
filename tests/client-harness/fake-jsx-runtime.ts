export const Fragment = "Fragment";

export function jsx(type: unknown, props: Record<string, unknown>, key?: unknown): unknown {
  return { type, props: props ?? {}, key: key ?? null };
}

export const jsxs = jsx;
