/**
 * private-text-redaction.ts — single shared authority for private-text redaction.
 *
 * Redesign 229-1 (approved phase-two master; maintained in scripts/templates and synced to the
 * fleet byte-for-byte by scripts/sync-gates.mjs). Pure, zero-dependency, no Node APIs, erasable
 * TypeScript only: safe for desktop/mobile bundles, server processes, generated runtime copies
 * and Node 24 type stripping in tests.
 *
 * Public API (export names kept compatible with the previous master):
 *   redactPaths(text, options)            path spans only; mode "all" (default) or explicit "home"
 *   redactCredentialText(text, options)   legacy credentials-only helper (no path/email/network)
 *   redactPrivateText(text, options)      the ONE full-text funnel (see pipeline below)
 *   isSensitiveKeyName(raw)               semantic credential-key classifier (SDK key masking)
 *
 * Full funnel order (each stage claims on the current working text; non-URL replacements are
 * inert placeholders that later recognizers cannot match; the literal "@" emitted by URL
 * userinfo redaction is parked behind a private-use guard until the very end):
 *   1. PEM private-key blocks (closed or unclosed fail-closed) -> credential placeholder
 *   2. paths (mode default "all"; explicit "home" only for legacy callers that opt in)
 *   3. structured credential forms before email:
 *        URL userinfo + query, Authorization scheme + whole token, sensitive key/value and
 *        Chinese credential labels. Email-like values are consumed here whole.
 *   4. e-mail / "@" default mask (fixed closed delimiter set; see below) -> email placeholder
 *   5. optional network identifiers (DEFAULT OFF; declarative `network` option per repo).
 *      Fresh placeholders are parked behind opaque markers so stage 6 cannot rewrite them.
 *   6. remaining credential heuristics: known token prefixes, JWT, >=32-char long runs
 *   7. restore P2 tokens / URL "@" / network placeholders, then optional maxLength cap
 *
 * E-mail rule (229-1 review decision U1/U2):
 *   - Any "@" with non-delimiter content on both sides is masked as one whole span. No RFC
 *     grammar, no TLD/IDN table, no asset-extension table, no prerelease word list.
 *   - Expansion from "@" stops at whitespace/newlines and the CLOSED delimiter set
 *       ASCII (both sides): , ; : < > ( ) [ ] "
 *       Chinese (both sides): ，。；：、！？（）【】「」『』《》“”‘’…
 *       ASCII right side only: ` (the review explicitly bars backtick as a LEFT delimiter
 *       because RFC 5322 atext allows it in a local part; it cannot occur in a domain label,
 *       so it remains a right-side stop).
 *     Apostrophe ', pipe |, braces, & * = / ? # and backslash are NOT delimiters: they are
 *     valid local-part punctuation or escape material and must stay inside the span.
 *     The set is closed: do not add or remove characters for individual samples.
 *   - "@" immediately preceded by a double quote extends left to the paired opening quote
 *     (escaped quotes are skipped; an escaped quote inside a quoted local part is content).
 *     If no opening quote pairs with it, the span extends to the start of the physical line.
 *   - "@" immediately followed by "[" extends right through the next "]" (including it);
 *     without a closing "]" it extends to the end of the physical line.
 *   - Both sides must have content; "(@Override)" and "@scope/pkg" are untouched.
 *   - Chinese prose directly glued to the address with no delimiter is part of the same span
 *     and is masked with it (accepted); a listed punctuation delimiter always survives.
 *   - Sole exception: a package coordinate (P2) is left verbatim when the ENTIRE span matches
 *       [@scope/]name@v?MAJOR.MINOR.PATCH[-prerelease][+build]
 *     (lower-case ASCII npm-style name) AND either it carries "+build" (not a DNS character)
 *     or its final dot-label cannot be a delegated TLD by syntax: all digits, or contains an
 *     ASCII digit and does not start with "xn--". Alphabetic final labels (com, next, canary,
 *     beta...) always mask. No table lookup.
 *   - Linear: left/right run boundaries, line bounds, next "]"/unescaped-quote pairing are
 *     precomputed once (Int32Array), every "@" is checked O(1), covered spans are united with
 *     a difference array; output is replaced once. No backtracking regex on user text.
 *
 * Compatibility notes:
 *   - `redactEmails` is accepted for source compatibility but e-mail masking is always on in
 *     redactPrivateText (privacy default; passing false no longer disables it).
 *   - `emailPlaceholder` accepts only an inert fixed string. The legacy callback form remains
 *     in the exported type for source compatibility, but callbacks are never invoked and fall
 *     back to the default placeholder: partial masking of free text is retired (AG keeps its
 *     structured-account `maskEmail` outside this module).
 *   - Path home mode remains available ONLY when a caller explicitly passes mode:"home"; the
 *     default is "all". See impl report for the per-repo inventory.
 *   - `NON_EMAIL_ASSET_TLDS` and `PRERELEASE_VERSION_WORDS` remain exported as empty frozen
 *     compatibility sets; the tables are deleted and never consulted.
 */
export type RedactPathsMode = "all" | "home";

export interface RedactPathsOptions {
  /** "all" (default): every absolute path; "home": only home-class paths. */
  mode?: RedactPathsMode;
  /** Known private home/data prefixes (e.g. os.homedir() or a configured data home). */
  homeDirs?: readonly string[];
  /** Replacement for non-home absolute paths in mode "all". Default "[路径已隐藏]". */
  placeholder?: string;
  /** Replacement for home-class paths (both modes). Default "~". */
  homePlaceholder?: string;
}

/**
 * Legacy e-mail placeholder type. Only inert fixed strings are honoured; a function is kept
 * in the union so older call sites still type-check, but it is never called (whole masking).
 */
export type EmailPlaceholder = string | ((address: string) => string);

/**
 * Declarative network-identifier policy. DEFAULT IS OFF: omitting `network` or passing {} masks
 * nothing beyond the standard path/credential/email rules. Repos opt in explicitly.
 */
export interface RedactionNetworkOptions {
  /** Private DNS suffixes *.internal, *.local, *.corp, *.lan. Default false. */
  internalHosts?: boolean;
  /** "off" (default) | "private": RFC1918 + link-local + loopback; "all": every valid IPv4. */
  ipv4?: "off" | "private" | "all";
  /** "off" (default) | "private": ULA fc00::/7, link-local fe80::/10, loopback ::1. */
  ipv6?: "off" | "private";
  /** Keep loopback addresses visible (AG: exact 127.0.0.1; also ::1 for IPv6). Default false. */
  preserveLoopback?: boolean;
  internalHostPlaceholder?: string;
  ipv4Placeholder?: string;
  ipv6Placeholder?: string;
}

export interface RedactPrivateTextOptions extends RedactPathsOptions {
  /** @deprecated accepted for compatibility; e-mail masking is unconditional in this funnel. */
  redactEmails?: boolean;
  /** Inert fixed string only; callbacks are ignored and fall back to the default. */
  emailPlaceholder?: EmailPlaceholder;
  /** Replacement for credential values/tokens. Default "[REDACTED]". */
  credentialPlaceholder?: string;
  /** Optional strict maximum length applied AFTER all redaction. Omit for no cap. */
  maxLength?: number;
  /** Appendix counted INSIDE maxLength when truncating. Default "…". */
  truncationMarker?: string;
  /** Declarative optional network masking; default off. `true` = internalHosts + private ipv4/ipv6. */
  network?: boolean | RedactionNetworkOptions;
}

export interface RedactCredentialOptions {
  /** Replacement for credential material. Default "[REDACTED]". */
  credentialPlaceholder?: string;
}

export const DEFAULT_PATH_PLACEHOLDER = "[路径已隐藏]";
export const DEFAULT_HOME_PLACEHOLDER = "~";
export const DEFAULT_EMAIL_PLACEHOLDER = "[邮箱已隐藏]";
export const DEFAULT_CREDENTIAL_PLACEHOLDER = "[REDACTED]";
export const DEFAULT_TRUNCATION_MARKER = "…";
export const DEFAULT_INTERNAL_HOST_PLACEHOLDER = "<INTERNAL_HOST>";
export const DEFAULT_IP_PLACEHOLDER = "<IP>";

/** @deprecated table deleted by redesign 229-1; empty frozen compatibility export only. */
export const NON_EMAIL_ASSET_TLDS: ReadonlySet<string> = Object.freeze(new Set<string>());
/** @deprecated word list deleted by redesign 229-1; empty frozen compatibility export only. */
export const PRERELEASE_VERSION_WORDS: ReadonlySet<string> = Object.freeze(new Set<string>());
/* ------------------------------------------------------------------ */
/* character helpers                                                   */
/* ------------------------------------------------------------------ */

function isAsciiLetter(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isAsciiDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function isWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95) return true;
  // Non-ASCII letters (CJK usernames / file names) count as word characters; full-width
  // punctuation is excluded by the punctuation predicate below.
  return c > 0x7f && !isFullwidthPunctuation(ch);
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

/**
 * Full-width / CJK punctuation and typographic separators that are HARD sentence boundaries.
 * Full-width letters/digits are not in this set.
 */
function isFullwidthPunctuation(ch: string | undefined): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  if (c < 0x80) return false;
  if (c >= 0x3000 && c <= 0x303f) return true; // CJK symbols & punctuation: 、。〈〉《》「」『』【】〔〕〜 etc.
  if (c >= 0xff01 && c <= 0xff0f) return true;
  if (c >= 0xff1a && c <= 0xff20) return true;
  if (c >= 0xff3b && c <= 0xff40) return true;
  if (c >= 0xff5b && c <= 0xff65) return true;
  if (c === 0x2014 || c === 0x2015 || c === 0x2026 || c === 0x2022 || c === 0x00b7) return true; // — ― … • ·
  if (c >= 0x2018 && c <= 0x201d) return true; // curly quotes “ ” ‘ ’ (’ handled as apostrophe separately)
  return false;
}

