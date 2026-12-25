import { LineCounter, parseDocument } from "yaml";

/**
 * 240-O R106 D4: every YAML parse entry in the plugin goes through this wrapper.
 * The yaml package's default `logLevel: "warn"` prints warnings (including source excerpts such as
 * unknown directives) straight through process.emitWarning to stderr. We always parse with
 * `logLevel: "silent"` and re-surface only a redacted category plus line/column when the caller
 * wants to log something. `parse()` cannot be used with silent logging because it swallows parse
 * errors in that mode, so we inspect the document explicitly and throw a sanitized error.
 */
export interface SanitizedYamlIssue {
  code: string;
  line: number | null;
  column: number | null;
}

export class SanitizedYamlParseError extends Error {
  readonly code: string;
  readonly line: number | null;
  readonly column: number | null;

  constructor(issue: SanitizedYamlIssue) {
    super(`YAML parse error ${issue.code} at line ${issue.line ?? "?"}, column ${issue.column ?? "?"}`);
    this.name = "SanitizedYamlParseError";
    this.code = issue.code;
    this.line = issue.line;
    this.column = issue.column;
  }
}

function issueOf(error: unknown): SanitizedYamlIssue {
  const record = (error && typeof error === "object" ? error : {}) as {
    code?: unknown;
    linePos?: Array<{ line?: unknown; col?: unknown }>;
  };
  const code = typeof record.code === "string" && /^[A-Z0-9_]+$/.test(record.code) ? record.code : "YAML_ERROR";
  const first = Array.isArray(record.linePos) ? record.linePos[0] : undefined;
  const line = typeof first?.line === "number" && Number.isFinite(first.line) ? first.line : null;
  const column = typeof first?.col === "number" && Number.isFinite(first.col) ? first.col : null;
  return { code, line, column };
}

export function formatSanitizedYamlIssue(issue: SanitizedYamlIssue): string {
  return `${issue.code} at line ${issue.line ?? "?"}, column ${issue.column ?? "?"}`;
}

function positionOfError(error: unknown, lineCounter: LineCounter): { line: number | null; column: number | null } {
  const record = (error && typeof error === "object" ? error : {}) as {
    linePos?: Array<{ line?: unknown; col?: unknown }>;
    pos?: unknown;
  };
  const first = Array.isArray(record.linePos) ? record.linePos[0] : undefined;
  let line = typeof first?.line === "number" && Number.isFinite(first.line) ? first.line : null;
  let column = typeof first?.col === "number" && Number.isFinite(first.col) ? first.col : null;
  if ((line === null || column === null) && Array.isArray(record.pos) && typeof record.pos[0] === "number" && Number.isFinite(record.pos[0])) {
    try {
      const pos = lineCounter.linePos(record.pos[0]);
      if (Number.isFinite(pos.line) && Number.isFinite(pos.col)) {
        line = pos.line;
        column = pos.col;
      }
    } catch {
      // position unavailable; keep null
    }
  }
  return { line, column };
}

/**
 * A recursive YAML alias yields a cyclic JS object rather than throwing. Such a value cannot be
 * represented in config JSON and would only surface later as a raw TypeError in callers, so treat
 * it as a conversion failure with the fixed safe code. Non-cyclic shared aliases are allowed.
 */
function containsCyclicReference(root: unknown): boolean {
  const ancestors = new WeakSet<object>();
  const visit = (value: unknown, depth: number): boolean => {
    if (value === null || typeof value !== "object") return false;
    if (depth > 10_000) return true;
    if (ancestors.has(value)) return true;
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        for (const item of value) {
          if (visit(item, depth + 1)) return true;
        }
      } else {
        for (const key of Object.keys(value as Record<string, unknown>)) {
          if (visit((value as Record<string, unknown>)[key], depth + 1)) return true;
        }
      }
      return false;
    } finally {
      ancestors.delete(value);
    }
  };
  try {
    return visit(root, 0);
  } catch {
    return true;
  }
}

/**
 * Parses YAML without any default logging. Returns the JS value with the same throw-on-error
 * semantics as `yaml.parse`; throws SanitizedYamlParseError carrying only code/line/column.
 * Warnings are reported through `onWarning` with only the same sanitized fields.
 */
export function parseYamlSilently(source: string, onWarning?: (issue: SanitizedYamlIssue) => void): unknown {
  const lineCounter = new LineCounter();
  const doc = parseDocument(source, { logLevel: "silent", lineCounter });
  const errors = doc.errors ?? [];
  if (errors.length > 0) {
    throw new SanitizedYamlParseError(issueOf(errors[0]));
  }
  const warnings = doc.warnings ?? [];
  if (warnings.length > 0 && onWarning) {
    for (const warning of warnings) {
      onWarning(issueOf(warning));
    }
  }
  let value: unknown;
  try {
    value = doc.toJS();
  } catch (error) {
    // 240-O-r2 建议-02: conversion failures (forward/unresolved aliases, alias budget exhaustion,
    // stack/resource errors) must never escape as raw ReferenceError/RangeError messages carrying
    // alias names or library prose. Map them to a fixed safe code plus position only.
    const rawMessage = error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : "";
    const unresolvedAlias = /unresolved alias/i.test(rawMessage);
    const code = unresolvedAlias ? "YAML_ALIAS_UNRESOLVED" : "YAML_TOJS_ERROR";
    let position = positionOfError(error, lineCounter);
    if (unresolvedAlias && (position.line === null || position.column === null)) {
      // The library exception has no position. Locate the unresolved alias token in the source
      // only to report numeric line/column; the alias text itself never enters the error.
      const aliasName = /:\s*([^\s:]+)\s*$/.exec(rawMessage)?.[1];
      if (aliasName) {
        const index = source.indexOf(`*${aliasName}`);
        if (index >= 0) {
          try {
            const pos = lineCounter.linePos(index);
            if (Number.isFinite(pos.line) && Number.isFinite(pos.col)) position = { line: pos.line, column: pos.col };
          } catch {
            // keep unavailable position
          }
        }
      }
    }
    throw new SanitizedYamlParseError({ code, line: position.line, column: position.column });
  }
  if (containsCyclicReference(value)) {
    throw new SanitizedYamlParseError({ code: "YAML_TOJS_ERROR", line: null, column: null });
  }
  return value;
}
