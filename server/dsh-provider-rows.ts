/**
 * dsh >= 0.3.0 provider-row composition (`@deepseek-ai/dsh-llm-pi-ai/provider`).
 *
 * dsh 0.3.0 lets a composition layer add one pi-ai route as its own plugin row instead of
 * restating the `llm-pi-ai` adapter row's `providers` dictionary. Precedence is positional:
 * "the declaration that comes last in the composed entry list is in effect, and the dict takes
 * the position of the adapter's row". The adapter row lives in the `dsh-base` bundle, so a
 * dictionary entry — even one written by a later `--patch` overlay — loses to ANY provider row of
 * the same route key in the profile patch, the home patch or the overlay. Measured on dsh
 * 0.3.0-rc.2: a home-patch row for route `mockp` silently overrode a `--patch` dictionary entry
 * for `mockp`, sending managed traffic straight to the row's endpoint and bypassing the local
 * proxy. Managed overlays therefore insert rows (last in the composed list, so authoritative),
 * and every reader of the user's layers resolves dictionary entries first and rows on top.
 */
import { buildManagedProvidersPatchObject } from "./supplier-store.ts";
import type { SupplierRegistryDocument, ManagedSupplierConfig } from "../shared/suppliers.ts";

/** Module specifier of the dsh 0.3.0 provider-row plugin. */
export const DSH_PROVIDER_ROW_PLUGIN = "@deepseek-ai/dsh-llm-pi-ai/provider";

/** Row-id prefix of routes the plugin owns in a per-session overlay or an exported home patch. */
export const MANAGED_PROVIDER_ROW_PREFIX = "dsh-orch-provider-";
/** Row-id prefix of proxied copies of the user's own routes (non-managed overlay). */
export const PROXIED_PROVIDER_ROW_PREFIX = "dsh-orch-proxy-";

export interface ProviderRow {
  id: string;
  name: typeof DSH_PROVIDER_ROW_PLUGIN;
  config: Record<string, unknown> & { provider: string };
}

export type RouteProfile = Record<string, unknown>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function providerRowId(prefix: string, routeKey: string): string {
  return `${prefix}${routeKey.replace(/[^A-Za-z0-9._-]/g, "_")}`;
}

/** Wraps one route profile as a provider row (flat config: `provider` + the profile fields). */
export function toProviderRow(prefix: string, routeKey: string, profile: RouteProfile): ProviderRow {
  const { provider: _ignored, ...fields } = profile;
  return { id: providerRowId(prefix, routeKey), name: DSH_PROVIDER_ROW_PLUGIN, config: { provider: routeKey, ...fields } };
}

/** Provider rows for every enabled managed supplier, in supplier order. */
export function buildManagedProviderRows(
  document: Pick<SupplierRegistryDocument, "suppliers">,
  secrets: Readonly<Record<string, string>>,
  rewriteBaseUrl?: (supplier: ManagedSupplierConfig) => string,
  resolveApiKeyEnv?: (supplier: ManagedSupplierConfig, hasSecret: boolean) => string | undefined,
  options?: { stripHeaders?: boolean },
): ProviderRow[] {
  const profiles = buildManagedProvidersPatchObject(document, secrets, rewriteBaseUrl, resolveApiKeyEnv, options);
  return Object.entries(profiles).map(([routeKey, profile]) =>
    toProviderRow(MANAGED_PROVIDER_ROW_PREFIX, routeKey, profile as RouteProfile),
  );
}

/** True for a parsed patch entry that is a provider row (inserted form). */
export function isProviderRow(value: unknown): value is ProviderRow {
  return (
    isPlainRecord(value) &&
    value.name === DSH_PROVIDER_ROW_PLUGIN &&
    isPlainRecord(value.config) &&
    typeof value.config.provider === "string" &&
    value.config.provider.trim().length > 0
  );
}

/**
 * Resolves the effective pi-ai routes of ordered patch layers (profile patch, then home patch)
 * with dsh 0.3.0 semantics:
 *
 * 1. Dictionary: a layer entry `- id: llm-pi-ai` (or an inserted `llm-pi-ai` row) replaces the
 *    adapter row's whole `config` (dsh-app-boot shallow-replaces `target.config`), so the last
 *    layer that sets it decides the dictionary.
 * 2. Rows: every provider row (inserted, or a later `- id: <row id>` config patch of a known row)
 *    overrides the dictionary entry of its route; among rows the last one wins.
 *
 * Returned profiles are deep clones keyed by route; `rowRoutes` lists routes decided by a row.
 */
export function resolveEffectiveRoutes(layers: readonly (readonly unknown[])[]): {
  routes: Map<string, RouteProfile>;
  rowRoutes: Set<string>;
  hasDictionary: boolean;
} {
  let dictionary: Record<string, unknown> | null = null;
  const rows = new Map<string, { routeKey: string; profile: RouteProfile }>();
  const rowOrder: string[] = [];
  const touchRow = (rowId: string, routeKey: string, profile: RouteProfile) => {
    rows.set(rowId, { routeKey, profile });
    const at = rowOrder.indexOf(rowId);
    if (at >= 0) rowOrder.splice(at, 1);
    rowOrder.push(rowId);
  };
  const applyAdapterConfig = (config: unknown) => {
    dictionary = isPlainRecord(config) && isPlainRecord(config.providers) ? config.providers : {};
  };

  for (const entries of layers) {
    for (const raw of entries) {
      if (!isPlainRecord(raw)) continue;
      if (Array.isArray(raw.insert)) {
        for (const inserted of raw.insert) {
          if (!isPlainRecord(inserted)) continue;
          if (inserted.id === "llm-pi-ai") {
            applyAdapterConfig(inserted.config);
          } else if (isProviderRow(inserted)) {
            const { provider, ...profile } = inserted.config;
            touchRow(typeof inserted.id === "string" ? inserted.id : `#${rowOrder.length}`, provider.trim(), profile);
          }
        }
        continue;
      }
      if (raw.id === "llm-pi-ai") {
        if (Object.hasOwn(raw, "config")) applyAdapterConfig(raw.config);
        continue;
      }
      if (typeof raw.id === "string" && rows.has(raw.id) && isPlainRecord(raw.config)) {
        const config = raw.config;
        const routeKey = typeof config.provider === "string" && config.provider.trim() ? config.provider.trim() : null;
        if (!routeKey) continue;
        const { provider: _ignored, ...profile } = config;
        touchRow(raw.id, routeKey, profile);
      }
    }
  }

  const routes = new Map<string, RouteProfile>();
  const finalDictionary = dictionary as Record<string, unknown> | null;
  if (finalDictionary) {
    for (const [routeKey, profile] of Object.entries(finalDictionary)) {
      if (isPlainRecord(profile)) routes.set(routeKey, structuredClone(profile));
    }
  }
  const rowRoutes = new Set<string>();
  for (const rowId of rowOrder) {
    const row = rows.get(rowId)!;
    routes.set(row.routeKey, structuredClone(row.profile));
    rowRoutes.add(row.routeKey);
  }
  return { routes, rowRoutes, hasDictionary: finalDictionary !== null };
}