/** Characters that may legally precede a POSIX absolute path (start of text handled separately). */
function isPosixStartFollower(prev: string): boolean {
  if (prev === "") return true;
  if (isWhitespace(prev)) return true;
  const c = prev.charCodeAt(0);
  if (c < 0x80) {
    return "'\"`([{<=>;,|!?@".includes(prev);
  }
  return isFullwidthPunctuation(prev);
}

/* ------------------------------------------------------------------ */
/* path start detection                                                */
/* ------------------------------------------------------------------ */

type PathKind = "drive" | "unc" | "forward-unc" | "file" | "posix" | "tilde";

function wordBeforeColon(text: string, colonIndex: number): string {
  let k = colonIndex - 1;
  while (k >= 0) {
    const ch = text[k];
    if (isAsciiLetter(ch) || isAsciiDigit(ch) || ch === "+" || ch === "." || ch === "-" || ch === "_") k -= 1;
    else break;
  }
  return text.slice(k + 1, colonIndex);
}

/** `ENOENT:/opt/...`, `detail:/home/...`: a colon directly followed by one path slash. */
function isDiagnosticPrefixWord(word: string): boolean {
  if (word === "detail" || word === "error" || word === "err" || word === "errno" || word === "path") return true;
  return /^E[A-Z]{2,}$/.test(word);
}

function detectPathStart(text: string, i: number): PathKind | null {
  const n = text.length;
  const ch = text[i];
  if (ch === undefined) return null;
  const prev = i > 0 ? text[i - 1] : "";

  // file:/… and file:///… (also tolerate file:\… in escaped Windows text)
  if ((ch === "f" || ch === "F") && !isWordChar(prev) && text.slice(i, i + 5).toLowerCase() === "file:") {
    const a = text[i + 5];
    if (a === "/" || a === "\\") return "file";
  }

  // ~/… or ~\…
  if (ch === "~" && (text[i + 1] === "/" || text[i + 1] === "\\")) {
    if (!isWordChar(prev)) {
      const nx = text[i + 2];
      if (nx !== undefined && nx !== " " && nx !== "\t" && nx !== "\n" && nx !== "\r" && !isFullwidthPunctuation(nx)) return "tilde";
    }
  }

  // Drive letter C:\ or C:/
  if (isAsciiLetter(ch) && text[i + 1] === ":" && (text[i + 2] === "\\" || text[i + 2] === "/")) {
    const after = text[i + 3];
    // `https://`, `ws://`, `ftp://`: a 1-letter slot inside a multi-letter URL scheme. A real
    // drive path never has a second slash/backslash immediately after the separator.
    if (after === "/" || after === "\\") return null;
    // Forward-slash drives must not be the tail of a longer word: `ENOENT:/opt/...` contains
    // `T:/`, and `detail:/home/...` contains `l:/`; both are diagnostic prefixes, not drives.
    // Backslash drives directly after a word are still allowed (`logC:\private\a.txt`).
    if (text[i + 2] === "/" && isWordChar(prev)) return null;
    // The drive prefix must not be the tail of a longer URL scheme (`file://` handled above;
    // `xfile://` is a URL). A single drive letter directly after a word is allowed on purpose
    // (`logC:\private\a.txt` is a real leak shape from audit-142-z1 ASC02).
    return "drive";
  }

  // UNC / extended-length prefix: \\server\share, \\?\C:\...
  if (ch === "\\" && text[i + 1] === "\\") {
    const nx = text[i + 2];
    if (nx !== undefined && nx !== " " && nx !== "\t" && nx !== "\n" && nx !== "\r" && !isFullwidthPunctuation(nx)) {
      // Not the interior of a longer backslash run already being scanned as text (e.g. `\\\`).
      if (prev !== "\\") return "unc";
    }
  }

  // Forward UNC: //server/share (never the `//` of a normal URL scheme).
  if (ch === "/" && text[i + 1] === "/") {
    if (prev === ":" ) {
      const word = wordBeforeColon(text, i - 1);
      if (/^E[A-Z]{2,}$/.test(word) || word === "detail" || word === "path") return "forward-unc";
      return null;
    }
    if (prev === "/" || prev === "\\" || isWordChar(prev)) return null;
    const nx = text[i + 2];
    if (nx === undefined || nx === "/" || nx === "\\" || nx === " " || nx === "\t" || nx === "\n" || nx === "\r") return null;
    return "forward-unc";
  }

  // POSIX absolute path.
  if (ch === "/") {
    if (prev === "/" || prev === "\\") return null;
    if (prev === ":") {
      const word = wordBeforeColon(text, i - 1);
      if (!isDiagnosticPrefixWord(word)) return null; // https://, ftp://, custom:// normal URLs
    } else if (!isPosixStartFollower(prev)) {
      return null;
    }
    const nx = text[i + 1];
    if (nx === undefined || nx === "/" || nx === "\\" || nx === " " || nx === "\t" || nx === "\n" || nx === "\r" || nx === "." ) return null;
    if (isFullwidthPunctuation(nx) || "`'\"<>|[]{};:,!?".includes(nx)) return null;
    return "posix";
  }

  return null;
}

/* ------------------------------------------------------------------ */
/* quoted spans                                                        */
/* ------------------------------------------------------------------ */

function isQuoteFollower(ch: string | undefined): boolean {
  if (ch === undefined || ch === "") return true;
  if (ch === " " || ch === "\t") return true;
  if (",.;:!?)]}>`(".includes(ch)) return true;
  if (isFullwidthPunctuation(ch)) return true;
  return false;
}

/**
 * Decide whether a candidate closing quote (followed by whitespace) is really the closing quote.
 * Returns true = closing, false = an apostrophe inside the path (`O' Brien\file`, `Bob' s Dir`).
 * Only a following token that looks like a continuation of the SAME path keeps the span open;
 * a fresh drive/UNC/file start, a quote, or ordinary prose closes it.
 */
function quoteIsClosing(text: string, quoteIndex: number, quote: string): boolean {
  const n = text.length;
  const next = text[quoteIndex + 1];
  if (next === undefined || next === "") return true;
  if (next !== " " && next !== "\t") return true; // punctuation/end or plain follower already decided by caller
  let k = quoteIndex + 1;
  while (k < n && (text[k] === " " || text[k] === "\t")) k += 1;
  if (k >= n) return true;
  const first = text[k];
  if (first === "\n" || first === "\r" || first === quote) return true;
  if (first === "'" || first === "\"") return true; // next quoted token/path starts
  if (isFullwidthPunctuation(first) || ",;:!?)]}>`(".includes(first)) return true;
  // Gather the next run of text up to a fresh quote / sentence punctuation / newline.
  let end = k;
  const cap = Math.min(n, k + 120);
  while (end < cap) {
    const c = text[end];
    if (c === "\n" || c === "\r" || c === quote || c === '"' || c === "'") break;
    if (isFullwidthPunctuation(c) || ",;:!?".includes(c)) break;
    end += 1;
  }
  if (end > k && (text[end] === quote || text[end] === '"' || text[end] === "'")) {
    // Another quote closes this lookahead window: only an immediately attached path tail counts.
  }
  const run = text.slice(k, end);
  const tokens = run.split(/[ \t]+/).filter(Boolean);
  for (let idx = 0; idx < tokens.length && idx < 4; idx += 1) {
    let token = tokens[idx];
    token = token.replace(/[)\]}>`]+$/, "");
    if (!token) continue;
    // A fresh absolute path start is a new token of text, not a continuation.
    if (/^[A-Za-z]:[\\/]/.test(token) || token.startsWith("\\\\") || token.startsWith("//") || /^file:\//i.test(token)) return true;
    if (token.includes("\\")) return false; // `Brien\My`, `Smith\file.txt`
    if (token.includes("/")) {
      const slashWord = /^[A-Za-z]+\/[A-Za-z]+$/.test(token) && !/[.0-9_-]/.test(token);
      if (!slashWord) return false; // `Brien/file.txt`, `dir/sub`
    }
    if (/[A-Za-z0-9]\.[A-Za-z0-9]/.test(token) && idx === 0) return false; // `Brien.txt`
  }
  return true;
}

/** Returns index of the closing quote (exclusive end of the path) or -1 when none is found. */
function findQuotedEnd(text: string, start: number, quote: string): number {
  const n = text.length;
  let j = start;
  while (j < n) {
    const ch = text[j];
    if (ch === "\n" || ch === "\r") return -1;
    if (ch === quote) {
      const next = text[j + 1];
      if (isQuoteFollower(next)) {
        if (next === " " || next === "\t") {
          if (quoteIsClosing(text, j, quote)) return j;
          // internal apostrophe followed by the rest of the same path
        } else {
          return j;
        }
      }
    }
    j += 1;
  }
  return -1;
}

/* ------------------------------------------------------------------ */
/* unquoted spans                                                      */
/* ------------------------------------------------------------------ */

function isUrlSchemeAt(text: string, i: number): boolean {
  const n = text.length;
  let k = i;
  if (k >= n || !isAsciiLetter(text[k])) return false;
  k += 1;
  while (k < n) {
    const ch = text[k];
    if (isAsciiLetter(ch) || isAsciiDigit(ch) || ch === "+" || ch === "." || ch === "-") k += 1;
    else break;
  }
  return k + 2 < n && text[k] === ":" && text[k + 1] === "/" && text[k + 2] === "/";
}

function isUnquotedStop(text: string, i: number, start: number): boolean {
  const n = text.length;
  const ch = text[i];
  const code = ch.charCodeAt(0);
  if (code < 0x20 || code === 0x7f) return true;
  if (ch === '"' || ch === "`") return true;
  if (ch === "'") {
    // Internal apostrophe of an unquoted path: O'Brien, Bob's, Users' (word on both sides).
    if (i > start && isWordChar(text[i - 1]) && isWordChar(text[i + 1])) return false;
    return true;
  }
  if (ch === "\u2019") {
    if (i > start && isWordChar(text[i - 1]) && isWordChar(text[i + 1])) return false;
    return true;
  }
  if (isFullwidthPunctuation(ch)) return true;
  if ("<>|[]{};!?".includes(ch)) return true;
  if (ch === ":") {
    const next = text[i + 1];
    if (next === undefined || next === " " || next === "\t" || next === "\n" || next === "\r") return true;
    if (isFullwidthPunctuation(next) || ")]}>'\"`".includes(next)) return true;
    return false;
  }
  return false;
}

