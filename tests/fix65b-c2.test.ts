// Dispatch 65-B (C2) red baseline: R2-G2-02. Every dsh server/entry error-log exit must go through
// the repo sanitizer (sanitizeLogText: redact + cap), never dump a raw error object (stack, unlimited
// length, unredacted). This static invariant scan reproduces the unconverged exits before the fix and
// turns green once all of them are converged. Mirrors the shared C2 gate planned in dispatch 65-E.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// A console.warn/error/log call whose final argument is a bare error object/identifier (not a
// sanitized template interpolation). [^;]*? keeps the match inside one statement (multi-line ok).
const RAW_DUMP = /console\.(warn|error|log)\([^;]*?,\s*(err|error|saveError|result\.reason|event\.error)\s*\)/g;

test("R2-G2-02 no raw error-object dumps in dsh server/entry log exits (C2 convergence)", async () => {
  const files = ["index.server.ts"];
  for (const f of await readdir(join(root, "server"))) if (f.endsWith(".ts")) files.push(join("server", f));
  const hits: string[] = [];
  for (const rel of files) {
    const src = await readFile(join(root, rel), "utf8");
    for (const m of src.matchAll(RAW_DUMP)) {
      const line = src.slice(0, m.index).split("\n").length;
      hits.push(`${rel}:${line}`);
    }
  }
  assert.deepEqual(hits, [], `raw error-object log dumps must converge to sanitizeLogText: ${hits.join(", ")}`);
});