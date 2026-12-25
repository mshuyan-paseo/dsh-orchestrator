import assert from "node:assert/strict";
import test from "node:test";
import { parseYamlSilently, SanitizedYamlParseError } from "../server/safe-yaml.ts";

/** 240-O-r2 建议-02：doc.toJS() 转换异常（前向/未解析别名、别名预算、递归环）统一映射为固定安全错误码。 */

test("240-O-r2 建议-02: forward/unresolved aliases throw SanitizedYamlParseError with fixed YAML_ALIAS_UNRESOLVED and never leak the alias text", () => {
  for (const source of [
    "a: *R2SecretForwardAlias\nb: &R2SecretForwardAlias value\n",
    "a: *R2SecretMissingAlias\n",
  ]) {
    let caught: unknown;
    try {
      parseYamlSilently(source);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof SanitizedYamlParseError, `raw conversion error escaped: ${String(caught)}`);
    assert.equal((caught as SanitizedYamlParseError).code, "YAML_ALIAS_UNRESOLVED");
    const message = (caught as Error).message;
    assert.match(message, /YAML_ALIAS_UNRESOLVED at line (?:\?|\d+), column (?:\?|\d+)/);
    for (const leaked of ["R2SecretForwardAlias", "R2SecretMissingAlias", "Unresolved alias", "ReferenceError", "anchor must be set"]) {
      assert.equal(message.includes(leaked), false, `raw alias/library text leaked: ${message}`);
    }
    assert.equal(Object.prototype.hasOwnProperty.call(caught, "cause"), false);
  }
});

test("240-O-r2 建议-02: alias-budget and recursive alias conversion failures map to fixed YAML_TOJS_ERROR without raw English/alias leakage", () => {
  const tooManyAliases = `a: &R2BudgetSecretAnchor [1, 2]\nb: [${Array(110).fill("*R2BudgetSecretAnchor").join(", ")}]\n`;
  const recursiveMap = "a: &R2RecursiveSecretAlias\n  self: *R2RecursiveSecretAlias\n";
  const recursiveSequence = "a: &R2RecursiveSeqAlias\n  - *R2RecursiveSeqAlias\n";
  for (const source of [tooManyAliases, recursiveMap, recursiveSequence]) {
    let caught: unknown;
    try {
      const value = parseYamlSilently(source);
      assert.fail(`conversion should fail closed safely, got ${Object.prototype.toString.call(value)}`);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof SanitizedYamlParseError, `raw conversion error escaped: ${String(caught)}`);
    assert.equal((caught as SanitizedYamlParseError).code, "YAML_TOJS_ERROR");
    const message = (caught as Error).message;
    assert.match(message, /YAML_TOJS_ERROR at line (?:\?|\d+), column (?:\?|\d+)/);
    for (const leaked of ["R2BudgetSecretAnchor", "R2RecursiveSecretAlias", "R2RecursiveSeqAlias", "Excessive alias", "resource exhaustion", "ReferenceError", "Maximum call stack"]) {
      assert.equal(message.includes(leaked), false, `raw alias/library text leaked: ${message}`);
    }
  }
  // Normal documents and sanitized warnings keep working through the same wrapper.
  const warnings: string[] = [];
  const ok = parseYamlSilently("%YAML 1.3\n---\n- id: acp\n", (issue) => warnings.push(issue.code));
  assert.deepEqual(ok, [{ id: "acp" }]);
  assert.deepEqual(warnings, ["BAD_DIRECTIVE"]);
});