function scanUnquotedEnd(text: string, start: number): number {
  const n = text.length;
  let i = start;
  while (i < n) {
    const ch = text[i];
    if (ch === " " || ch === "\t") {
      // Greedy across spaces unless what follows is a hard boundary, punctuation separator, or a
      // normal URL (which must stay readable). Trailing spaces are never swallowed.
      let k = i;
      while (k < n && (text[k] === " " || text[k] === "\t")) k += 1;
      if (k >= n) break;
      const nx = text[k];
      if (nx === "\n" || nx === "\r") break;
      if (nx === ":" || nx === ";") break; // ` :: ` / `: reason` sentence separator after a space
      // A known errno / diagnostic code after the space is the reason text, not a path tail:
      // `cannot access C:\x\db EACCES: permission denied` keeps `EACCES: permission denied`.
      if ((nx === "E" || nx === "U") && /^(?:E[A-Z]{2,}|UNKNOWN):/.test(text.slice(k, k + 16))) break;
      if (isUnquotedStop(text, k, start)) break;
      if (isUrlSchemeAt(text, k)) break;
      const code = nx.charCodeAt(0);
      if (code < 0x20 || code === 0x7f) break;
      i = k;
      continue;
    }
    if (isUnquotedStop(text, i, start)) break;
    i += 1;
  }
  return i;
}

/* ------------------------------------------------------------------ */
/* home-class classification                                           */
/* ------------------------------------------------------------------ */

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function stripFileUrl(value: string): string {
  const m = /^file:\/{1,3}/i.exec(value);
  return m ? value.slice(m[0].length) : value;
}

function safeDecodeUri(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isHomeClassPath(span: string, kind: PathKind, homeDirs: readonly string[] | undefined): boolean {
  if (kind === "tilde") return true;
  const normalized = normalizeSlashes(span);
  const candidateRaw = stripFileUrl(normalized);
  const candidateDecoded = safeDecodeUri(candidateRaw);
  if (homeDirs && homeDirs.length > 0) {
    for (const rawHome of homeDirs) {
      if (typeof rawHome !== "string") continue;
      const home = normalizeSlashes(rawHome).replace(/\/+$/, "");
      if (home.length < 2) continue;
      const winStyle = /^[A-Za-z]:\//.test(home) || home.startsWith("//");
      for (const candidate of [candidateRaw, candidateDecoded]) {
        const a = winStyle || /^[A-Za-z]:\//.test(candidate) ? candidate.toLowerCase() : candidate;
        const b = winStyle || /^[A-Za-z]:\//.test(candidate) ? home.toLowerCase() : home;
        if (a === b || a.startsWith(b + "/")) return true;
      }
    }
  }
  // Generic home-class shapes for ANY user (other users' homes are private too).
  //   X:\Users\<name>, \\?\C:\Users\<name>, file:///C:/Users/<name>, /home/<name>, /Users/<name>
  if (/\/(?:Users|home)\/[^/]+(?:\/|$)/.test(normalized)) return true;
  if (/\/(?:Users|home)\/[^/]+\//i.test(normalized)) return true;
  return false;
}

/* ------------------------------------------------------------------ */
/* redactPaths                                                         */
/* ------------------------------------------------------------------ */

/** Redact absolute path spans from free-form text. Pure, idempotent, linear. */
export function redactPaths(text: string, options: RedactPathsOptions = {}): string {
  if (typeof text !== "string" || text.length === 0) return text;
  const mode: RedactPathsMode = options.mode === "home" ? "home" : "all";
  const placeholder = options.placeholder ?? DEFAULT_PATH_PLACEHOLDER;
  const homePlaceholder = options.homePlaceholder ?? DEFAULT_HOME_PLACEHOLDER;
  const homeDirs = options.homeDirs;
  const n = text.length;
  let out = "";
  let i = 0;
  while (i < n) {
    const kind = detectPathStart(text, i);
    if (kind === null) {
      out += text[i];
      i += 1;
      continue;
    }
    const openingQuote = i > 0 ? text[i - 1] : "";
    const quoted = openingQuote === "'" || openingQuote === '"';
    let end = -1;
    if (quoted) end = findQuotedEnd(text, i, openingQuote);
    if (end <= i) end = scanUnquotedEnd(text, i);
    if (end <= i) {
      out += text[i];
      i += 1;
      continue;
    }
    const span = text.slice(i, end);
    const homeClass = isHomeClassPath(span, kind, homeDirs);
    if (mode === "home" && !homeClass) {
      out += span;
    } else {
      out += homeClass ? homePlaceholder : placeholder;
    }
    i = end;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* credentials                                                         */
/* ------------------------------------------------------------------ */

const CREDENTIAL_PLACEHOLDER = DEFAULT_CREDENTIAL_PLACEHOLDER;

/**
 * Rework 1: credential key recognition is semantic, not a list of full names.
 * A key identifier is split on `_`, `-`, `.` and camel-case boundaries (including acronym
 * runs such as `APIKey` / `myAPIKey`); it is sensitive when its word sequence ENDS with a
 * sensitive single word (token / secret / password / passwd / pwd / passphrase / authorization /
 * cookie, or a collapsed legacy spelling such as `apikey` / `sessionkey`) or with a sensitive
 * phrase (`api key`, `access key`, `private key`, `secret key`, `session key`, …).
 * This catches PASEO_TOKEN, OPENAI_API_KEY, AWS_SECRET_ACCESS_KEY, clientSecret, my-api-key,
 * X-Auth-Token … while plain `key`, `public_key`, `max_tokens`, `token-limit`, `tokenizer`,
 * `secretary`, `passwordless` and `token usage:` never match.
 */
const SENSITIVE_SINGLE_WORDS = new Set([
  "token", "secret", "password", "passwd", "pwd", "passphrase", "authorization", "cookie",
  // Dispatch 146: keep the existing collector contract that treats credential/credentials
  // assignments as secrets (the root CLI no longer keeps a private vocabulary of its own).
  "credential", "credentials",
  // collapsed lowercase legacy spellings that cannot be split by camel-case rules
  "apikey", "accesskey", "privatekey", "secretkey", "sessionkey", "encryptionkey", "signingkey", "authkey", "masterkey",
]);
const SENSITIVE_KEY_QUALIFIERS = new Set([
  "api", "access", "private", "secret", "session", "encryption", "signing", "auth", "master",
]);

function splitKeyWords(raw: string): string[] {
  const words: string[] = [];
  let current = "";
  const flush = () => {
    if (current.length > 0) {
      words.push(current);
      current = "";
    }
  };
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const code = ch.charCodeAt(0);
    const isUpper = code >= 65 && code <= 90;
    const isLower = code >= 97 && code <= 122;
    const isDigit = code >= 48 && code <= 57;
    if (!isUpper && !isLower && !isDigit) {
      flush();
      continue;
    }
    if (current.length > 0 && isUpper) {
      const prevCode = raw.charCodeAt(i - 1);
      const prevLower = prevCode >= 97 && prevCode <= 122;
      const prevDigit = prevCode >= 48 && prevCode <= 57;
      const prevUpper = prevCode >= 65 && prevCode <= 90;
      if (prevLower || prevDigit) {
        flush(); // accessToken, oauth2Token
      } else if (prevUpper) {
        const nextCode = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
        if (nextCode >= 97 && nextCode <= 122) flush(); // APIKey -> API + Key, myAPIKey -> my + API + Key
      }
    }
    current += ch;
  }
  flush();
  return words;
}

export function isSensitiveKeyName(raw: string): boolean {
  const words = splitKeyWords(raw).map((word) => word.toLowerCase());
  if (words.length === 0) return false;
  const last = words[words.length - 1];
  if (SENSITIVE_SINGLE_WORDS.has(last)) return true;
  if (last === "key" && words.length >= 2 && SENSITIVE_KEY_QUALIFIERS.has(words[words.length - 2])) return true;
  // Dispatch 144: a sensitive word glued to a prefix without any separator (PGPASSWORD,
  // DBPASSWORD, MYPWD, WEBHOOKSECRET, OPENAIAPIKEY …). Only the END of the whole collapsed
  // word is considered, so monkey / keyboard / sort_key / primary key / tokens never match
  // (`key` alone is not a sensitive word; `tokens` does not end with `token`).
  // `raw` may contain separators (`sort_key`); check the collapsed word only when the suffix
  // itself is a complete sensitive word (apikey/sessionkey/… or password/token/…).
  const collapsed = raw.toLowerCase();
  for (const sensitiveWord of SENSITIVE_SINGLE_WORDS) {
    if (collapsed.length > sensitiveWord.length && collapsed.endsWith(sensitiveWord)) return true;
  }
  return false;
}

function isValueStop(ch: string | undefined): boolean {
  if (ch === undefined) return true;
  if (isWhitespace(ch)) return true;
  if (",;&\"'<>".includes(ch)) return true;
  if (isFullwidthPunctuation(ch)) return true;
  return false;
}

/**
 * Parse the value after `key<quote>? sep`. Returns exclusive end index and the quote style used
 * so the caller can rebuild `key<quote>? sep<quote>[REDACTED]<quote>`.
 */
function parseCredentialValue(text: string, pos: number): { end: number; prefix: string; suffix: string } | null {
  const n = text.length;
  if (pos >= n) return null;
  const ch = text[pos];
  // Plain single/double quoted value: "abc", 'abc', with backslash-escaped quotes inside.
  if (ch === '"' || ch === "'") {
    let j = pos + 1;
    while (j < n) {
      const c = text[j];
      if (c === "\\") {
        j += 2;
        continue;
      }
      if (c === ch) return { end: j + 1, prefix: ch, suffix: ch };
      if (c === "\n" || c === "\r") return null;
      j += 1;
    }
    return null;
  }
  // Escaped quote form produced by JSON.stringify inside a larger string: \"value\" or \'value\'
  if (ch === "\\" && (text[pos + 1] === '"' || text[pos + 1] === "'")) {
    const q = text[pos + 1];
    let j = pos + 2;
    while (j < n) {
      const c = text[j];
      if (c === "\\") {
        if (text[j + 1] === q) return { end: j + 2, prefix: "\\" + q, suffix: "\\" + q };
        j += 2;
        continue;
      }
      if (c === "\n" || c === "\r") return null;
      j += 1;
    }
    return null;
  }
  // Bare value: up to whitespace / common separators.
  let j = pos;
  while (j < n && !isValueStop(text[j])) j += 1;
  if (j === pos) return null;
  return { end: j, prefix: "", suffix: "" };
}

/**
 * Key/value assignments and CLI options: token=abc, PASEO_TOKEN='abc', OPENAI_API_KEY: abc,
 * {"clientSecret":"abc"}, {\"AWS_SECRET_ACCESS_KEY\":\"abc\"}, --my-api-key abc. The key token is
 * read whole, split into words and checked by suffix semantics (isSensitiveKeyName). A whitespace
 * separator is accepted ONLY for `--flag value` command-line options (so prose such as
 * `token usage: 1200 tokens` and `--token-limit 4096` stay intact). Preserves key spelling,
 * separators and quote style; only the value is replaced. Idempotent ([REDACTED] stays).
 */
function redactKeyValuePairs(text: string, credentialPlaceholder: string): string {
  const keyRe = /[A-Za-z0-9_.-]+/g;
  const n = text.length;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = keyRe.exec(text)) !== null) {
    const keyStart = m.index;
    const keyEnd = keyStart + m[0].length;
    const rawKey = m[0];
    if (keyStart < last) continue;
    if (!isSensitiveKeyName(rawKey)) continue;
    let p = keyEnd;
    // Optional closing quote of the key: "token", 'token', \"token\", \'token\'
    let keyTail = "";
    if (text[p] === '"' || text[p] === "'") {
      keyTail = text[p];
      p += 1;
    } else if (text[p] === "\\" && (text[p + 1] === '"' || text[p + 1] === "'")) {
      keyTail = text[p] + text[p + 1];
      p += 2;
    }
    // Optional horizontal whitespace before the separator.
    let ws1 = "";
    while (p < n && (text[p] === " " || text[p] === "\t")) {
      ws1 += text[p];
      p += 1;
    }
    let ws2 = "";
    let between = "";
    if (text[p] === ":" || text[p] === "=" || text[p] === "：" || text[p] === "＝") {
      // Ordinary assignment: key<quote>? ws? (:|=|：|＝) ws? value. Full-width colon/equals
      // are common when a key is glued to Chinese prose (`用户token：…`).
      const sep = text[p];
      p += 1;
      while (p < n && (text[p] === " " || text[p] === "\t")) {
        ws2 += text[p];
        p += 1;
      }
      between = ws1 + sep + ws2;
    } else if (rawKey.startsWith("--") && keyTail === "" && ws1.length > 0) {
      // Rework 1: command-line option with a space-separated value: `--token value`.
      // Only long options (`--`) use whitespace as separator; plain prose `token usage:` never.
      between = ws1;
    } else {
      continue;
    }
    if (p >= n || text[p] === "\n" || text[p] === "\r") continue;
    const value = parseCredentialValue(text, p);
    if (value === null) continue;
    // Idempotence across a truncation boundary: a cap may cut the already-redacted bare
    // placeholder (`[REDACTED]` -> `[RED…`). Such a value is a prefix of the placeholder and
    // must stay untouched on the second pass.
    if (value.prefix === "" && value.suffix === "") {
      const rawValue = text.slice(p, value.end);
      if (credentialPlaceholder.startsWith(rawValue) || rawValue.startsWith(credentialPlaceholder)) continue;
    }
    const replacement = rawKey + keyTail + between + value.prefix + credentialPlaceholder + value.suffix;
    out += text.slice(last, keyStart) + replacement;
    last = value.end;
    keyRe.lastIndex = value.end;
  }
  return last === 0 ? text : out + text.slice(last);
}

const CHINESE_CREDENTIAL_LABEL_RE = /密码|口令|密钥|令牌/g;

/**
 * Dispatch 146: Chinese credential labels 密码 / 口令 / 密钥 / 令牌 followed by a fullwidth or
 * ASCII separator (`：`, `:`, `=`, `＝`) and a value. The value must begin with at least four
 * consecutive printable ASCII non-whitespace characters (so prose like `密码：未修改` and
 * `密钥：见文档` is untouched). Quotes are preserved; idempotent around the placeholder.
 */
function redactChineseLabelPairs(text: string, credentialPlaceholder: string): string {
  const n = text.length;
  let out = "";
  let last = 0;
  CHINESE_CREDENTIAL_LABEL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CHINESE_CREDENTIAL_LABEL_RE.exec(text)) !== null) {
    const labelStart = m.index;
    if (labelStart < last) continue;
    const label = m[0];
    let p = labelStart + label.length;
    let ws1 = "";
    while (p < n && (text[p] === " " || text[p] === "\t")) {
      ws1 += text[p];
      p += 1;
    }
    if (text[p] !== "：" && text[p] !== ":" && text[p] !== "=" && text[p] !== "＝") continue;
    const sep = text[p]!;
    p += 1;
    let ws2 = "";
    while (p < n && (text[p] === " " || text[p] === "\t")) {
      ws2 += text[p];
      p += 1;
    }
    if (p >= n || text[p] === "\n" || text[p] === "\r") continue;
    const quote = text[p];
    if (quote === "'" || quote === '"') {
      const value = parseCredentialValue(text, p);
      if (value === null || value.prefix !== quote || value.suffix !== quote) continue;
      const inner = text.slice(p + 1, value.end - 1);
      if (!/[\x21-\x7E]{4,}/.test(inner)) continue;
      if (credentialPlaceholder.startsWith(inner) || inner.startsWith(credentialPlaceholder)) continue;
      out += text.slice(last, labelStart) + label + ws1 + sep + ws2 + value.prefix + credentialPlaceholder + value.suffix;
      last = value.end;
      CHINESE_CREDENTIAL_LABEL_RE.lastIndex = value.end;
      continue;
    }
    // Bare value: only a leading run of printable ASCII non-whitespace characters qualifies.
    let end = p;
    while (end < n) {
      const code = text.charCodeAt(end);
      if (code < 0x21 || code > 0x7E) break;
      if (isValueStop(text[end])) break;
      end += 1;
    }
    if (end - p < 4) continue;
    const rawValue = text.slice(p, end);
    if (credentialPlaceholder.startsWith(rawValue) || rawValue.startsWith(credentialPlaceholder)) continue;
    out += text.slice(last, labelStart) + label + ws1 + sep + ws2 + credentialPlaceholder;
    last = end;
    CHINESE_CREDENTIAL_LABEL_RE.lastIndex = end;
  }
  return last === 0 ? text : out + text.slice(last);
}

