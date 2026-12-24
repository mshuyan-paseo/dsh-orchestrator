/**
 * dsh CLI version contract. Managed overlays insert `@deepseek-ai/dsh-llm-pi-ai/provider` rows,
 * a module subpath first exported by dsh 0.3.0; dsh 0.2.x rejects it with
 * `ERR_PACKAGE_PATH_NOT_EXPORTED` and every managed `session/new` then fails with
 * `no adapter registered for provider "<supplier>"`. The plugin is verified against 0.3.0-rc.2
 * and re-verified on 0.3.0-rc.4 (drop-in; MIN_DSH_VERSION unchanged).
 */
export const MIN_DSH_VERSION = "0.3.0-rc.2";
/**
 * npm 11 does not run dependency install scripts by default, so the upgrade hint must allow-list
 * dsh's native-module scripts: @deepseek-ai/dsh-subprocess-local (postinstall spawn helper),
 * koffi, node-pty and protobufjs. The list is unchanged for 0.3.0-rc.4 (rc.2 install tree +
 * rc.4 package audit, dispatch 32B §5.4).
 */
export const DSH_NPM_PACKAGE = "@deepseek-ai/dsh";
export const DSH_ALLOW_SCRIPTS =
  "@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs";

/**
 * Build the user-run upgrade command for an exact npm dist-tag or version. Update notifications
 * pass their resolved `candidate` (DSH-02): a prerelease installed at rc.4 with `latest=rc.4` and
 * `next=rc.5` must NOT be told to run `@latest`, which would reinstall rc.4 forever. The old
 * minimum-version compatibility hint keeps `@latest` via DSH_UPGRADE_COMMAND below.
 */
export function buildDshUpgradeCommand(target: string): string {
  const spec = target.trim() || "latest";
  return `npm i -g ${DSH_NPM_PACKAGE}@${spec} --allow-scripts=${DSH_ALLOW_SCRIPTS}`;
}

export const DSH_UPGRADE_COMMAND = buildDshUpgradeCommand("latest");

interface ParsedVersion {
  core: [number, number, number];
  prerelease: string[];
}

function parse(version: string): ParsedVersion | null {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(version.trim());
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/** First semver token of `dsh --version` output (`0.3.0-rc.2`), or `null`. */
export function parseDshVersion(output: string): string | null {
  const match = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(output);
  return match ? match[1]! : null;
}

/** SemVer 2.0 precedence (build metadata ignored); unparseable input sorts lowest. */
export function compareDshVersions(left: string, right: string): number {
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return a ? 1 : b ? -1 : 0;
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i]! < b.core[i]! ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1;
  }
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i += 1) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) < Number(y) ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export type DshVersionAssessment =
  | { ok: true; version: string | null }
  | { ok: false; version: string | null; diagnostic: string };

export function assessDshVersion(output: string): DshVersionAssessment {
  const version = parseDshVersion(output);
  // An unrecognized banner (custom wrapper) is not proof of an old dsh; only a parsed version
  // below the minimum makes the provider unavailable.
  if (!version) return { ok: true, version: null };
  if (compareDshVersions(version, MIN_DSH_VERSION) < 0) {
    return {
      ok: false,
      version,
      diagnostic: `dsh ${version} 过旧：dsh-managed 需要 dsh >= ${MIN_DSH_VERSION}（provider row 托管接入），请运行 ${DSH_UPGRADE_COMMAND}。`,
    };
  }
  return { ok: true, version };
}

/** Appends the upgrade hint to the session error a pre-0.3.0 dsh produces for managed rows. */
export function explainDshCompatError(message: string): string {
  if (!/no adapter registered for provider/i.test(message) || message.includes(DSH_UPGRADE_COMMAND)) return message;
  return `${message}（若本机 dsh < ${MIN_DSH_VERSION}，其不支持托管所用的 provider row，请运行 ${DSH_UPGRADE_COMMAND}）`;
}

/** True when the version parses and carries a prerelease segment (e.g. `0.3.0-rc.4`). */
export function isPrereleaseDshVersion(version: string): boolean {
  const parsed = parse(version);
  return parsed !== null && parsed.prerelease.length > 0;
}

export type DshUpdateDecision =
  | { kind: "current" }
  | { kind: "available"; candidate: string }
  | { kind: "unknown" };

/**
 * Pure npm dist-tags comparison for `installation.checkForUpdates` (dispatch 44-Y / B1-2).
 * A prerelease install compares against the NEWER of `next` and `latest` (a stable release
 * outranks a same-core prerelease under SemVer 2.0); a stable install compares against
 * `latest` only. Unparseable installed versions or missing/unparseable tags degrade to
 * `unknown` — the caller surfaces that instead of throwing into the provider UI.
 */
export function resolveDshUpdateCandidate(
  installedVersion: string,
  distTags: { latest?: unknown; next?: unknown },
): DshUpdateDecision {
  if (!parse(installedVersion)) return { kind: "unknown" };
  const latest = typeof distTags.latest === "string" ? distTags.latest.trim() : "";
  const next = typeof distTags.next === "string" ? distTags.next.trim() : "";
  let candidate: string | null = null;
  if (isPrereleaseDshVersion(installedVersion)) {
    for (const tag of [next, latest]) {
      if (!tag || !parse(tag)) continue;
      if (candidate === null || compareDshVersions(tag, candidate) > 0) candidate = tag;
    }
  } else if (latest && parse(latest)) {
    candidate = latest;
  }
  if (!candidate) return { kind: "unknown" };
  return compareDshVersions(installedVersion, candidate) >= 0
    ? { kind: "current" }
    : { kind: "available", candidate };
}
