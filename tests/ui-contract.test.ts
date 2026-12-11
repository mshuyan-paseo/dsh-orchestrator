import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { checkUiContract } from "../scripts/check-ui-contract.mjs";

/**
 * COMMON-R6 §3.2.4 + §5.4 unit coverage for the host-settings UI layout contract gate (canonical
 * v2 reference implementation). Required scenarios: ① real plugin source is clean (U1-U5);
 * ② one violating fixture per rule U1-U4 plus four U5 fixtures caught with exact lines;
 * ③ compliant compositions (§5.4: .map with keys directly in SettingsCard, one conditional per
 * row, keyed arrays, component root returning a single SettingsAction or a whole SettingsCard,
 * SidebarRow trailing) produce no false positives. The old "component returns <>{items.map(...)}</>"
 * example is revoked: the host Children.toArray cannot see inside components or Fragments.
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

test("ui-contract: ① real dsh-orchestrator client source is U1-U5 clean", () => {
  const result = checkUiContract();
  assert.deepEqual(result.violations, []);
  assert.ok(result.scanned.length >= 3, "client entry graph must include the settings screens");
  assert.ok(result.scanned.some((file) => file.endsWith("index.client.tsx")));
  assert.ok(result.scanned.some((file) => file.endsWith("supplier-manager.tsx")));
  assert.ok(result.scanned.some((file) => file.endsWith("settings-screen.tsx")));
});

test("ui-contract: ② U1 — SettingsSection.trailing is caught with its exact line", async (t) => {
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
  assert.equal(result.violations.length, 1);
  const violation = result.violations[0]!;
  assert.equal(violation.rule, "U1");
  assert.equal(violation.line, lineOf(source, "trailing="));
  assert.ok(violation.file.endsWith("index.client.tsx"));
});

test("ui-contract: ② U2 — row components embedded in View/Pressable are caught with exact lines", async (t) => {
  const source = [
    'import { Pressable, View } from "react-native";',
    'import { SettingsCard, SettingsSwitch } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture() {",
    "  return (",
    "    <SettingsCard>",
    "      <View>",
    '        <SettingsSwitch label="inline" value={true} onValueChange={() => {}} />',
    "      </View>",
    "      <Pressable onPress={() => {}}>",
    '        <SettingsSwitch label="pressable" value={false} onValueChange={() => {}} />',
    "      </Pressable>",
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 2);
  assert.ok(result.violations.every((v) => v.rule === "U2"));
  assert.deepEqual(
    result.violations.map((v) => v.line),
    [lineOf(source, 'label="inline"'), lineOf(source, 'label="pressable"')],
  );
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
  // The inner card nests (U4). The inner SettingsRow sits in a SettingsCard, so U2 stays quiet;
  // the outer card's direct View child is not a row component, so only one violation is expected.
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0]!.rule, "U4");
  const innerCardLine = source
    .split("\n")
    .map((line, index) => (line.includes("<SettingsCard>") ? index + 1 : 0))
    .filter((line) => line > 0)
    .at(-1)!;
  assert.equal(result.violations[0]!.line, innerCardLine);
});

test("ui-contract: ③ compliant compositions produce no false positives (§5.4)", async (t) => {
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

test("ui-contract: rows reachable through local modules are scanned; server-only files are not", async (t) => {
  const screen = [
    'import { View } from "react-native";',
    'import { SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export function Screen() {",
    "  return (",
    "    <View>",
    '      <SettingsRow label="nested" />',
    "    </View>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, {
    "index.client.tsx": 'import { Screen } from "./screen";\nexport default Screen;\n',
    "screen.tsx": screen,
    // A server-only file with the same violation must NOT be scanned by the UI gate.
    "index.server.ts": 'import { View } from "react-native";\nexport const x = View;\n',
  });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0]!.rule, "U2");
  assert.ok(result.violations[0]!.file.endsWith("screen.tsx"));
  assert.equal(result.violations[0]!.line, lineOf(screen, 'label="nested"'));
  assert.ok(!result.scanned.some((file) => file.endsWith("index.server.ts")));
});

/* ------------------------------ U5: card divider contract (§5.4) ------------------------------ */

test("ui-contract: U5a — conditional Fragment with two rows in a card child slot is caught", async (t) => {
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

test("ui-contract: U5a — .map callback returning a Fragment with two rows is caught", async (t) => {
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

test("ui-contract: U5b — component root returning a Fragment with two settings rows is caught", async (t) => {
  const source = [
    'import { SettingsAction, SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "function TwoRows() {",
    "  return (",
    "    <>",
    '      <SettingsRow label="a" />',
    '      <SettingsAction label="b" actionLabel="go" onPress={() => {}} />',
    "    </>",
    "  );",
    "}",
    "export default function Fixture() {",
    "  return (",
    "    <SettingsCard>",
    "      <TwoRows />",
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
  assert.match(result.violations[0]!.message, /TwoRows/);
});

test("ui-contract: U5b — concise-arrow component returning <>{items.map(...)}</> is caught", async (t) => {
  const source = [
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "const MapRows = ({ items }: { items: string[] }) => (",
    "  <>",
    "    {items.map((item) => <SettingsRow key={item} label={item} />)}",
    "  </>",
    ");",
    "export default function Fixture({ items }: { items: string[] }) {",
    "  return (",
    "    <SettingsCard>",
    "      <MapRows items={items} />",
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
  assert.match(result.violations[0]!.message, /MapRows/);
});