const TOKEN_PREFIX_RE = /\b(?:github_pat_[A-Za-z0-9_]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[a-z]-[A-Za-z0-9-]{8,}|xapp-[A-Za-z0-9-]{8,}|sk-(?:proj-)?[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{8,}|ya29\.[A-Za-z0-9._-]{8,}|npm_[A-Za-z0-9]{8,}|pypi-[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9]{8,}|shpat_[a-f0-9]{8,}|sq0atp-[A-Za-z0-9_-]{8,}|(?:rk|pk)_live_[A-Za-z0-9]{8,}|(?:AKIA|ASIA)[A-Z0-9]{8,})/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const LONG_SECRET_RUN_RE = /[A-Za-z0-9+/_=-]{32,}/g;
// Rework 1: standard UUID (8-4-4-4-12 hex groups), including one embedded in an ordinary
// hyphen/underscore-word-prefixed identifier such as `foreground-turn-<uuid>-22`.
const STANDARD_UUID_GLOBAL_RE = /(?<![0-9A-Za-z])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![0-9A-Za-z])/g;

function isOrdinaryUuidAffix(segment: string): boolean {
  // Plain word (optionally with trailing digits, e.g. turn2 / v2) or a small ordinal/sequence
  // number. Segments are already delimited by `-`/`_` around the UUID; anything carrying base64
  // punctuation (+, /, =) is rejected by the caller.
  return /^[A-Za-z][A-Za-z0-9]{0,31}$/.test(segment) || /^[0-9]{1,8}$/.test(segment);
}

function isUuidCarryingOrdinaryRun(run: string): boolean {
  let found = false;
  const rest = run.replace(STANDARD_UUID_GLOBAL_RE, () => {
    found = true;
    return "-";
  });
  if (!found) return false;
  // `+`, `/`, `=` are base64/token characters, not ordinary identifier separators.
  if (/[+/=]/.test(rest)) return false;
  const pieces = rest.split(/[-_]+/).filter(Boolean);
  return pieces.every(isOrdinaryUuidAffix);
}

function isUppercaseErrorCodeRun(run: string): boolean {
  // Only A-Z and underscores, no digits: ERR_MODULE_NOT_FOUND_IN_PACKAGE_SCOPE. Requiring at
  // least one underscore keeps long all-uppercase random tokens masked.
  return run.includes("_") && !/[0-9]/.test(run) && /^[A-Z_]+$/.test(run);
}

