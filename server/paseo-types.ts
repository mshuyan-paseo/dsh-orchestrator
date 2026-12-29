import type { PluginServerContext } from "@getpaseo/plugin/server";

/**
 * The host-provided Paseo API type for a Paseo >=0.23.0 plugin.
 *
 * Keeping the alias on the plugin SDK contract avoids a direct @getpaseo/client
 * dependency in this repository (the plugin SDK owns the peer type).
 */
export type PaseoApi = PluginServerContext["paseo"];
