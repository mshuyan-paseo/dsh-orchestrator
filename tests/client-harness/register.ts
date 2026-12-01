/**
 * Installs synchronous module hooks so the TSX settings screen can be imported under `node --test`:
 * - react / react-native / Paseo client SDK specifiers are redirected to the test fakes;
 * - .tsx sources are transpiled with the repo's TypeScript dependency (node strips types but not JSX);
 * - extensionless relative imports emitted by the transpiled screen resolve to their .ts/.tsx files.
 */
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
const fakeModules = new Map<string, string>([
  ["react", pathToFileURL(join(here, "fake-react.ts")).href],
  ["react/jsx-runtime", pathToFileURL(join(here, "fake-jsx-runtime.ts")).href],
  ["react-native", pathToFileURL(join(here, "fake-react-native.ts")).href],
  ["@getpaseo/plugin/client", pathToFileURL(join(here, "fake-plugin-client.ts")).href],
  ["@getpaseo/plugin/client/ui", pathToFileURL(join(here, "fake-plugin-ui.ts")).href],
]);

let registered = false;

export function installClientTestHooks(): void {
  if (registered) return;
  registered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const fake = fakeModules.get(specifier);
      if (fake) return { url: fake, shortCircuit: true };
      if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier) && context.parentURL?.endsWith(".tsx")) {
        const base = new URL(specifier, context.parentURL).href;
        for (const candidate of [`${base}.ts`, `${base}.tsx`]) {
          try {
            return nextResolve(candidate, context);
          } catch {
            // Try the next extension.
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.endsWith(".tsx")) {
        const filePath = fileURLToPath(url);
        const source = readFileSync(filePath, "utf8");
        const transpiled = ts.transpileModule(source, {
          fileName: filePath,
          compilerOptions: {
            jsx: ts.JsxEmit.ReactJSX,
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2020,
          },
        });
        return { format: "module", source: transpiled.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}