function shouldMaskLongSecretRun(run: string): boolean {
  if (isUppercaseErrorCodeRun(run)) return false;
  if (isUuidCarryingOrdinaryRun(run)) return false;
  // 40+ hex (git SHAs, digests) and every other >=32-char secret-like run stay masked.
  return true;
}

/**
 * URL userinfo + query redaction WITHOUT a backtracking regex: a bounded scheme
 * (`[a-z][a-z0-9+.-]{0,15}://`) cannot scan an unbounded token run when no `://` follows, and
 * the authority/query tails are simple character classes. Linear on adversarial input.
 */
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]{0,15}:\/\/)[^\s/?#@]+@/gi;
const URL_QUERY_RE = /([a-z][a-z0-9+.-]{0,15}:\/\/[^\s?]+)\?[^\s#]*/gi;

/* ------------------------------------------------------------------ */
/* PEM private-key blocks (dispatch 228-M, AE-R1)                      */
/* ------------------------------------------------------------------ */

/**
 * Whole-block PEM private-key redaction. The previous code only masked >=32-char base64 runs line
 * by line (LONG_SECRET_RUN_RE), so the BEGIN/END armour and a short final base64 line leaked.
 *
 * Recognised header (exact standard spelling, case/space sensitive):
 *   -----BEGIN <TYPE> PRIVATE KEY-----      and     -----BEGIN PGP PRIVATE KEY BLOCK-----
 * where <TYPE> is zero or more single-space-separated uppercase ASCII words (`PRIVATE KEY`,
 * `RSA PRIVATE KEY`, `EC PRIVATE KEY`, `DSA PRIVATE KEY`, `OPENSSH PRIVATE KEY`,
 * `ENCRYPTED PRIVATE KEY`, `PGP PRIVATE KEY BLOCK`, …). `CERTIFICATE`, `PUBLIC KEY`,
 * `RSA PUBLIC KEY`, `EC PARAMETERS`, `PGP PUBLIC KEY BLOCK` and lowercase/doubled-space
 * misspellings are never headers of this rule. The label is bounded to 64 chars, so every marker
 * probe is O(1).
 *
 * Closed block: the matching footer is exactly `-----END <same label>-----`. All footer positions
 * are indexed in one forward pass with indexOf (no regex, no backtracking), then each header
 * consumes the first footer at/after its end via binary search. The entire span from the opening
 * dashes through the closing dashes — header, armour headers, every body line (including a final
 * line shorter than 32 chars) and footer — becomes ONE credentialPlaceholder. Surrounding text,
 * including the newline after the footer, is preserved. Scanning continues after the footer, so
 * multiple and directly adjacent blocks are all replaced. A mismatched END label never closes a
 * block.
 *
 * Unclosed / truncated block (no matching footer anywhere after the header): fail-closed. The
 * opening header line is masked, then following physical lines are consumed while they are blank,
 * armour-header shaped (`Name: value`, e.g. Proc-Type / DEK-Info / Version / Comment), or
 * base64/PGP-checksum shaped (only ASCII letters, digits, `+`, `/`, `=`, spaces or tabs — this
 * deliberately also catches a words-only diagnostic line that is indistinguishable from a short
 * final base64 line). Masking stops at the first line containing any other character. When the
 * header shares its physical line with the payload (newlines already folded to spaces by a log
 * handler), the obvious payload continuation is the rest of that line; text on a later
 * non-payload line still survives. The result can therefore never contain the private-key body or
 * its short final line. Masked output contains no header, so the rule is idempotent.
 *
 * Every character is visited O(1) times overall (indexOf forward jumps + one bounded line scan per
 * unclosed header); 100 KB floods of headers or one huge block stay linear.
 */
const PEM_BEGIN_MARKER = "-----BEGIN ";
const PEM_END_MARKER = "-----END ";
const PEM_DASHES = "-----";
const PEM_MAX_LABEL_LENGTH = 64;
const PEM_PRIVATE_KEY_LABEL_RE = /^(?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?$/;

interface PemPrivateKeyHeader {
  label: string;
  /** Index directly after the header's closing five dashes. */
  end: number;
}

function isPemPrivateKeyLabel(label: string): boolean {
  return label.length > 0 && label.length <= PEM_MAX_LABEL_LENGTH && PEM_PRIVATE_KEY_LABEL_RE.test(label);
}

/** Parse `-----BEGIN <private label>-----` at `index`; bounded label window keeps this O(1). */
function parsePemPrivateKeyHeader(text: string, index: number): PemPrivateKeyHeader | null {
  if (!text.startsWith(PEM_BEGIN_MARKER, index)) return null;
  const labelStart = index + PEM_BEGIN_MARKER.length;
  const window = text.slice(labelStart, labelStart + PEM_MAX_LABEL_LENGTH + PEM_DASHES.length);
  const closeOffset = window.indexOf(PEM_DASHES);
  if (closeOffset <= 0) return null;
  const label = window.slice(0, closeOffset);
  if (!isPemPrivateKeyLabel(label)) return null;
  return { label, end: labelStart + closeOffset + PEM_DASHES.length };
}

/**
 * Index every `-----END <private label>-----` position by label in one linear forward pass.
 * Labels are bounded (64 chars), so malformed markers cost O(1) each.
 */
function indexPemPrivateKeyFooters(text: string): Map<string, number[]> {
  const positions = new Map<string, number[]>();
  const n = text.length;
  let pos = 0;
  while (pos < n) {
    const at = text.indexOf(PEM_END_MARKER, pos);
    if (at < 0) break;
    const labelStart = at + PEM_END_MARKER.length;
    const window = text.slice(labelStart, labelStart + PEM_MAX_LABEL_LENGTH + PEM_DASHES.length);
    const closeOffset = window.indexOf(PEM_DASHES);
    if (closeOffset > 0) {
      const label = window.slice(0, closeOffset);
      if (isPemPrivateKeyLabel(label)) {
        const list = positions.get(label);
        if (list) list.push(at);
        else positions.set(label, [at]);
      }
      pos = labelStart + closeOffset + PEM_DASHES.length;
    } else {
      pos = labelStart; // always > at: guarantees forward progress
    }
  }
  return positions;
}

/** First footer position >= `minimum` (binary search over ascending positions), or -1. */
function firstPemFooterAtOrAfter(positions: readonly number[] | undefined, minimum: number): number {
  if (!positions || positions.length === 0) return -1;
  let lo = 0;
  let hi = positions.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = positions[mid];
    if (candidate === undefined || candidate < minimum) lo = mid + 1;
    else hi = mid;
  }
  const found = positions[lo];
  return found === undefined ? -1 : found;
}

/** ASCII `Name: value` armour header (e.g. Proc-Type, DEK-Info, Version, Comment). Linear. */
function isPemArmorHeaderLine(line: string): boolean {
  const first = line.charCodeAt(0);
  if (!((first >= 65 && first <= 90) || (first >= 97 && first <= 122))) return false;
  for (let i = 1; i < line.length; i += 1) {
    const code = line.charCodeAt(i);
    if (code === 58) {
      // ':' — the remainder must be printable ASCII or tab (no control characters / non-ASCII).
      for (let j = i + 1; j < line.length; j += 1) {
        const tail = line.charCodeAt(j);
        if (tail !== 9 && (tail < 0x20 || tail > 0x7e)) return false;
      }
      return true;
    }
    const nameChar =
      (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 45;
    if (!nameChar) return false;
  }
  return false;
}

/**
 * Base64 / PGP checksum shaped line: after trimming, every non-whitespace character is ASCII
 * letter/digit or `+`, `/`, `=`; inner spaces/tabs are tolerated for non-standard wrapped bodies.
 */
function isPemPayloadLikeLine(line: string): boolean {
  let sawPayloadChar = false;
  for (let i = 0; i < line.length; i += 1) {
    const code = line.charCodeAt(i);
    if (
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 43 || // +
      code === 47 || // /
      code === 61 // =
    ) {
      sawPayloadChar = true;
      continue;
    }
    if (code === 32 || code === 9) continue;
    return false;
  }
  return sawPayloadChar;
}

/**
 * End index (exclusive) of an unclosed private-key block starting at `afterHeader`: the header
 * line plus every following blank / armour-header / base64-shaped line. Stops before the newline
 * of the last consumed line, so a surviving diagnostic keeps its line break.
 */
function scanUnclosedPemPrivateKeyEnd(text: string, afterHeader: number): number {
  const n = text.length;
  let pos = afterHeader;
  let lineEnd = text.indexOf("\n", pos);
  if (lineEnd < 0) lineEnd = n;
  // The header line is always consumed (CR / trailing spaces / same-line folded payload included).
  let maskEnd = lineEnd;
  pos = lineEnd < n ? lineEnd + 1 : n;
  while (pos < n) {
    let end = text.indexOf("\n", pos);
    if (end < 0) end = n;
    let line = text.slice(pos, end);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    const trimmed = line.trim();
    if (trimmed.length > 0 && !isPemArmorHeaderLine(trimmed) && !isPemPayloadLikeLine(trimmed)) break;
    // Blank lines are skipped without moving maskEnd: only real payload/armour lines extend the mask.
    if (trimmed.length > 0) maskEnd = end;
    pos = end < n ? end + 1 : n;
  }
  return maskEnd;
}

/** Replace every PEM private-key block with one placeholder. Pure, idempotent, linear. */
function redactPemPrivateKeyBlocks(text: string, credentialPlaceholder: string): string {
  if (text.indexOf(PEM_BEGIN_MARKER) < 0) return text;
  let footers: Map<string, number[]> | null = null;
  let out = "";
  let last = 0;
  let pos = 0;
  while (pos < text.length) {
    const headerStart = text.indexOf(PEM_BEGIN_MARKER, pos);
    if (headerStart < 0) break;
    const header = parsePemPrivateKeyHeader(text, headerStart);
    if (header === null) {
      pos = headerStart + PEM_BEGIN_MARKER.length;
      continue;
    }
    if (footers === null) footers = indexPemPrivateKeyFooters(text);
    const footerStart = firstPemFooterAtOrAfter(footers.get(header.label), header.end);
    if (footerStart >= 0) {
      const footerEnd = footerStart + PEM_END_MARKER.length + header.label.length + PEM_DASHES.length;
      out += text.slice(last, headerStart) + credentialPlaceholder;
      last = footerEnd;
      pos = footerEnd;
      continue;
    }
    const maskEnd = scanUnclosedPemPrivateKeyEnd(text, header.end);
    out += text.slice(last, headerStart) + credentialPlaceholder;
    last = maskEnd;
    pos = maskEnd;
  }
  return last === 0 ? text : out + text.slice(last);
}

/* ------------------------------------------------------------------ */
/* e-mails: fail-closed "@" span with a fixed closed delimiter set     */
/* ------------------------------------------------------------------ */

/**
 * ASCII stops. The LEFT set deliberately omits backtick: RFC 5322 atext allows it in a local
 * part, so it may never split the left side. A domain label cannot contain backtick, so the
 * RIGHT set keeps it as a stop. This is the only asymmetry; the set is closed.
 */
const EMAIL_ASCII_LEFT_STOPS: ReadonlySet<string> = new Set([",", ";", ":", "<", ">", "(", ")", "[", "]", "\""]);
const EMAIL_ASCII_RIGHT_STOPS: ReadonlySet<string> = new Set([",", ";", ":", "<", ">", "(", ")", "[", "]", "\"", "`"]);
const EMAIL_CJK_STOPS: ReadonlySet<string> = new Set(Array.from("，。；：、！？（）【】「」『』《》“”‘’…"));
const EMAIL_WHITESPACE_RE = /\s/u;

function isEmailLeftBreak(ch: string): boolean {
  return EMAIL_WHITESPACE_RE.test(ch) || EMAIL_ASCII_LEFT_STOPS.has(ch) || EMAIL_CJK_STOPS.has(ch);
}

function isEmailRightBreak(ch: string): boolean {
  return EMAIL_WHITESPACE_RE.test(ch) || EMAIL_ASCII_RIGHT_STOPS.has(ch) || EMAIL_CJK_STOPS.has(ch);
}

function isPhysicalLineBreakCode(code: number): boolean {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
}

/**
 * P2 — the ONLY allowlist in the e-mail path. Whole span must be an ASCII npm-style package
 * coordinate `[@scope/]name@v?MAJOR.MINOR.PATCH[-pre][+build]`. It is kept only when it cannot
 * be a normal public mail domain by syntax: "+build" is not a DNS character; otherwise the
 * final dot-label must be all digits, or contain an ASCII digit and not start with "xn--".
 * Alphabetic final labels (com/dev/next/canary/beta...) are never kept.
 */
const PACKAGE_COORDINATE_RE =
  /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*@v?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function isAllowedPackageCoordinate(span: string): boolean {
  if (span.length === 0 || span.length > 256) return false;
  for (let i = 0; i < span.length; i += 1) {
    const c = span.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) return false;
  }
  if (!PACKAGE_COORDINATE_RE.test(span)) return false;
  // "+" cannot occur in a DNS domain at all, so build metadata makes the span harmless.
  if (span.indexOf("+") >= 0) return true;
  const right = span.slice(span.lastIndexOf("@") + 1);
  const lastLabel = right.slice(right.lastIndexOf(".") + 1).toLowerCase();
  if (/^\d+$/.test(lastLabel)) return true;
  if (lastLabel.startsWith("xn--")) return false;
  return /\d/.test(lastLabel);
}

/**
 * Whole-span "@" masker implementing review U1. Linear time and memory:
 *   - left-contiguous run starts, right-contiguous run ends, physical line bounds and the next
 *     closing "]" are precomputed in single passes;
 *   - unescaped double quotes are paired with a stack (odd backslash runs escape a quote);
 *   - every "@" produces at most one interval [start,end) in O(1);
 *   - intervals are united through a difference array and the output is built once.
 */
function redactEmailsByBoundary(
  text: string,
  placeholder: string,
  protectedMarker: string,
): { text: string; protectedTokens: string[] } {
  if (text.indexOf("@") < 0) return { text, protectedTokens: [] };
  const n = text.length;

  // start index of the left-contiguous (non-break) run ending at each position.
  const leftRunStart = new Int32Array(n);
  let runStart = 0;
  for (let pos = 0; pos < n; pos += 1) {
    if (isEmailLeftBreak(text[pos]!)) {
      runStart = pos + 1;
      leftRunStart[pos] = runStart;
    } else {
      leftRunStart[pos] = runStart;
    }
  }

  // exclusive end of the right-contiguous (non-break) run starting at each position.
  const rightRunEnd = new Int32Array(n);
  let runEnd = n;
  for (let pos = n - 1; pos >= 0; pos -= 1) {
    if (isEmailRightBreak(text[pos]!)) {
      runEnd = pos;
      rightRunEnd[pos] = pos;
    } else {
      rightRunEnd[pos] = runEnd;
    }
  }

  // physical line bounds (used by quote fallback and unclosed "[" / "]").
  const lineStartAt = new Int32Array(n);
  let lineStart = 0;
  for (let pos = 0; pos < n; pos += 1) {
    lineStartAt[pos] = lineStart;
    if (isPhysicalLineBreakCode(text.charCodeAt(pos))) lineStart = pos + 1;
  }
  const lineEndAt = new Int32Array(n);
  let lineEnd = n;
  for (let pos = n - 1; pos >= 0; pos -= 1) {
    const code = text.charCodeAt(pos);
    if (isPhysicalLineBreakCode(code)) {
      lineEnd = pos;
      lineEndAt[pos] = pos;
    } else {
      lineEndAt[pos] = lineEnd;
    }
  }

  // next "]" at/after pos on the same physical line, or -1.
  const nextCloseBracket = new Int32Array(n);
  nextCloseBracket.fill(-1);
  let closeBracket = -1;
  for (let pos = n - 1; pos >= 0; pos -= 1) {
    const code = text.charCodeAt(pos);
    if (isPhysicalLineBreakCode(code)) closeBracket = -1;
    else if (code === 93) closeBracket = pos;
    nextCloseBracket[pos] = closeBracket;
  }

  // Pair unescaped double quotes. quoteOpenFor[closingQuote] = paired opening quote, or -1.
  const quoteOpenFor = new Int32Array(n);
  quoteOpenFor.fill(-1);
  const openQuotes: number[] = [];
  let backslashRun = 0;
  for (let pos = 0; pos < n; pos += 1) {
    const code = text.charCodeAt(pos);
    // Quoted local parts never span physical lines; an opening quote on a previous line is not
    // a valid pair for a closing quote here (the unmatched case masks to THIS line's start).
    if (isPhysicalLineBreakCode(code)) {
      openQuotes.length = 0;
      backslashRun = 0;
      continue;
    }
    if (code === 92) {
      backslashRun += 1;
      continue;
    }
    if (code === 34) {
      if (backslashRun % 2 === 0) {
        const opened = openQuotes.length > 0 ? openQuotes.pop()! : -1;
        if (opened >= 0) quoteOpenFor[pos] = opened;
        else openQuotes.push(pos);
      }
    }
    backslashRun = 0;
  }

  const diff = new Int32Array(n + 1);
  const allowedOriginal: Array<{ start: number; end: number }> = [];
  let at = text.indexOf("@");
  while (at >= 0) {
    let start = -1;
    if (at > 0) {
      const prev = text[at - 1]!;
      if (prev === "\"") {
        const paired = quoteOpenFor[at - 1]!;
        start = paired >= 0 ? paired : lineStartAt[at]!;
      } else if (!isEmailLeftBreak(prev)) {
        start = leftRunStart[at - 1]!;
      }
    }
    let end = -1;
    if (at + 1 < n) {
      const next = text[at + 1]!;
      if (next === "[") {
        const close = nextCloseBracket[at + 1]!;
        end = close >= 0 ? close + 1 : lineEndAt[at + 1]!;
      } else if (!isEmailRightBreak(next)) {
        end = rightRunEnd[at + 1]!;
      }
    }
    if (start >= 0 && end > at + 1) {
      // The allowlist applies to the whole candidate span, never to a sub-token. An allowed
      // P2 coordinate is parked behind an opaque marker so later network/long-run heuristics
      // cannot rewrite it; it is restored only after every recognizer has finished.
      if (isAllowedPackageCoordinate(text.slice(start, end))) {
        allowedOriginal.push({ start, end });
      } else {
        diff[start] = diff[start]! + 1;
        diff[end] = diff[end]! - 1;
      }
    }
    at = text.indexOf("@", at + 1);
  }

  // Materialize masked intervals from the difference array.
  const masked: Array<{ start: number; end: number }> = [];
  let covered = 0;
  let maskStart = -1;
  for (let pos = 0; pos <= n; pos += 1) {
    covered += diff[pos]!;
    if (covered > 0) {
      if (maskStart < 0) maskStart = pos;
    } else if (maskStart >= 0) {
      masked.push({ start: maskStart, end: pos });
      maskStart = -1;
    }
  }

  // An allowed coordinate swallowed by a higher-priority overlapping "@" span is not
  // preserved. Remaining allowed spans are disjoint, sorted, and emitted as opaque markers.
  const allowed = allowedOriginal
    .filter((a) => !masked.some((m) => a.start < m.end && a.end > m.start))
    .sort((a, b) => a.start - b.start);
  let out = "";
  const protectedTokens: string[] = [];
  let allowedIndex = 0;
  const appendRaw = (from: number, to: number): void => {
    let cursor = from;
    while (allowedIndex < allowed.length && allowed[allowedIndex]!.start < to) {
      const span = allowed[allowedIndex]!;
      if (span.start < cursor) {
        allowedIndex += 1;
        continue;
      }
      out += text.slice(cursor, span.start) + protectedMarker;
      protectedTokens.push(text.slice(span.start, span.end));
      cursor = span.end;
      allowedIndex += 1;
    }
    out += text.slice(cursor, to);
  };
  let rawPos = 0;
  for (const mask of masked) {
    appendRaw(rawPos, mask.start);
    out += placeholder;
    rawPos = mask.end;
  }
  appendRaw(rawPos, n);
  return { text: out, protectedTokens };
}

/* ------------------------------------------------------------------ */
/* optional network identifiers (declarative, default OFF)             */
/* ------------------------------------------------------------------ */

const NETWORK_INTERNAL_HOST_RE = /\b(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+(?:internal|local|corp|lan)\b/gi;
// Same candidate grammar as the former agent-evolver 228-A helper / legacy collector.
const NETWORK_IPV6_RE =
  /(?<![A-Za-z0-9_.:])(?:(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}|(?:[0-9A-Fa-f]{1,4}:){1,7}:|(?:[0-9A-Fa-f]{1,4}:){1,6}:[0-9A-Fa-f]{1,4}|(?:[0-9A-Fa-f]{1,4}:){1,5}(?::[0-9A-Fa-f]{1,4}){1,2}|(?:[0-9A-Fa-f]{1,4}:){1,4}(?::[0-9A-Fa-f]{1,4}){1,3}|(?:[0-9A-Fa-f]{1,4}:){1,3}(?::[0-9A-Fa-f]{1,4}){1,4}|(?:[0-9A-Fa-f]{1,4}:){1,2}(?::[0-9A-Fa-f]{1,4}){1,5}|[0-9A-Fa-f]{1,4}:(?::[0-9A-Fa-f]{1,4}){1,6}|::(?:[0-9A-Fa-f]{1,4}:){0,6}[0-9A-Fa-f]{1,4}|::)(?![A-Za-z0-9_.:])/g;
const NETWORK_IPV4_CANDIDATE_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;

interface NormalizedNetworkPolicy {
  internalHosts: boolean;
  ipv4: "off" | "private" | "all";
  ipv6: "off" | "private";
  preserveLoopback: boolean;
  internalHostPlaceholder: string;
  ipv4Placeholder: string;
  ipv6Placeholder: string;
}

function normalizeNetworkPolicy(raw: RedactPrivateTextOptions["network"]): NormalizedNetworkPolicy | null {
  if (raw === undefined || raw === null || raw === false) return null;
  const options: RedactionNetworkOptions = raw === true
    ? { internalHosts: true, ipv4: "private", ipv6: "private" }
    : raw;
  if (typeof options !== "object") return null;
  const internalHosts = options.internalHosts === true;
  const ipv4: NormalizedNetworkPolicy["ipv4"] = options.ipv4 === "all" ? "all" : options.ipv4 === "private" ? "private" : "off";
  const ipv6: NormalizedNetworkPolicy["ipv6"] = options.ipv6 === "private" ? "private" : "off";
  if (!internalHosts && ipv4 === "off" && ipv6 === "off") return null;
  const ipv4Placeholder = inertPlaceholder(options.ipv4Placeholder, DEFAULT_IP_PLACEHOLDER);
  return {
    internalHosts,
    ipv4,
    ipv6,
    preserveLoopback: options.preserveLoopback === true,
    internalHostPlaceholder: inertPlaceholder(options.internalHostPlaceholder, DEFAULT_INTERNAL_HOST_PLACEHOLDER),
    ipv4Placeholder,
    ipv6Placeholder: inertPlaceholder(options.ipv6Placeholder, ipv4Placeholder),
  };
}

function isPrivateNetworkIpv4(match: string, offset: number, full: string): boolean {
  const parts = match.split(".");
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return false;
    octets.push(value);
  }
  const before = full.slice(Math.max(0, offset - 16), offset);
  const after = full.slice(offset + match.length);
  // Keep version-like dotted numbers: v1.2.3.4 / @1.2.3.4 / version 10.0.0.7 / 1.2.3.4.5.
  if (/[vV@]$/.test(before)) return false;
  if (/(?:version|ver|release|build|v)\s*$/i.test(before)) return false;
  if (/\d\.$/.test(before) || /^\.\d/.test(after)) return false;
  const first = octets[0]!;
  const second = octets[1]!;
  return first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 169 && second === 254) ||
    first === 127;
}

function isValidIpv4(match: string): boolean {
  const parts = match.split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (part.length === 0 || part.length > 3) return false;
    let value = 0;
    for (let i = 0; i < part.length; i += 1) {
      const c = part.charCodeAt(i);
      if (c < 48 || c > 57) return false;
      value = value * 10 + (c - 48);
    }
    if (value > 255) return false;
  }
  return true;
}

