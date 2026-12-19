import { execCommand } from "@getpaseo/plugin/server";
import type {
  ProviderInstallationContext,
  ProviderInspection,
  ProviderUpdateCheck,
  ProviderUpdateCheckContext,
} from "@getpaseo/plugin/server/provider";
import { DSH_UPGRADE_COMMAND, parseDshVersion, resolveDshUpdateCandidate } from "./dsh-version.ts";
import { createResponseDecompressor, openProxiedHttpRequest } from "./upstream-proxy.ts";

/**
 * 0.22.0 `installation` surface for dsh-managed (dispatch 44-Y / B1-2).
 *
 * - `inspect` probes the SAME daemon-resolved launch a session would use (custom
 *   binaries / provider overrides / per-host runtime layouts all flow through
 *   `context.launch`), mirroring `status()`; an unresolved executable is reported
 *   honestly as not_installed.
 * - `checkForUpdates` reads npm dist-tags through the shared proxy-aware HTTP helper
 *   and the pure SemVer decision in dsh-version.ts. Network failures, timeouts and
 *   uncomparable versions degrade to `unknown` — never a throw into the provider UI.
 * - `update` is deliberately NOT implemented: hosts have different install layouts and
 *   an upgrade would interrupt running DSH sessions (including the orchestrator's own).
 *   `installUrl` / `updateUrl` point at the public npm package page instead.
 */

export const DSH_NPM_PACKAGE_URL = "https://www.npmjs.com/package/@deepseek-ai/dsh";
const DSH_DIST_TAGS_URL = "https://registry.npmjs.org/-/package/@deepseek-ai%2Fdsh/dist-tags";
const INSPECT_TIMEOUT_MS = 5_000;
const DIST_TAGS_TIMEOUT_MS = 10_000;
const MAX_DIST_TAGS_BYTES = 256 * 1024;
const ERROR_MESSAGE_LIMIT = 200;

/** Sanitized failure text: message only (no stack/objects), bounded length. */
function cappedMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > ERROR_MESSAGE_LIMIT ? `${message.slice(0, ERROR_MESSAGE_LIMIT)}…` : message;
}

export async function inspectDshInstallation(
  context: ProviderInstallationContext,
  exec: typeof execCommand = execCommand,
): Promise<ProviderInspection> {
  const launch = context.launch;
  // The daemon resolves overrides before calling us; `resolved: false` means the
  // executable was not found. No launch at all cannot confirm an installation.
  if (!launch || !launch.resolved) return { status: "not_installed" };
  try {
    const { stdout } = await exec(launch.command, ["--version"], {
      env: launch.env,
      timeout: INSPECT_TIMEOUT_MS,
      maxBuffer: 8192,
      signal: context.signal,
    });
    const version = parseDshVersion(stdout);
    // An unrecognized banner (custom wrapper) is still an installation; the version
    // is simply unknown, exactly like assessDshVersion's tolerance in status().
    return version ? { status: "installed", version } : { status: "installed" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return { status: "not_installed" };
    // The executable resolved but the probe failed (crash/timeout/abort): it exists,
    // its version is unknown. Never claim not_installed for a present binary.
    return { status: "installed" };
  }
}

export interface FetchDistTagsOptions {
  env?: Readonly<Record<string, string | undefined>>;
  timeoutMs?: number;
  /** Test seam: point at a local registry stub. */
  url?: string;
}

/**
 * Reads ONLY the dist-tags document (small, stable) instead of the full packument.
 * Honors HTTP(S)_PROXY/NO_PROXY via the shared helper, the caller's abort signal, and
 * a whole-request timeout. Rejects on any failure; the caller maps that to `unknown`.
 */
export function fetchDshDistTags(signal: AbortSignal, options?: FetchDistTagsOptions): Promise<Record<string, string>> {
  const timeoutMs = options?.timeoutMs ?? DIST_TAGS_TIMEOUT_MS;
  const env = options?.env ?? process.env;
  const targetUrl = new URL(options?.url ?? DSH_DIST_TAGS_URL);
  return new Promise<Record<string, string>>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("npm dist-tags 查询已取消"));
      return;
    }
    let settled = false;
    let cancelOutbound: () => void = () => {};

    const overallTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cancelOutbound();
      reject(new Error(`查询 npm dist-tags 超时（${timeoutMs}ms）`));
    }, timeoutMs);
    overallTimer.unref?.();

    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      signal.removeEventListener("abort", onAbort);
      cancelOutbound();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const finishOk = (tags: Record<string, string>) => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      signal.removeEventListener("abort", onAbort);
      resolve(tags);
    };
    const onAbort = () => finishError(new Error("npm dist-tags 查询已取消"));
    signal.addEventListener("abort", onAbort, { once: true });

    cancelOutbound = openProxiedHttpRequest({
      targetUrl,
      method: "GET",
      headers: { accept: "application/json" },
      timeoutMs,
      env,
      selfPort: null,
      onResponse: (res) => {
        const statusCode = res.statusCode ?? 502;
        const decompressor = createResponseDecompressor(res.headers);
        const stream: NodeJS.ReadableStream = decompressor ? res.pipe(decompressor) : res;
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        stream.on("data", (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_DIST_TAGS_BYTES) {
            res.destroy();
            finishError(new Error("npm dist-tags 响应体积过大"));
            return;
          }
          chunks.push(chunk);
        });
        stream.on("end", () => {
          if (statusCode !== 200) {
            finishError(new Error(`npm registry 返回 HTTP ${statusCode}`));
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw new Error("npm dist-tags 响应不是 JSON 对象");
            }
            const tags: Record<string, string> = {};
            for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
              if (typeof value === "string") tags[key] = value;
            }
            finishOk(tags);
          } catch (error) {
            finishError(error);
          }
        });
        stream.on("error", finishError);
        if (decompressor) res.on("error", finishError);
      },
      onError: finishError,
      onClientRequest: (clientReq) => {
        clientReq.end();
      },
    });
  });
}

export async function checkDshUpdates(
  context: ProviderUpdateCheckContext,
  fetchTags: (signal: AbortSignal) => Promise<Record<string, string>> = fetchDshDistTags,
): Promise<ProviderUpdateCheck> {
  const installed = context.installedVersion?.trim();
  if (!installed || !parseDshVersion(installed)) {
    return { status: "unknown", message: "无法识别已安装的 DSH 版本，暂不能检查更新" };
  }
  let tags: Record<string, string>;
  try {
    tags = await fetchTags(context.signal);
  } catch (error) {
    return { status: "unknown", message: `查询 npm registry 失败：${cappedMessage(error)}` };
  }
  const decision = resolveDshUpdateCandidate(installed, tags);
  if (decision.kind === "unknown") {
    return { status: "unknown", message: "npm dist-tags 缺少可比较的版本" };
  }
  if (decision.kind === "current") {
    return { status: "current" };
  }
  return {
    status: "available",
    versions: [decision.candidate],
    message: `发现新版本 ${decision.candidate}；升级可运行 ${DSH_UPGRADE_COMMAND}（会打断运行中的 DSH 会话，插件不代为执行）`,
  };
}