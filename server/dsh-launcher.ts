import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { atomicWriteFileWithRetry } from "./atomic-fs.ts";

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

function isWindowsCommandScript(executablePath: string): boolean {
  const extension = extname(executablePath).toLowerCase();
  return process.platform === "win32" && (extension === ".cmd" || extension === ".bat");
}

export function shouldUseWindowsShell(command: string): boolean {
  if (isWindowsCommandScript(command)) return true;
  return process.platform === "win32" && !hasPathSeparator(command) && !extname(command);
}

/**
 * Quotes an argument for `cmd.exe /d /s /c "..."` without inserting `^` inside double quotes
 * (inside quotes, `cmd.exe` treats `^` literally and corrupts paths like `Program Files (x86)`).
 */
export function quoteWindowsCmdArg(value: string): string {
  if (process.platform !== "win32") return value;
  if (value.length === 0 || /[\s"&|<>()^,;!=%]/u.test(value)) {
    const escaped = value
      .replace(/(\\*)"/g, (_match, slashes) => `${slashes}${slashes}\\"`)
      .replace(/(\\+)$/u, (slashes) => `${slashes}${slashes}`);
    return `"${escaped}"`;
  }
  return value;
}

const LAUNCHER_LINES: readonly string[] = [
  'import { execFile, spawn } from "node:child_process";',
  'import { extname } from "node:path";',
  "",
  "function hasPathSeparator(value) {",
  '  return value.includes("/") || value.includes("\\\\");',
  "}",
  "",
  "function isWindowsCommandScript(executablePath) {",
  "  const extension = extname(executablePath).toLowerCase();",
  '  return process.platform === "win32" && (extension === ".cmd" || extension === ".bat");',
  "}",
  "",
  "function shouldUseWindowsShell(command) {",
  "  if (isWindowsCommandScript(command)) return true;",
  '  return process.platform === "win32" && !hasPathSeparator(command) && !extname(command);',
  "}",
  "",
  "function quoteWindowsCmdArg(value) {",
  '  if (process.platform !== "win32") return value;',
  '  if (value.length === 0 || /[\\s"&|<>()^,;!=%]/u.test(value)) {',
  "    const escaped = value",
  "      .replace(/(\\\\*)\"/g, (_match, slashes) => slashes + slashes + '\\\\\"')",
  "      .replace(/(\\\\+)$/u, (slashes) => slashes + slashes);",
  "    return '\"' + escaped + '\"';",
  "  }",
  "  return value;",
  "}",
  "",
  "const [, , targetCmd, ...baseArgs] = process.argv;",
  "",
  "if (!targetCmd) {",
  '  process.stderr.write("dsh-launcher: missing target executable argument\\n");',
  "  process.exit(2);",
  "}",
  "",
  "const patchFile = process.env.DSH_ORCH_PATCH_FILE?.trim();",
  'const stripElectronEnv = process.env.DSH_ORCH_STRIP_ELECTRON_ENV === "1";',
  "const childEnv = { ...process.env };",
  "delete childEnv.DSH_ORCH_PATCH_FILE;",
  "delete childEnv.DSH_ORCH_STRIP_ELECTRON_ENV;",
  "if (stripElectronEnv) {",
  "  delete childEnv.ELECTRON_RUN_AS_NODE;",
  "}",
  "",
  'const finalArgs = patchFile ? [...baseArgs, "--patch", patchFile] : [...baseArgs];',
  'const isWindows = process.platform === "win32";',
  "const shell = shouldUseWindowsShell(targetCmd);",
  "",
  "const child =",
  "  isWindows && shell",
  '    ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", \'"\' + [targetCmd, ...finalArgs].map(quoteWindowsCmdArg).join(" ") + \'"\'], {',
  "        env: childEnv,",
  '        stdio: "inherit",',
  "        windowsVerbatimArguments: true,",
  "        windowsHide: true,",
  "      })",
  "    : spawn(targetCmd, finalArgs, {",
  "        env: childEnv,",
  '        stdio: "inherit",',
  "        shell: false,",
  "        windowsHide: true,",
  "      });",
  "",
  "let exiting = false;",
  "const forwardSignal = (signal) => {",
  "  if (exiting) return;",
  "  exiting = true;",
  '  if (process.platform !== "win32") {',
  "    child.kill(signal);",
  "    return;",
  "  }",
  "  if (child.pid !== undefined) {",
  '    execFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, (err) => {',
  '      if (err) process.stderr.write("dsh-launcher: taskkill failed for PID " + child.pid + ": " + err.message + "\\n");',
  "    });",
  "  }",
  "};",
  "",
  'process.on("SIGTERM", () => forwardSignal("SIGTERM"));',
  'process.on("SIGINT", () => forwardSignal("SIGINT"));',
  "",
  'child.on("error", (err) => {',
  '  process.stderr.write("dsh-launcher: failed to spawn " + targetCmd + ": " + err.message + "\\n");',
  "  process.exit(1);",
  "});",
  "",
  "const SIGNAL_EXIT_CODES = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };",
  "",
  'child.on("close", (code, signal) => {',
  '  if (typeof code === "number") {',
  "    process.exit(code);",
  "  }",
  "  if (signal) {",
  '    process.stderr.write("dsh-launcher: child terminated by signal " + signal + " (exit code null)\\n");',
  "    process.exit(128 + (SIGNAL_EXIT_CODES[signal] || 1));",
  "  }",
  "  process.exit(0);",
  "});",
];

/**
 * Self-contained zero-dependency Node launcher written on demand into `patchDir`,
 * immune to Paseo CJS/ESM plugin bundling (`import.meta.url === undefined`) and nested node_modules resolution.
 */
export const DSH_LAUNCHER_SOURCE = `${LAUNCHER_LINES.join("\n")}\n`;

export async function ensureLauncherFile(launcherPath: string): Promise<void> {
  try {
    const existing = await readFile(launcherPath, "utf8");
    if (existing === DSH_LAUNCHER_SOURCE) return;
  } catch {
    // Missing or unreadable file will be written below.
  }
  // Atomic temp-file + rename so concurrent workspace upgrades never observe a half-written launcher.
  await atomicWriteFileWithRetry(launcherPath, DSH_LAUNCHER_SOURCE, { mode: 0o600, dirMode: 0o700 });
}