function isPrivateNetworkIpv6(candidate: string): boolean {
  const lower = candidate.toLowerCase();
  if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") return true;
  const first = lower.startsWith("::") ? "" : (lower.split(":")[0] ?? "");
  if (!/^[0-9a-f]{1,4}$/.test(first)) return false;
  const hextet = Number.parseInt(first, 16);
  return (hextet & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (hextet & 0xfe00) === 0xfc00;        // unique local fc00::/7
}

function redactNetworkIdentifiers(
  text: string,
  policy: NormalizedNetworkPolicy | null,
  markers: ReadonlyMap<string, string>,
): string {
  if (policy === null || text.length === 0) return text;
  const emit = (placeholder: string): string => markers.get(placeholder) ?? placeholder;
  let out = text;
  if (policy.internalHosts) {
    out = out.replace(NETWORK_INTERNAL_HOST_RE, () => emit(policy.internalHostPlaceholder));
  }
  if (policy.ipv6 === "private") {
    out = out.replace(NETWORK_IPV6_RE, (match: string) => {
      if (!isPrivateNetworkIpv6(match)) return match;
      if (policy.preserveLoopback && (match === "::1" || match.toLowerCase() === "0:0:0:0:0:0:0:1")) return match;
      return emit(policy.ipv6Placeholder);
    });
  }
  if (policy.ipv4 !== "off") {
    out = out.replace(NETWORK_IPV4_CANDIDATE_RE, (match: string, offset: number, full: string) => {
      if (!isValidIpv4(match)) return match;
      if (policy.preserveLoopback && match === "127.0.0.1") return match;
      if (policy.ipv4 === "all") {
        const before = full.slice(Math.max(0, offset - 16), offset);
        const after = full.slice(offset + match.length);
        if (/[vV@]$/.test(before)) return match;
        if (/(?:version|ver|release|build|v)\s*$/i.test(before)) return match;
        if (/\d\.$/.test(before) || /^\.\d/.test(after)) return match;
        return emit(policy.ipv4Placeholder);
      }
      return isPrivateNetworkIpv4(match, offset, full) ? emit(policy.ipv4Placeholder) : match;
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* credential stages and final funnel                                  */
/* ------------------------------------------------------------------ */

function inertPlaceholder(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  if (value.length === 0 || value.length > 64) return fallback;
  if (/[\s@\u0000-\u001f\u007f]/u.test(value)) return fallback;
  return value;
}

/**
 * Pick a single private-use guard code unit absent from the source text and every configured
 * placeholder. The literal "@" emitted by URL userinfo redaction is parked on this character
 * until all later recognizers have run; it can therefore never be re-read as an e-mail token.
 */
function chooseAtGuard(haystack: string): string {
  const used = new Set<number>();
  for (let i = 0; i < haystack.length; i += 1) used.add(haystack.charCodeAt(i));
  for (let cp = 0xe000; cp <= 0xf8ff; cp += 1) {
    if (!used.has(cp)) return String.fromCharCode(cp);
  }
  for (let cp = 0xf0000; cp <= 0xffffd; cp += 1) {
    const ch = String.fromCodePoint(cp);
    if (!haystack.includes(ch)) return ch;
  }
  let guard = "\ue000\ue001";
  while (haystack.includes(guard)) guard += "\ue001";
  return guard;
}

const AUTH_SCHEME_TOKEN_RE =
  /\b(Bearer|Basic)(\s+)([^\s,;:<>()[\]"`，。；：、！？（）【】「」『』《》“”‘’…]+)/gi;

/**
 * Credential forms that must run BEFORE the e-mail stage so an address in a credential value
 * is consumed whole and URL userinfo keeps its legacy render shape. `atSeparator` is a private
 * guard in the full funnel and a literal "@" for the legacy credentials-only helper.
 */
function redactStructuredBeforeEmail(text: string, credentialPlaceholder: string, atSeparator: string): string {
  let out = text;
  // 1. URL userinfo: scheme://user[:pass]@host -> scheme://<cred><guard>host
  out = out.replace(URL_USERINFO_RE, (_match, scheme: string) => `${scheme}${credentialPlaceholder}${atSeparator}`);
  // 2. URL query strings: scheme://host/path?query[#frag] -> ...?<cred>[#frag]
  out = out.replace(URL_QUERY_RE, (_match, base: string) => `${base}?${credentialPlaceholder}`);
  // 3. Authorization: consume the ENTIRE following non-delimiter token, including any "@"
  //    or long address-like local part (email stage never sees a half-masked fragment).
  out = out.replace(AUTH_SCHEME_TOKEN_RE, (_match, scheme: string, spacing: string) => `${scheme}${spacing}${credentialPlaceholder}`);
  // 4. Key/value assignments, escaped JSON, --flag value, CLI options.
  out = redactKeyValuePairs(out, credentialPlaceholder);
  // 5. Chinese credential labels (密码 / 口令 / 密钥 / 令牌).
  out = redactChineseLabelPairs(out, credentialPlaceholder);
  return out;
}

function redactLongSecretRuns(text: string, credentialPlaceholder: string): string {
  return text.replace(LONG_SECRET_RUN_RE, (run) => (shouldMaskLongSecretRun(run) ? credentialPlaceholder : run));
}

/** Remaining credential heuristics, deliberately AFTER the e-mail stage. */
function redactResidualCredentialHeuristics(text: string, credentialPlaceholder: string): string {
  let out = text.replace(TOKEN_PREFIX_RE, () => credentialPlaceholder);
  out = out.replace(JWT_RE, () => credentialPlaceholder);
  return redactLongSecretRuns(out, credentialPlaceholder);
}

/**
 * Legacy credentials-only helper (kept exported for compatibility; no production caller).
 * It never handles paths, e-mails or network identifiers. E-mail-like strings are not a
 * supported use of this API; full-text exits must call redactPrivateText.
 */
export function redactCredentialText(text: string, options: RedactCredentialOptions = {}): string {
  if (typeof text !== "string" || text.length === 0) return text;
  const credentialPlaceholder = inertPlaceholder(options.credentialPlaceholder, DEFAULT_CREDENTIAL_PLACEHOLDER);
  let out = redactPemPrivateKeyBlocks(text, credentialPlaceholder);
  out = redactStructuredBeforeEmail(out, credentialPlaceholder, "@");
  return redactResidualCredentialHeuristics(out, credentialPlaceholder);
}

/**
 * A raw UTF-16 slice may cut a rendered placeholder in half. Partial placeholders such as
 * "?[R…" are no longer inert (the next call would treat them as a fresh query/prefix), which
 * would break idempotence of capped output. Whenever the cut lands after the start of a
 * non-whitespace token that contains a placeholder and before/at that placeholder's end
 * (including truncating the raw key syntax immediately before the placeholder), drop the
 * whole token instead; the truncation marker then follows whitespace/complete syntax and the
 * prefix is a fixed point again. Single-character placeholders ("~") are skipped.
 */
function backOffCutInsidePlaceholder(out: string, cut: number, placeholders: readonly string[]): number {
  let next = cut;
  let changed = true;
  while (changed) {
    changed = false;
    for (const placeholder of placeholders) {
      let idx = out.indexOf(placeholder);
      while (idx >= 0) {
        const end = idx + placeholder.length;
        let tokenStart = idx;
        while (tokenStart > 0 && !/\s/u.test(out[tokenStart - 1]!)) tokenStart -= 1;
        if (next > tokenStart && next <= end) {
          if (tokenStart < next) {
            next = tokenStart;
            changed = true;
          }
        }
        idx = out.indexOf(placeholder, idx + 1);
      }
    }
  }
  return next;
}

/**
 * Full private-text funnel (the ONE authority for repo log/error/display exits).
 * Stage order and invariants are documented at the top of this file.
 */
export function redactPrivateText(text: string, options: RedactPrivateTextOptions = {}): string {
  let out = typeof text === "string" ? text : String(text ?? "");
  if (out.length === 0) return out;
  const safeOptions = options && typeof options === "object" ? options : {};

  const pathPlaceholder = inertPlaceholder(safeOptions.placeholder, DEFAULT_PATH_PLACEHOLDER);
  const homePlaceholder = inertPlaceholder(safeOptions.homePlaceholder, DEFAULT_HOME_PLACEHOLDER);
  const credentialPlaceholder = inertPlaceholder(safeOptions.credentialPlaceholder, DEFAULT_CREDENTIAL_PLACEHOLDER);
  // Compatibility: only inert strings are honoured. A legacy callback is ignored and falls
  // back to the default whole-address placeholder (partial masking belongs to structured fields).
  const emailPlaceholder = inertPlaceholder(
    typeof safeOptions.emailPlaceholder === "string" ? safeOptions.emailPlaceholder : undefined,
    DEFAULT_EMAIL_PLACEHOLDER,
  );
  const pathMode: RedactPathsMode = safeOptions.mode === "home" ? "home" : "all";
  const networkPolicy = normalizeNetworkPolicy(safeOptions.network);
  const atomicPlaceholders = new Set<string>();
  for (const p of [pathPlaceholder, homePlaceholder, credentialPlaceholder, emailPlaceholder]) {
    if (p.length >= 2) atomicPlaceholders.add(p);
  }
  if (networkPolicy !== null) {
    if (networkPolicy.internalHosts) atomicPlaceholders.add(networkPolicy.internalHostPlaceholder);
    if (networkPolicy.ipv4 !== "off") atomicPlaceholders.add(networkPolicy.ipv4Placeholder);
    if (networkPolicy.ipv6 !== "off") atomicPlaceholders.add(networkPolicy.ipv6Placeholder);
  }
  const atomicList = [...atomicPlaceholders].sort((a, b) => b.length - a.length);

  // Guards are chosen once from the untouched source text and every configured placeholder.
  // The URL "@" and protected P2 tokens are restored only after every recognizer has run.
  const guardHaystack = out + "\u0000" + pathPlaceholder + "\u0000" + homePlaceholder + "\u0000" +
    credentialPlaceholder + "\u0000" + emailPlaceholder + "\u0000" + JSON.stringify(safeOptions.network ?? null);
  const atGuard = chooseAtGuard(guardHaystack);
  const protectedMarker = chooseAtGuard(guardHaystack + atGuard);

  // A final network placeholder can end in ">" (e.g. "<INTERNAL_HOST>") followed by a URL path
  // "/x". On a second call the path scanner would otherwise see ">/x" as a POSIX path. Park
  // already-present network placeholders behind opaque markers while recognizers run, then
  // restore them verbatim; freshly produced placeholders are inserted later at stage 5.
  let shieldReserved = guardHaystack + atGuard + protectedMarker;
  const shields: Array<{ marker: string; placeholder: string }> = [];
  const networkMarkers = new Map<string, string>();
  if (networkPolicy !== null) {
    const placeholders = new Set<string>();
    if (networkPolicy.internalHosts) placeholders.add(networkPolicy.internalHostPlaceholder);
    if (networkPolicy.ipv4 !== "off") placeholders.add(networkPolicy.ipv4Placeholder);
    if (networkPolicy.ipv6 !== "off") placeholders.add(networkPolicy.ipv6Placeholder);
    for (const placeholder of [...placeholders].sort((a, b) => b.length - a.length)) {
      if (placeholder.length === 0) continue;
      const marker = chooseAtGuard(shieldReserved);
      shieldReserved += marker;
      shields.push({ marker, placeholder });
      networkMarkers.set(placeholder, marker);
      out = out.split(placeholder).join(marker);
    }
  }

  // 1. PEM private-key blocks: multiline, any inner bytes; must be claimed before everything.
  out = redactPemPrivateKeyBlocks(out, credentialPlaceholder);

  // 2. Absolute paths (default all; explicit legacy home only when caller asks).
  out = redactPaths(out, {
    mode: pathMode,
    homeDirs: safeOptions.homeDirs,
    placeholder: pathPlaceholder,
    homePlaceholder,
  });

  // 3. Structured credential forms before e-mail.
  out = redactStructuredBeforeEmail(out, credentialPlaceholder, atGuard);

  // 4. Fail-closed e-mail / "@" span mask. `redactEmails:false` is intentionally ignored.
  //    Allowed P2 package coordinates are parked behind an opaque marker and restored only
  //    after every heuristic has finished.
  const emailStage = redactEmailsByBoundary(out, emailPlaceholder, protectedMarker);
  out = emailStage.text;

  // 5. Optional network identifiers. Default OFF; only repos that declare `network` opt in.
  //    Fresh placeholders are emitted as opaque markers and restored in stage 7.
  out = redactNetworkIdentifiers(out, networkPolicy, networkMarkers);

  // 6. Remaining credential heuristics (token prefixes, JWT, broad long runs). Network markers
  //    are private-use characters: no token prefix/JWT/long-run regex can match inside them.
  out = redactResidualCredentialHeuristics(out, credentialPlaceholder);

  // 7. Restore parked P2 coordinates, the URL "@" and network placeholders, then apply maxLength last. A cap may
  //    never split a restored raw P2 coordinate: cut back to its start and emit the marker
  //    instead, so the capped output is still an idempotent fixed point.
  if (emailStage.protectedTokens.length > 0) {
    const pieces = out.split(protectedMarker);
    if (pieces.length === emailStage.protectedTokens.length + 1) {
      let restored = pieces[0]!;
      for (let i = 0; i < emailStage.protectedTokens.length; i += 1) {
        restored += emailStage.protectedTokens[i]! + pieces[i + 1]!;
      }
      out = restored;
    }
  }
  if (out.indexOf(atGuard) >= 0) out = out.split(atGuard).join("@");
  for (let i = shields.length - 1; i >= 0; i -= 1) {
    const shield = shields[i]!;
    if (out.indexOf(shield.marker) >= 0) out = out.split(shield.marker).join(shield.placeholder);
  }

  const maxLength = safeOptions.maxLength;
  if (maxLength !== undefined && Number.isFinite(maxLength)) {
    const limit = Math.max(0, Math.floor(maxLength));
    if (out.length > limit) {
      const marker = safeOptions.truncationMarker ?? DEFAULT_TRUNCATION_MARKER;
      if (limit === 0) return "";
      if (marker.length >= limit) return marker.slice(0, limit);
      let cut = limit - marker.length;
      cut = backOffCutInsidePlaceholder(out, cut, atomicList);
      if (emailStage.protectedTokens.length > 0) {
        // Locate each restored P2 token in final order; any full allowed coordinate in the
        // output necessarily came from the protected-token queue.
        let searchFrom = 0;
        for (const token of emailStage.protectedTokens) {
          const at = out.indexOf(token, searchFrom);
          if (at < 0) break;
          const end = at + token.length;
          if (cut > at && cut < end) {
            cut = at;
            break;
          }
          searchFrom = end;
        }
      }
      return out.slice(0, cut) + marker;
    }
  }
  return out;
}
