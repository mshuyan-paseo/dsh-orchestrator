import { parseDocument } from "yaml";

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

/**
 * Parses YAML without any default logging. Returns the JS value with the same throw-on-error
 * semantics as `yaml.parse`; throws SanitizedYamlParseError carrying only code/line/column.
 * Warnings are reported through `onWarning` with only the same sanitized fields.
 */
export function parseYamlSilently(source: string, onWarning?: (issue: SanitizedYamlIssue) => void): unknown {
  const doc = parseDocument(source, { logLevel: "silent" });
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
  return doc.toJS();
}
