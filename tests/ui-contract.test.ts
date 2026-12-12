import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { checkUiContract } from "../scripts/check-ui-contract.mjs";

/**
 * COMMON-R6 §6 / ADOPTION §5 unit coverage for the canonical-v3 STATIC fast-hint gate.
 * v3 retains only the zero-false-positive literal/direct-structure rules U1/U3/U4/U5a.
 * The former static U2 ("nearest JSX ancestor") and U5b ("component root multi-row Fragment")
 * rules are REMOVED in v3 — those classes are covered by construction by the runtime G2
 * structure checks in tests/ui-structure/ (rendered host tree), so this file must not re-add
 * them. Scenarios: ① real plugin source clean; ② one violating fixture per retained rule with
 * exact lines; ③ compliant compositions produce no false positives; ④ removed-rule classes are
 * no longer flagged statically; ⑤ local-module reachability and server-only exclusion.
 */

async function makeFixture(t: TestContext, files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-ui-contract-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  for (const [name, content] of Object.entries(files)) {
    const target = join(dir, name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  return dir;
}

/** 1-based line of the first fixture line containing the marker. */
function lineOf(source: string, marker: string): number {
  const index = source.split("\n").findIndex((line) => line.includes(marker));
  assert.ok(index >= 0, `marker not found in fixture: ${marker}`);
  return index + 1;
}

test("ui-contract: ① real dsh-orchestrator client source is clean (v3 fast hint U1/U3/U4/U5a)", () => {
  const result = checkUiContract();
  assert.deepEqual(result.violations, []);
  assert.ok(result.scanned.length >= 3, "client entry graph must include the settings screens");
  assert.ok(result.scanned.some((file) => file.endsWith("index.client.tsx")));
  assert.ok(result.scanned.some((file) => file.endsWith("supplier-manager.tsx")));
  assert.ok(result.scanned.some((file) => file.endsWith("settings-screen.tsx")));
});

test("ui-contract: ② U1 — SettingsSection.trailing is caught (v3-r3: slot + literal row inside)", async (t) => {
  const source = [
    'import { SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture() {",
    "  return (",
    '    <SettingsSection title="t" trailing={<SettingsRow label="action" />}>',
    '      <SettingsCard><SettingsRow label="body" /></SettingsCard>',
    "    </SettingsSection>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  // v3-r3 broadened U1: the trailing attribute itself AND the literal SettingsRow inside it.
  assert.equal(result.violations.length, 2);
  assert.ok(result.violations.every((v) => v.rule === "U1"));
  assert.ok(result.violations.every((v) => v.line === lineOf(source, "trailing=")));
  assert.ok(result.violations[0]!.file.endsWith("index.client.tsx"));
});

test("ui-contract: ② U1 — literal SettingsCard inside info slot is caught (v3-r3 B1)", async (t) => {
  const source = [
    'import { SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture() {",
    "  return (",
    '    <SettingsSection title="t" info={<SettingsCard><SettingsRow label="x" /></SettingsCard>}>',
    '      <SettingsCard><SettingsRow label="body" /></SettingsCard>',
    "    </SettingsSection>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0]!.rule, "U1");
  assert.equal(result.violations[0]!.line, lineOf(source, "info="));
  assert.match(result.violations[0]!.message, /info/);
});

test("ui-contract: ② U3 — empty and whitespace-only labels are caught with exact lines", async (t) => {
  const source = [
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture() {",
    "  return (",
    "    <SettingsCard>",
    '      <SettingsRow label="" />',
    '      <SettingsRow label="   " />',
    '      <SettingsRow label={" "} />',
    '      <SettingsRow label="ok" />',
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 3);
  assert.ok(result.violations.every((v) => v.rule === "U3"));
  assert.deepEqual(
    result.violations.map((v) => v.line),
    [lineOf(source, 'label=""'), lineOf(source, 'label="   "'), lineOf(source, 'label={" "}')],
  );
});

test("ui-contract: ② U4 — nested SettingsCard is caught at any JSX depth", async (t) => {
  const source = [
    'import { View } from "react-native";',
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture() {",
    "  return (",
    "    <SettingsCard>",
    "      <View>",
    "        <SettingsCard>",
    '          <SettingsRow label="inner" />',
    "        </SettingsCard>",
    "      </View>",
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  // Only the nested card (U4) is a retained static rule; the inner row's position is a runtime
  // G2 concern, not a static one.
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0]!.rule, "U4");
  const innerCardLine = source
    .split("\n")
    .map((line, index) => (line.includes("<SettingsCard>") ? index + 1 : 0))
    .filter((line) => line > 0)
    .at(-1)!;
  assert.equal(result.violations[0]!.line, innerCardLine);
});

test("ui-contract: ② U5a — conditional Fragment with two rows in a card child slot is caught", async (t) => {
  const source = [
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture({ cond }: { cond: boolean }) {",
    "  return (",
    "    <SettingsCard>",
    "      {cond && (",
    "        <>",
    '          <SettingsRow label="a" />',
    '          <SettingsRow label="b" />',
    "        </>",
    "      )}",
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0]!.rule, "U5");
  assert.equal(result.violations[0]!.line, lineOf(source, "<>"));
  assert.match(result.violations[0]!.message, /divider/i);
});

test("ui-contract: ② U5a — .map callback returning a Fragment with two rows is caught", async (t) => {
  const source = [
    'import { Fragment } from "react";',
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture({ items }: { items: string[] }) {",
    "  return (",
    "    <SettingsCard>",
    "      {items.map((item) => (",
    "        <Fragment key={item}>",
    "          <SettingsRow label={item} />",
    '          <SettingsRow label={`${item}-2`} />',
    "        </Fragment>",
    "      ))}",
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0]!.rule, "U5");
  assert.equal(result.violations[0]!.line, lineOf(source, "<Fragment key={item}>"));
});

test("ui-contract: ③ compliant compositions produce no false positives (§5.4 forms)", async (t) => {
  const source = [
    'import { Fragment } from "react";',
    'import { Icon, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch, SidebarRow } from "@getpaseo/plugin/client/ui";',
    "function CustomAction() {",
    '  return <SettingsAction label="root action" actionLabel="go" onPress={() => {}} />;',
    "}",
    "function WholeCard() {",
    "  return (",
    "    <SettingsCard>",
    '      <SettingsRow label="card-a" />',
    '      <SettingsRow label="card-b" />',
    "    </SettingsCard>",
    "  );",
    "}",
    "export default function Fixture({ cond, items }: { cond: boolean; items: string[] }) {",
    "  return (",
    '    <SettingsSection title="t">',
    "      <SettingsCard>",
    "        <Fragment>",
    '          {cond && <SettingsSwitch label="x" value={cond} onValueChange={() => {}} />}',
    "        </Fragment>",
    '        {cond && <SettingsRow label="own-condition" />}',
    '        {cond ? <SettingsRow label="yes" /> : <SettingsRow label="no" />}',
    '        {cond && [<SettingsRow key="a" label="arr-a" />, <SettingsRow key="b" label="arr-b" />]}',
    '        {items.map((item) => <SettingsRow key={item} label={item} />)}',
    "        <CustomAction />",
    "      </SettingsCard>",
    "      <WholeCard />",
    '      <SidebarRow icon="Plus" trailing={<Icon name="ChevronRight" />} onPress={() => {}} />',
    "    </SettingsSection>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  assert.deepEqual(result.violations, []);
});

test("ui-contract: ④ v3 no longer flags the removed static U2/U5b classes (runtime G2 covers them)", async (t) => {
  const source = [
    'import { View } from "react-native";',
    'import { SettingsCard, SettingsRow, SettingsSwitch } from "@getpaseo/plugin/client/ui";',
    "function TwoRows() {",
    "  return (",
    "    <>",
    '      <SettingsRow label="a" />',
    '      <SettingsRow label="b" />',
    "    </>",
    "  );",
    "}",
    "export default function Fixture() {",
    "  return (",
    "    <SettingsCard>",
    "      <View>",
    '        <SettingsSwitch label="inline" value={true} onValueChange={() => {}} />',
    "      </View>",
    "      <TwoRows />",
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  // Row-in-View (former static U2) and component-root multi-row Fragment (former static U5b)
  // are deliberately NOT static violations in v3; tests/ui-structure proves them at runtime.
  assert.deepEqual(result.violations, []);
});

test("ui-contract: ⑤ rows reachable through local modules are scanned; server-only files are not", async (t) => {
  const screen = [
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export function Screen() {",
    "  return (",
    "    <SettingsCard>",
    '      <SettingsRow label="" />',
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, {
    "index.client.tsx": 'import { Screen } from "./screen";\nexport default Screen;\n',
    "screen.tsx": screen,
    // A server-only file with the same violation must NOT be scanned by the UI gate.
    "index.server.ts": 'import { SettingsRow } from "@getpaseo/plugin/client/ui";\nexport const x = SettingsRow;\n',
  });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0]!.rule, "U3");
  assert.ok(result.violations[0]!.file.endsWith("screen.tsx"));
  assert.equal(result.violations[0]!.line, lineOf(screen, 'label=""'));
  assert.ok(!result.scanned.some((file) => file.endsWith("index.server.ts")));
});
