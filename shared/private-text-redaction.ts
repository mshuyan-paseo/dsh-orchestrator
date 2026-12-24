/**
 * private-text-redaction.ts — single shared authority for path / credential / email redaction
 * (dispatch 143-M, master template; synced to every plugin repo by scripts/sync-gates.mjs).
 *
 * Pure, zero-dependency, no Node APIs: safe to bundle in the desktop/mobile client, the plugin
 * server process and the zero-dependency generated bridge/launcher scripts. Only plain erasable
 * TypeScript syntax is used (no enum / namespace / parameter properties), so Node 24 type
 * stripping can import this file directly in tests and in the master selftest.
 *
 * Public API
 *   redactPaths(text, options)            path spans only
 *   redactCredentialText(text)            credentials only (Bearer/Basic, URL userinfo+query,
 *                                         well-known token prefixes, whole PEM private-key blocks,
 *                                         key/value assignments, long secret-like runs)
 *   redactPrivateText(text, options)      paths -> structural credentials -> optional emails ->
 *                                         long-secret heuristic -> cap
 *                                         (paths are removed before the credential long-secret /
 *                                         URL rules so those heuristics can never bite a
 *                                         forward-slash absolute path first; when email masking is
 *                                         enabled, real addresses are masked BEFORE the broad
 *                                         >=32-char long-secret heuristic so a long local part or
 *                                         domain label can never be half-masked as [REDACTED]@domain)
 *
 * Credential rules (rework 1)
 *   keys:     key identifiers are split on `_`, `-`, `.` and camel-case/acronym boundaries and
 *             are sensitive when their words END with token / secret / password / passwd / pwd /
 *             passphrase / authorization / cookie or a sensitive phrase (api key, access key,
 *             private key, secret key, session key, …). Covers PASEO_TOKEN, OPENAI_API_KEY,
 *             AWS_SECRET_ACCESS_KEY, clientSecret, my-api-key, X-Auth-Token, DB_PASSWORD, GH_TOKEN.
 *             Not sensitive: max_tokens, tokenizer, token-limit, token usage:, secretary, passwordless.
 *   forms:    key=value / key: value / quoted keys / JSON (incl. escaped quotes);
 *             whitespace-separated CLI options only for `--flag value` (e.g. --client-secret x).
 *   long runs: standard UUIDs and UUIDs embedded in ordinary word-prefixed identifiers
 *             (foreground-turn-<uuid>-22) are preserved unless they are a sensitive key's value
 *             (redacted earlier by the key/value rule). Uppercase+underscore error codes without
 *             digits (ERR_MODULE_NOT_FOUND_IN_PACKAGE_SCOPE) are preserved. 40+ hex and other
 *             >=32-char secret-like runs remain masked.
 *
 * Path rules (character scanner, NOT stacked regular expressions)
 *   starts:   drive `C:\` / `C:/`, UNC `\\server\share` / `\\?\`, forward UNC `//server/share`,
 *             `file:/…` / `file:///…`, POSIX `/…`, home shorthand `~/…`. A path may directly
 *             follow `ENOENT:` / `detail:` style error/diagnostic prefixes (and any drive path may
 *             immediately follow a word, e.g. `logC:\private\a.txt`). Normal URLs, MIME types,
 *             dates, ratios, slash words, relative paths and ordinary command arguments never
 *             start a path span.
 *   quoted:   an opening ' or " directly before the start keeps the span whole; the same quote
 *             inside the path is an apostrophe when followed by a word character; a candidate
 *             closing quote must be followed by end / whitespace / punctuation / parenthesis and,
 *             when ambiguous, is re-checked against the following path segments. The other quote
 *             character is an ordinary path character. Quoted normal URLs are never touched.
 *   unquoted: spaces are consumed greedily ("better over-redact than leak") through `Program
 *             Files (x86)`, `O'Brien`, pure alphabetic tail words and extension-less directories.
 *             Stops at newline/CR/tab/control chars, full-width punctuation, straight/curly quotes
 *             that close a span, `: ` and `; ` style sentence separators, `;`, angle brackets,
 *             brackets, backtick, and before a following normal URL.
 *   modes:    mode "all" replaces home-class paths with homePlaceholder and every other absolute
 *             path with placeholder. mode "home" replaces only home-class paths (the supplied
 *             homeDirs plus generic `X:\Users\<name>`, `/home/<name>`, `/Users/<name>`, `~/…`
 *             forms) and leaves non-home absolute paths untouched for diagnostics.
 *   idempotent: placeholders contain no path start; a second pass is a no-op.
 *
 * redactPrivateText options: { mode, homeDirs, placeholder, homePlaceholder, redactEmails,
 *   emailPlaceholder (string or (address) => string), maxLength, truncationMarker }. Redaction
 *   always happens BEFORE the final cap; the truncation marker is counted inside maxLength so the
 *   result is strictly <= maxLength.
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
 * Email replacement: either a fixed string, or a callback invoked once for every recognized
 * complete address with that raw address text (quoted local parts and domain literals included).
 * The returned string is written verbatim at the address span; it then goes through the rest of
 * the funnel (long-secret heuristic, maxLength cap). Idempotence is guaranteed only for an inert
 * string placeholder (the default or a marker that cannot be re-recognized as an address): a
 * callback's output may itself contain @ or address-like text, so the caller owns its
 * purity/idempotence (224-M addendum).
 */
export type EmailPlaceholder = string | ((address: string) => string);

export interface RedactPrivateTextOptions extends RedactPathsOptions {
  /** Also mask email addresses (default false: path/credential callers opt in explicitly). */
  redactEmails?: boolean;
  /**
   * Replacement for email addresses when redactEmails is true. Default "[邮箱已隐藏]".
   * An inert string (default or any marker not re-recognized as an address) is used verbatim for
   * every address and stays idempotent. A callback receives each recognized raw address once and
   * its return value is inserted verbatim; the caller is responsible for callback idempotence and
   * for not returning unmasked private data.
   */
  emailPlaceholder?: EmailPlaceholder;
  /** Replacement for credential values/tokens. Default "[REDACTED]" (e.g. local-daemon uses "<REDACTED>"). */
  credentialPlaceholder?: string;
  /** Optional strict maximum length applied AFTER all redaction. Omit for no cap. */
  maxLength?: number;
  /** Appendix counted INSIDE maxLength when truncating. Default "…". */
  truncationMarker?: string;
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

/**
 * Structural credential rules (steps 1-5b): URL userinfo/query, Authorization schemes, well-known
 * token prefixes/JWT, key/value assignments and Chinese credential labels. Split from the broad
 * long-run heuristic so redactPrivateText can run these precise rules before email masking (URL
 * userinfo must win over email recognition) and defer only step 6 until after emails are masked.
 */
function redactStructuredCredentialText(text: string, credentialPlaceholder: string): string {
  let out = text;
  // 1. URL userinfo: scheme://user[:pass]@host -> scheme://[REDACTED]@host
  out = out.replace(URL_USERINFO_RE, (_match, scheme: string) => `${scheme}${credentialPlaceholder}@`);
  // 2. URL query strings: scheme://host/path?query[#frag] -> ...?[REDACTED][#frag]
  out = out.replace(URL_QUERY_RE, (_match, base: string) => `${base}?${credentialPlaceholder}`);
  // 3. Authorization schemes: Bearer / Basic tokens.
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, (_match, scheme: string) => `${scheme} ${credentialPlaceholder}`);
  // 4. Whole PEM private-key blocks first: header + armour + every body line (incl. <32-char
  // final line) + footer become one placeholder before token/JWT/key-value rules look inside.
  out = redactPemPrivateKeyBlocks(out, credentialPlaceholder);
  // 4b. Well-known token prefixes and JWTs.
  out = out.replace(TOKEN_PREFIX_RE, () => credentialPlaceholder);
  out = out.replace(JWT_RE, () => credentialPlaceholder);
  // 5. Key/value assignments (quoted keys/values, JSON, escaped quotes).
  out = redactKeyValuePairs(out, credentialPlaceholder);
  // 5b. Chinese credential labels (dispatch 146).
  out = redactChineseLabelPairs(out, credentialPlaceholder);
  return out;
}

/**
 * Step 6: broad long secret-like runs (hex/base64 tokens, hashes, >=32 chars), preserving ordinary
 * UUID identifiers and uppercase+underscore error codes. Sensitive-key UUID values were already
 * redacted in step 5, so they never reach this preservation rule.
 */
function redactLongSecretRuns(text: string, credentialPlaceholder: string): string {
  return text.replace(LONG_SECRET_RUN_RE, (run) => (shouldMaskLongSecretRun(run) ? credentialPlaceholder : run));
}

/** Redact credential material from free-form text (no path/email handling, no cap). Idempotent. */
export function redactCredentialText(text: string, options: RedactCredentialOptions = {}): string {
  if (typeof text !== "string" || text.length === 0) return text;
  const credentialPlaceholder = options.credentialPlaceholder ?? CREDENTIAL_PLACEHOLDER;
  return redactLongSecretRuns(redactStructuredCredentialText(text, credentialPlaceholder), credentialPlaceholder);
}

/* ------------------------------------------------------------------ */
/* emails                                                              */
/* ------------------------------------------------------------------ */

/**
 * ═════════════════════════════════════════════════════════════════════
 * 邮箱脱敏唯一契约（224-M 默认遮蔽重设计；后续复审直接引用本块）
 * ═════════════════════════════════════════════════════════════════════
 * 入口与顺序
 *   - 仅 redactPrivateText(text,{redactEmails:true}) 启用；redactCredentialText 不做邮箱。
 *   - 管道：路径 -> 结构化凭据（URL userinfo/query 必须先赢）-> 邮箱（本段）-> 长密钥启发式
 *     -> 可选 maxLength 截断。截断永远在脱敏之后；默认占位符 [邮箱已隐藏]，可由
 *     emailPlaceholder 覆盖：字符串对整个地址原样写入；回调 (address)=>string 对每个识别出的
 *     完整地址调用一次，入参为该地址原文（含引号本地部、域字面量，即被替换的完整 raw 切片），
 *     返回值原样写入该地址区间，之后照常经过长密钥与截断（回调输出不再被邮箱规则重扫）。
 *     本契约处理纯文本中的 addr-spec 形态，不解析 MIME/HTML。
 *
 * E1 总原则：隐私优先、默认遮蔽
 *   - 方向是“证明不属于邮箱才放行”，不是“证明是合法 TLD 才遮”。契约内形态在首次调用即整封
 *     识别并替换：默认/字符串占位符下本地部（含 quoted-string 的引号与转义内容）和域名/
 *     域字面量整体消失，不残留本地部、域名标签、TLD 或域字面量片段；回调占位符下整个地址
 *     原文交给回调一次、返回值原样写入（可保留可辨认部分打码），由调用方决定打码内容。
 *   - 例外只有 E3a 的三类，且都必须对整个域名成立；判断不出、未委派、未知文字、混合文字、
 *     末标签带数字一律视为邮箱。
 *   - 幂等：仅对默认/惰性字符串占位符（不含 @、不会被重识别为地址）保证：对输出再次调用
 *     redactPrivateText(out,同一 opts) 必须不变；带外层无效文本的 fallback、保留的非邮箱文本
 *     与 cap 截断输出同样幂等。回调的返回值原样写入、可能自身含 @ 或地址形态，其幂等性
 *     （以及是否泄漏）由回调调用方自行负责；本契约只保证一次调用中每个识别出的地址恰好回调一次。
 *
 * E2 本地部（@ 左侧）
 *   a) 普通 dot-atom / EAI 连续段：ASCII 字母数字、._%+-、Latin 字母；RFC 5322 atext 标点
 *      ! # $ & ' * / = ? ^ _ ` { | } ~ 可在内部（含连续）；仅前导的 atext 标点视为外部包裹
 *      并留在占位符外。非 ASCII Unicode 字母/组合符属 EAI；Latin-1/Extended 与 ASCII 同属
 *      Latin。EAI 正文边界：紧贴 ASCII 本地部的非 Latin 文字（中文正文）不属于本地部；Unicode
 *      直接邻接 @、或以 ./+/数字连接、或连成同一 run 时整体遮蔽。空格不是本地部字符：
 *      alice @example.com、alice@ example.com 不构成邮箱。
 *   b) quoted-string：未转义开口 " + 内容 + 未转义闭合 "，闭合引号后紧邻 @。内容长度
 *      1..128 UTF-16 code units，至少一个非空白字符，不得含 C0 控制符或 DEL；其余可打印字符
 *      （含空格、@、Unicode、转义引号/反斜杠）均可。字符前连续反斜杠为奇数则该字符被转义；
 *      闭合引号本身必须未转义。
 *   c) 引号区间优先：扫描 @ 前，对每个“未转义闭合 " 后紧邻 @”用与 b) 相同回看规则识别
 *      [open, close]；区间内 @ 登记为内部 @，不得先当独立邮箱。内部 @ 先验证外层 @ 后的域名
 *      （普通域名或域字面量，按 E3/E4）：外层有效则整个 quoted-string + 外层 @域名一次遮蔽
 *      为单一占位符（"alice@example.com"@example.org -> [邮箱已隐藏]）；外层无效（缺失、
 *      非邮箱资源名等）则回退普通规则各自遮内部地址，外层引号/文本保留
 *      （"alice@example.com"@2x.mov -> "[邮箱已隐藏]"@2x.mov）。无外层 @ 的包裹引号不构成
 *      区间；重叠候选取 open 最小再 close 最小。预识别与回看均线性有界（每候选 <=128）。
 *
 * E3 域名（@ 右侧）
 *   a) 默认遮蔽与连字符回滚：取 @ 后最大原始 run（ASCII 字母数字、点、连字符与 Unicode 字母/
 *      组合符）。先剥离尾部 ASCII . 与 -（留在正文），再对末标签按文字系统切分：ASCII/Latin
 *      标签遇非 Latin 字符即止（例子.com了解详情 -> 遮 例子.com，保留 了解详情）；非 Latin
 *      标签遇 Latin 字符即止（example.рфtest -> 遮 example.рф，保留 test）。末标签含 ASCII -
 *      且非 xn-- 形态时，回滚到该标签第一个 - 之前重新判定。回滚后域名有至少两个非空点分
 *      标签，且末标签以至少两个字母开头（\p{L}，任意文字；允许 ASCII 与变音符/组合符混写，
 *      如 vermögensberater、münchen、भारत），即视为邮箱并遮蔽整段地址。只检查开头字母段：
 *      其后的数字/连字符/字母不限，com1、co1m、com123abc、xn--fiqs8s 均合格；
 *      alice@example.com1 -> [邮箱已隐藏]；alice@example.com2024年 切分后遮
 *      example.com2024，保留 年；alice@example.com-please -> [邮箱已隐藏]-please。
 *      pkg@1.2.3-rc、pkg@release-1.3.0-rc 回滚后末标签为纯数字，自然不遮，不属例外也不另写
 *      规则。
 *      —— 例外只有三类，全部对回滚后的整个域名判定，不得只看尾段：
 *      (1) 资源扩展名：末标签 ∈ NON_EMAIL_ASSET_TLDS（E5，全部未委派），如 report@example.docx；
 *      (2) 数字密度资源名：整个域名符合 E5 的 数字倍率x.资源扩展名，如 clip@2x.mov；
 *      (3) 完整版本号：整个域名匹配 ^v?\d+(?:\.\d+){2,}(?:-预发布)?$（大小写不敏感，数字为
 *          ASCII）。预发布是 - 后以 . 分隔的标识，每个标识必须是纯数字、字母数字混合片段
 *          （同时含 ASCII 字母与数字，如 rc1、beta02、rc01）或预发布词表
 *          PRERELEASE_VERSION_WORDS 中的词：alpha、beta、rc、canary、pre、preview、nightly、
 *          snapshot、prerelease、experimental、insiders、milestone、candidate、devel。
 *          词表只收 IANA 快照未委派的词并由自测证明交集为空；真实 TLD dev、next 不得进入。
 *          例：pkg@1.2.3-alpha.beta、pkg@v2.0.0-rc.canary、pkg@1.2.3-rc1.beta 保留；
 *          alice@v1.2.3-rc.dev、alice@v1.2.3-rc.next 整封遮蔽。v1.2.3-rc.example.com、
 *          release-1.3.0-rc.example.com、example-1.2.3-rc.com、example.1.2.3-rc.com、
 *          v1.2.3-alpha.beta.example.co.uk 整个域名不是完整版本号，一律整封遮蔽。
 *      NON_EMAIL_ASSET_TLDS 的例外按整个域名的末标签判定；密度与版本例外按整个域名匹配。
 *      未委派后缀 example.invalid 与真实后缀 example.mov/.map/.ai/.zip 等一律默认遮蔽，
 *      不存在逐例白名单或“合法 TLD 名单”。
 *   b) 域字面量：@ 后紧邻 [ 时只按 RFC 字面量校验，合法则含 [ ] 整体属于地址并遮蔽；不做普通
 *      域名回退。合法仅两类：[d.d.d.d] IPv4，恰 4 段 ASCII 十进制，1..3 位，值 0..255（为
 *      隐私允许前导零）；[IPv6:addr]，标签大小写不敏感，addr 按 RFC 4291：1..8 个 1..4 位 hex
 *      组，至多一个 :: 且须压缩至少一组（有 :: 时显式组总数 <=7，无 :: 恰 8 组），支持末 32 位
 *      内嵌 IPv4（::ffff:192.0.2.128）。拒绝非数字/溢出/少段多段/端口/多个 ::/八组又带 ::/
 *      未带标签的 [2001:db8::1]/IPv4: 等标签/区域 ID %eth0/空格控制符非 ASCII/嵌套 [。
 *      内容上界 50；关闭 ] 只在固定窗口内查找，未闭合/超长立即判非字面量，线性有界。
 *
 * E4 TLD 与 Han 文种（默认放行面）
 *   - 非 Han 末标签不查委派表、不要求 TLD 白名单形态：ASCII（含任意大小写）、punycode
 *     xn--[a-z0-9-]{2,}、任意文字的非 Han Unicode 标签（рф、भारत、ελ、ストア、ASCII 与变音符
 *     混写的 vermögensberater/vermögensberatung）全部走默认遮蔽。真实 TLD .mov/.map 与资源
 *     例外无关：alice@example.mov、alice@sub.example.MOV、alice@example.map 必须整封遮蔽。
 *   - Han TLD：KNOWN_CJK_TLDS 固定为 IANA 根区
 *       https://data.iana.org/TLD/tlds-alpha-by-domain.txt
 *       Version 2026122400, Last Updated Thu Dec 24 07:07:01 2026 UTC
 *     的 151 个 XN-- 条目经 IDNA 解码后 59 个含 Script=Han 的已委派标签，另保留仅测试用、
 *     未委派的 "测试"。完整 1435 条快照离线保存为自测夹具 fixtures/iana-tlds-2026122400.txt，
 *     测试不联网。Han 标签仍按原码点最长前缀 label.startsWith(tld)：例子.公司失败 ->
 *     [邮箱已隐藏]失败；网站优化 -> [邮箱已隐藏]优化；嘉里大酒店优先于嘉里。
 *   - 表外 Han 回退（隐私优先，有意取舍）：末标签含 Han 但无表内前缀时先记住整体；若其前
 *     有点，尝试去掉该末标签后的较短域名：较短域名仍为邮箱形态时只遮较短地址并保留点及 Han
 *     尾（example.com.谢谢 -> [邮箱已隐藏].谢谢）；否则整段遮蔽原始候选（example.未知汉 ->
 *     [邮箱已隐藏]）。新清单才委派的 Han TLD 在表更新前按此保守回退；维护时整体替换表与
 *     自测常量，不逐例补丁；未来混入的假名/汉字条目沿用同一 startsWith 最长前缀逻辑。
 *
 * E5 两类结构性例外（集合适用于整个域名）
 *   - NON_EMAIL_ASSET_TLDS（80 项）只收 IANA 快照确认未委派的常见资源扩展名：webp、png、jpg、
 *     svg、avif、css、js、ts、json、html、xml、woff2、wasm、mp4、pdf、csv、txt、log、yaml、
 *     docx、tar、avi、mkv、svgz、psd、aiff、opus 等（全集见常量）。快照证明其 80 项与已委派
 *     TLD 交集为空；已委派的 .mov/.map 绝不在内。仅当整个域名的末标签（大小写不敏感）命中
 *     集合时保留：report@example.docx、note@example.tar；clip@example.mov、alice@example.map
 *     仍遮蔽。
 *   - 数字密度结构规则：整个域名恰为 ^\d+(?:\.\d+)?x\.([A-Za-z][A-Za-z0-9]*)$（大小写不敏感），
 *     且扩展名小写 ∈ DENSITY_RESOURCE_EXTENSIONS = NON_EMAIL_ASSET_TLDS ∪ {mov,map}。倍率是
 *     一个或多个 ASCII 数字，可选 . 再跟数字（1x、2x、2.5x、007x）。整个域名只有这两个标签、
 *     前标签为数字倍率加 x、后标签为资源扩展名才保留：clip@2x.mov、design@3x.psd、
 *     photo@1.5x.png、data@2x.map、CLIP@2X.MOV。只让渡这一结构，不整体白名单 .mov/.map：
 *     alice@example.mov、icon@x.mov、alice@2x.zip、alice@2x.ai、alice@2x.company、
 *     alice@2x.mov.example 均遮蔽；规则只看域名，与本地部无关（icon@2x.mov、alice@2x.mov 保留）。
 *   - 完整版本号见 E3a(3)。三类之外不存在任何保留分支；资源扩展名集合与预发布词表对快照的
 *     空交集由自测夹具断言，不靠注释声明。
 *
 * E6 边界与管道不变量
 *   - 句末 ASCII . / -、省略点、破折号、全角标点、空白、括号/尖括号/Markdown/反引号/引号包裹
 *     不进入地址；有效末标签后的 -word 后缀经回滚留在占位符外；以非地址字符分隔的多地址各自
 *     遮蔽。
 *   - 超长本地部/域名不截半：邮箱规则先于长密钥 >=32 字符启发式与 maxLength 截断；跨 cap
 *     边界不得残留任何本地部/域名/字面量片段。redactEmails=false 时不走本段（既有语义），
 *     回调不会被调用。回调返回值写入后同样受后续长密钥规则与 maxLength 截断约束。
 *   - 线性有界：域扫描、连字符回滚、整域名版本/密度匹配均为线性；100KB 对抗输入、IANA 全表
 *     穷举、例外闭合与固定种子属性测试见 private-text-redaction-selftest.mjs。
 *
 * E7 明确不支持项（不在本契约保证内，不按个例扩展）
 *   1) 纯标点本地部（!@example.com、...@example.com、+@example.com）：与正文运算符/包裹标点
 *      无法可靠区分；本地部修剪前导包裹标点后须有字母数字或 EAI 字符核心，否则不视为地址。
 *   2) 裸 emoji/符号本地部（😀@example.com、♞@example.com）：Unicode 符号/象形不属 L/M 或
 *      atext，与正文 emoji 不可判，不支持；quoted-string 内的 emoji 属可打印内容，按 E2b。
 *   3) 无分隔的多地址拼接（alice@example.comBob@example.org、a@b@c@example.com 等裸串）：
 *      字符连成单一 run 无法唯一切分，不承诺拆分。空白、逗号、分号、括号、尖括号、引号、
 *      全角标点分隔的多地址支持；quoted-string 外层 + 内部地址按 E2c。
 *   4) 带空白/注释的 addr-spec（alice @example.com、alice@ example.com、(comment)alice@…）：
 *      纯文本中空白是词边界，不跨空白或注释拼地址；<alice@example.com> 支持并保留 < >。
 *   5) 原始/非标准域字面量：无方括号 user@2001:db8::1、缺 IPv6: 标签、IPv4:、IPvFuture、
 *      通用地址标签、区域 ID %eth0、畸形/未闭合 [、超过 E3b 上界：不遮（防 @[任意文字] 误遮）。
 *   6) 非地址形态域名：单标签（localhost、intranet）、含下划线或非法标点、末标签以数字或
 *      不足两个字母开头（example.123、example.c、example.c0m、example.a1b2）、以 - 开头的
 *      候选不当作互联网邮箱；回滚后末标签为纯数字/不足两个字母开头的形态（含 E3a 的
 *      pkg@1.2.3-rc、pkg@release-1.3.0-rc）自然不遮，不属三类例外。ASCII - 结尾先作句末标点
 *      剥离并留在正文。默认遮蔽不核对委派，未委派的 example.invalid 照样遮蔽。
 *   7) 非 Han 的通用 Unicode 标签不做已知表/长前缀语义切分：整标签接受到文字边界，可能吞并
 *      紧随的同文字正文；需要中文式“TLD 后接正文”切分的仅 E4 的 Han 表与回退覆盖。
 *   8) 超过 MAX_QUOTED_LOCAL_LENGTH（128）或含控制符的 quoted-string、转义破坏致闭合引号被
 *      转义的病态引号串：不按 quoted local 识别；内部独立合法地址仍按普通规则处理，但不保证
 *      整段当一封地址。上限用于有界线性扫描与防滥用。
 *   9) 晚于 Version 2026122400 才委派的 Han TLD，以及对域名做 IDNA 归一化/等价映射（全半角、
 *      大小写折叠、NFC/NFD 归一）：不做在线查询或隐式归一；按表与原始码点匹配，未知 Han 尾走
 *      E4 保守回退。维护时整体更新表、夹具与测试常量，不逐例加分支。
 */

/** Latin-1 Supplement / Latin Extended-A+B / Latin Extended Additional letters (excluding × ÷). */
function isLatinLetterCode(code: number): boolean {
  return (
    (code >= 0x00c0 && code <= 0x00d6) ||
    (code >= 0x00d8 && code <= 0x00f6) ||
    (code >= 0x00f8 && code <= 0x024f) ||
    (code >= 0x1e00 && code <= 0x1eff)
  );
}

/**
 * Whole-domain resource-extension exception (224-M, contract E3a/E5): file/asset extensions that
 * are NOT delegated in the pinned IANA root zone snapshot (Version 2026122400, Last Updated
 * Thu Dec 24 07:07:01 2026 UTC). Under default masking every non-Han final label opening with
 * 2+ letters is email-shaped; only a domain whose final label is listed here stays readable, so
 * ordinary filenames such as `icon@2x.webp`, `banner@3x.png`, `app@2x.js`, `icon@2x.svgz`,
 * `design@3x.psd` or `report@example.docx` survive while real delegated suffixes are masked.
 * ONLY extensions absent from that IANA snapshot belong here; the master selftest reads this
 * exported runtime set and proves its intersection with the offline snapshot fixture is empty.
 * Real delegated TLDs that double as resource extensions (`.mov`, `.map`, `.zip`, `.ai`, `.md`,
 * `.py`, `.pl`, `.rs`, `.sh`, `.so`, `.ps`, …) must NOT be listed: they remain valid email TLDs.
 * Numeric density names such as `icon@2x.mov` or `data@2x.map` are kept by the whole-domain
 * structural rule below instead of by a TLD whitelist, so `alice@example.mov` /
 * `alice@example.map` stay whole-address masked.
 * 220-M additions verified against the snapshot: avi, mkv, svgz, psd, aiff, opus, docx, tar;
 * `map` was the only existing entry that the snapshot showed to be a real delegated TLD and was
 * moved out (its density forms are preserved structurally).
 */
export const NON_EMAIL_ASSET_TLDS: ReadonlySet<string> = new Set([
  "webp", "png", "jpg", "jpeg", "jpe", "jfif", "gif", "svg", "avif", "ico", "bmp", "tif", "tiff",
  "heic", "heif", "apng", "css", "js", "mjs", "cjs", "jsx", "tsx", "ts", "mts", "cts",
  "json", "jsonc", "json5", "html", "htm", "xhtml", "xml", "xsl", "xslt", "wasm", "woff", "woff2",
  "ttf", "otf", "eot", "scss", "sass", "less", "styl", "webm", "mp4", "mp3", "wav", "ogg", "flac",
  "aac", "m4a", "pdf", "csv", "txt", "log", "yml", "yaml", "toml", "ini", "bak", "tmp", "lock",
  "vue", "svelte", "pcss", "postcss", "webmanifest", "jsonl", "ndjson", "avifs", "jxl",
  "avi", "mkv", "svgz", "psd", "aiff", "opus", "docx", "tar",
]);

/**
 * 数字密度结构规则（契约 E5）：域名整体为“数字倍率x.资源扩展名”时是图片/资源密度后缀，不是
 * 邮箱。资源扩展名集合 = IANA 未委派资源集合 + 两个真实 TLD 资源扩展名 mov/map；不对任意 TLD
 * 生效（alice@2x.company、alice@2x.com、alice@2x.ai、alice@2x.zip 仍按邮箱遮蔽）。
 */
const DENSITY_RESOURCE_EXTENSIONS = new Set<string>([...NON_EMAIL_ASSET_TLDS, "mov", "map"]);
const EMAIL_DENSITY_SUFFIX_DOMAIN_RE = /^\d+(?:\.\d+)?x\.([a-z][a-z0-9]*)$/i;

function isEmailDensitySuffixDomain(domain: string): boolean {
  const matched = EMAIL_DENSITY_SUFFIX_DOMAIN_RE.exec(domain);
  return matched !== null && DENSITY_RESOURCE_EXTENSIONS.has(matched[1].toLowerCase());
}

/**
 * Prerelease identifiers accepted by the WHOLE-DOMAIN version exception (contract E3a).
 * Only words that are NOT delegated TLDs in the pinned IANA root zone snapshot may be listed;
 * the selftest proves the intersection with the snapshot fixture is empty. Real TLDs such as
 * `dev` and `next` are deliberately absent: `v1.2.3-rc.dev` / `v1.2.3-rc.next` stay masked.
 */
export const PRERELEASE_VERSION_WORDS: ReadonlySet<string> = new Set([
  "alpha", "beta", "rc", "canary", "pre", "preview", "nightly",
  "snapshot", "prerelease", "experimental", "insiders", "milestone", "candidate", "devel",
]);

/**
 * Whole-domain dotted numeric version: `v?数字(.数字){2,}`, optionally followed by `-` and
 * dot-separated prerelease identifiers ([0-9A-Za-z]+ only). The anchors are the point of the
 * rule: a version-shaped prefix such as `v1.2.3-rc.example.com` or `example-1.2.3-rc.com`
 * never matches, so real TLD suffixes are always masked. Every prerelease identifier must then
 * be pure digits, an alphanumeric mixed version fragment (`rc1`), or a vocabulary word.
 */
const EMAIL_VERSION_DOMAIN_RE = /^v?\d+(?:\.\d+){2,}(?:-([0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*))?$/i;

function isEmailVersionPrereleaseIdentifier(identifier: string): boolean {
  if (/^\d+$/.test(identifier)) return true;
  if (/[A-Za-z]/.test(identifier) && /\d/.test(identifier) && /^[A-Za-z0-9]+$/.test(identifier)) return true;
  return PRERELEASE_VERSION_WORDS.has(identifier.toLowerCase());
}

function isEmailVersionDomain(domain: string): boolean {
  const matched = EMAIL_VERSION_DOMAIN_RE.exec(domain);
  if (matched === null) return false;
  const prerelease = matched[1];
  if (prerelease === undefined) return true;
  return prerelease.split(".").every(isEmailVersionPrereleaseIdentifier);
}

const UNICODE_LETTER_RE = /^\p{L}$/u;
const UNICODE_MARK_RE = /^\p{M}$/u;
const LATIN_SCRIPT_RE = /^\p{Script=Latin}$/u;
const HAN_SCRIPT_RE = /^\p{Script=Han}$/u;
const IDN_PUNYCODE_TLD_RE = /^xn--[a-z0-9-]{2,}$/i;

/**
 * IANA-delegated Han TLDs — FULL root-zone snapshot, pinned (dispatch 220-M, contract E4).
 *
 * Source : https://data.iana.org/TLD/tlds-alpha-by-domain.txt
 * Version: 2026122400, Last Updated Thu Dec 24 07:07:01 2026 UTC
 * Method : decoded every XN-- entry to Unicode (IDNA/UTS#46 via WHATWG domainToUnicode) and kept
 *          the 59 labels containing at least one Script=Han character. The snapshot has 151
 *          XN-- entries in total: 59 Han, 9 pure-kana (no Han; they run through the generic
 *          non-Han default-mask branch) and 0 entries mixing kana with Han.
 * Legacy : "测试" is NOT an IANA-delegated TLD (absent from the snapshot). It is kept only
 *          because the 217-M contract/tests already promised this test-only entry; it is not a
 *          claim that the TLD exists. Do not add other test-only or guessed Han labels.
 *
 * Han prose has no word delimiters, so a Han TLD label is resolved by LONGEST known prefix:
 * `例子.公司失败` masks `alice@例子.公司` and leaves `失败` outside; `例子.网站优化` masks
 * `alice@example.网站` and leaves `优化`; 嘉里大酒店 (5 chars) wins over 嘉里 (2 chars).
 * Table-external Han labels keep the deliberate privacy-first fallback documented in E4: prefer a
 * shorter valid domain before the separating dot, otherwise over-mask the undecidable Han tail.
 * To refresh, replace the 59 delegated entries wholesale from the new IANA snapshot (and update
 * the selftest expectation constant); never patch individual audit samples into this table.
 */
const KNOWN_CJK_TLDS: readonly string[] = [
  "佛山", "慈善", "集团", "在线", "点看", "八卦", "公益", "公司", "香格里拉", "网站",
  "移动", "我爱你", "联通", "时尚", "微博", "淡马锡", "商标", "商店", "商城", "新闻",
  "家電", "中文网", "中信", "中国", "中國", "娱乐", "谷歌", "電訊盈科", "购物", "通販",
  "网店", "餐厅", "网络", "香港", "亚马逊", "食品", "飞利浦", "台湾", "台灣", "手机",
  "澳門", "政府", "机构", "组织机构", "健康", "招聘", "大拿", "世界", "書籍", "网址",
  "天主教", "游戏", "企业", "信息", "嘉里大酒店", "嘉里", "广东", "新加坡", "政务",
  "测试", // legacy test-only entry: NOT delegated in IANA Version 2026122400
];
const KNOWN_CJK_TLDS_BY_LENGTH = KNOWN_CJK_TLDS.slice().sort((a, b) => b.length - a.length);
const MAX_QUOTED_LOCAL_LENGTH = 128;
const MAX_DOMAIN_LITERAL_CONTENT_LENGTH = 50; // "IPv6:" (5) + longest RFC 4291 IPv6 text (45)

interface EmailCodePointInfo {
  cp: number;
  ch: string;
  start: number;
}

function isAsciiAlphaNumericCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function readEmailCodePointAt(text: string, index: number): EmailCodePointInfo {
  const first = text.charCodeAt(index);
  if (first >= 0xd800 && first <= 0xdbff && index + 1 < text.length) {
    const second = text.charCodeAt(index + 1);
    if (second >= 0xdc00 && second <= 0xdfff) {
      const cp = ((first - 0xd800) << 10) + (second - 0xdc00) + 0x10000;
      return { cp, ch: String.fromCodePoint(cp), start: index };
    }
  }
  return { cp: first, ch: text.charAt(index), start: index };
}

function readEmailCodePointBefore(text: string, index: number): EmailCodePointInfo {
  const second = text.charCodeAt(index - 1);
  if (second >= 0xdc00 && second <= 0xdfff && index >= 2) {
    const first = text.charCodeAt(index - 2);
    if (first >= 0xd800 && first <= 0xdbff) {
      const cp = ((first - 0xd800) << 10) + (second - 0xdc00) + 0x10000;
      return { cp, ch: String.fromCodePoint(cp), start: index - 2 };
    }
  }
  return { cp: second, ch: text.charAt(index - 1), start: index - 1 };
}

function isUnicodeLetterCodePoint(info: EmailCodePointInfo): boolean {
  return info.cp > 0x7f && UNICODE_LETTER_RE.test(info.ch);
}

function isUnicodeMarkCodePoint(info: EmailCodePointInfo): boolean {
  return info.cp > 0x7f && UNICODE_MARK_RE.test(info.ch);
}

/**
 * Non-Latin Unicode letters (Han, Cyrillic, Devanagari, Arabic, …) used to keep EAI local parts
 * apart from Chinese prose glued to an ASCII local part. Latin-1/Latin Extended letters (josé,
 * münchen, Üser) belong to the Latin local/domain alphabet and never trigger this boundary.
 */
function isNonLatinUnicodeLetter(info: EmailCodePointInfo): boolean {
  if (info.cp <= 0x7f) return false;
  if (isLatinLetterCode(info.cp)) return false;
  if (!UNICODE_LETTER_RE.test(info.ch)) return false;
  return !LATIN_SCRIPT_RE.test(info.ch);
}

function isLatinScriptCodePoint(info: EmailCodePointInfo): boolean {
  if (info.cp <= 0x7f) return true;
  if (isLatinLetterCode(info.cp)) return true;
  return LATIN_SCRIPT_RE.test(info.ch);
}

/* ---- local part: RFC 5322 dot-atom atext, quoted-string, RFC 6531 EAI ---- */

/** RFC 5322 local core: alphanumerics, the historical `._%+-` set and Latin letters. */
function isEmailLocalCoreCode(code: number): boolean {
  return isAsciiAlphaNumericCode(code) || code === 46 || code === 95 || code === 37 || code === 43 || code === 45 || isLatinLetterCode(code);
}

/**
 * Remaining RFC 5322 atext punctuation (`! # $ & ' * / = ? ^ ` { | } ~`). These are accepted
 * INSIDE a local part (glued to core characters) but are trimmed when they only lead the scanned
 * run, so external Markdown/code/quote wrappers such as `**alice@…`, `` `alice@… `` or `'alice@…`
 * are never swallowed as part of the local part.
 */
function isEmailAtextExtraCode(code: number): boolean {
  switch (code) {
    case 33: // !
    case 35: // #
    case 36: // $
    case 38: // &
    case 39: // '
    case 42: // *
    case 47: // /
    case 61: // =
    case 63: // ?
    case 94: // ^
    case 96: // `
    case 123: // {
    case 124: // |
    case 125: // }
    case 126: // ~
      return true;
    default:
      return false;
  }
}

function isOrdinaryEmailLocalCodePoint(info: EmailCodePointInfo): boolean {
  if (info.cp <= 0x7f) return isEmailLocalCoreCode(info.cp) || isEmailAtextExtraCode(info.cp);
  return isLatinLetterCode(info.cp) || isUnicodeLetterCodePoint(info) || isUnicodeMarkCodePoint(info);
}

/**
 * A double quote is a real delimiter only when it is not escaped by an immediately preceding odd
 * backslash run (contract E2b). Counting stops at the first non-backslash, so over the whole text
 * every backslash is visited at most once per quote boundary: linear.
 */
function isUnescapedDoubleQuote(text: string, quoteIndex: number): boolean {
  let backslashes = 0;
  let j = quoteIndex - 1;
  while (j >= 0 && text.charCodeAt(j) === 92) {
    backslashes += 1;
    j -= 1;
  }
  return backslashes % 2 === 0;
}

/**
 * Find the opening quote of an RFC 5322 quoted-string local part whose closing quote is directly
 * before `@`. Only paired, non-empty, printable content up to a reasonable bound qualifies;
 * backslash-escaped quotes inside the content are skipped and the closing quote itself must be
 * unescaped. Every invocation inspects at most MAX_QUOTED_LOCAL_LENGTH + 2 code units.
 */
function findQuotedEmailLocalStart(text: string, closingQuoteIndex: number, floor: number): number {
  if (!isUnescapedDoubleQuote(text, closingQuoteIndex)) return -1;
  const lowerBound = Math.max(floor, closingQuoteIndex - MAX_QUOTED_LOCAL_LENGTH - 2);
  let i = closingQuoteIndex - 1;
  while (i >= lowerBound) {
    if (text.charCodeAt(i) === 34) {
      let backslashes = 0;
      let j = i - 1;
      while (j >= floor && text.charCodeAt(j) === 92) {
        backslashes += 1;
        j -= 1;
      }
      if (backslashes % 2 === 0) {
        const content = text.slice(i + 1, closingQuoteIndex);
        if (content.length === 0 || content.length > MAX_QUOTED_LOCAL_LENGTH) return -1;
        if (content.trim().length === 0) return -1;
        if (/[\u0000-\u001f\u007f]/.test(content)) return -1;
        return i;
      }
    }
    i -= 1;
  }
  return -1;
}

/**
 * EAI boundary (dispatch 217-M / 216-Z1-01). When a scanned run begins with non-Latin Unicode
 * (CJK prose such as `请联系alice@example.com` or `邮箱alice@example.com提示`) and is directly
 * followed by an ASCII/Latin letter with no separator, the leading Unicode run is surrounding
 * prose, not part of the ASCII local part. When Unicode is adjacent to `@`, or is joined to the
 * ASCII suffix by a separator (`用户.name`, `用户+tag`) or by digits (`订单123`), it is a
 * pure/mixed EAI local part and stays inside the mask.
 */
function adjustEaiEmailLocalStart(text: string, rawStart: number, at: number): number {
  if (rawStart >= at) return rawStart;
  if (isNonLatinUnicodeLetter(readEmailCodePointBefore(text, at))) return rawStart;
  if (!isNonLatinUnicodeLetter(readEmailCodePointAt(text, rawStart))) return rawStart;
  let pos = rawStart;
  while (pos < at) {
    const info = readEmailCodePointAt(text, pos);
    if (!isNonLatinUnicodeLetter(info) && !isUnicodeMarkCodePoint(info)) break;
    pos += info.ch.length;
  }
  if (pos >= at) return rawStart;
  const next = readEmailCodePointAt(text, pos);
  if (isAsciiLetter(next.ch) || (isUnicodeLetterCodePoint(next) && !isNonLatinUnicodeLetter(next))) {
    return pos;
  }
  return rawStart;
}

/**
 * Scan the local part to the left of `@`. Ordinary dot-atom/EAI runs are collected right-to-left
 * and leading atext punctuation (external wrappers) is trimmed. A directly adjacent closing double
 * quote selects a paired quoted-string local part instead.
 */
function scanEmailLocalStart(text: string, at: number, last: number): number {
  if (at <= last) return at;
  const prev = readEmailCodePointBefore(text, at);
  if (prev.cp === 34) {
    const quotedStart = findQuotedEmailLocalStart(text, at - 1, last);
    return quotedStart >= 0 ? quotedStart : at;
  }
  let rawStart = at;
  while (rawStart > last) {
    const info = readEmailCodePointBefore(text, rawStart);
    if (!isOrdinaryEmailLocalCodePoint(info)) break;
    rawStart = info.start;
  }
  while (rawStart < at) {
    const info = readEmailCodePointAt(text, rawStart);
    if (!isEmailAtextExtraCode(info.cp)) break;
    rawStart += info.ch.length;
  }
  if (rawStart >= at) return at;
  return adjustEaiEmailLocalStart(text, rawStart, at);
}

/* ---- domain: unified label/script scanner + TLD resolution ---- */

function isEmailDomainCodePoint(info: EmailCodePointInfo): boolean {
  if (info.cp <= 0x7f) return isAsciiAlphaNumericCode(info.cp) || info.cp === 46 || info.cp === 45;
  return isUnicodeLetterCodePoint(info) || isUnicodeMarkCodePoint(info);
}

/**
 * Maximal raw domain run from `from`: every label may contain ASCII letters/digits/hyphens,
 * dots and Unicode IDN letters/marks (Latin Extended, Han, Cyrillic, Devanagari, …). The run is
 * deliberately collected in one pass regardless of which script its first label uses; label and
 * script boundaries are resolved semantically afterwards.
 */
function scanEmailDomainRawEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length) {
    const info = readEmailCodePointAt(text, end);
    if (!isEmailDomainCodePoint(info)) break;
    end += info.ch.length;
  }
  return end;
}

/** Remove trailing ASCII `.` / `-` from a scanned domain so they stay outside the masked span. */
function trimEmailTrailingPunctuation(text: string, from: number, end: number): number {
  let trimmed = end;
  while (trimmed > from) {
    const c = text.charCodeAt(trimmed - 1);
    if (c === 46 || c === 45) trimmed -= 1;
    else break;
  }
  return trimmed;
}

/**
 * Default-accept predicate (contract E3a): true when the label opens with at least two Unicode
 * letters of any script. Combining marks may be interleaved (decomposed Latin accents, Indic
 * matras), which is what admits ASCII and accented letters in the same label
 * (`vermögensberater`, `vermögensberatung`, `münchen`, `भारत`). Only the opening letter run is
 * inspected: whatever follows (`com1`, `com2024`, `xn--fiqs8s`, `рф` + ASCII digits) does not
 * disqualify the label, so trailing digits can never turn a real address back into raw text.
 */
function labelStartsWithTwoLetters(label: string): boolean {
  let letters = 0;
  for (const ch of label) {
    if (UNICODE_LETTER_RE.test(ch)) {
      letters += 1;
      if (letters >= 2) return true;
      continue;
    }
    if (UNICODE_MARK_RE.test(ch)) continue;
    return false;
  }
  return false;
}

/**
 * The three and only three whole-domain exceptions to default masking (contract E3a/E5):
 *   1. resource extension: the final label is one of the undelegated NON_EMAIL_ASSET_TLDS;
 *   2. numeric-density resource name: the WHOLE domain is `倍率x.资源扩展名` (E5);
 *   3. complete version: the WHOLE domain is `v?数字(.数字){2,}` with optional allowed prerelease.
 * Every predicate receives the entire candidate domain; nothing here inspects a bare tail.
 */
function isNonEmailExceptionDomain(domain: string, tld: string): boolean {
  if (NON_EMAIL_ASSET_TLDS.has(tld.toLowerCase())) return true;
  if (isEmailDensitySuffixDomain(domain)) return true;
  return isEmailVersionDomain(domain);
}

function containsHanScript(label: string): boolean {
  for (const ch of label) {
    if (HAN_SCRIPT_RE.test(ch)) return true;
  }
  return false;
}

/** Longest known Chinese/Han TLD that prefixes `label` (0 when none matches). */
function matchKnownCjkTldPrefix(label: string): number {
  for (const tld of KNOWN_CJK_TLDS_BY_LENGTH) {
    if (label.startsWith(tld)) return tld.length;
  }
  return 0;
}

/* ---- RFC domain literals: [IPv4] and [IPv6:...] (dispatch 220-M, contract E3b) ---- */

/**
 * Dotted-decimal IPv4 literal inside `[...]`: exactly four ASCII-decimal octets, one to three
 * digits each, value 0..255. Leading zeros are accepted on purpose (privacy-first: an IP-like
 * literal must not leak just because a log zero-padded an octet); signs, spaces, ports, full-width
 * digits and non-ASCII characters are rejected. Linear in the (already bounded) content length.
 */
function isValidEmailIpv4Literal(content: string): boolean {
  const parts = content.split(".");
  if (parts.length !== 4) return false;
  for (let p = 0; p < parts.length; p += 1) {
    const part = parts[p];
    if (part.length < 1 || part.length > 3) return false;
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

/**
 * RFC 4291 IPv6 text form (without the enclosing brackets or `IPv6:` tag):
 *   - hex groups of 1..4 ASCII hex digits separated by `:`;
 *   - either exactly 8 groups, or at most one `::` compressing one or more zero groups so the
 *     explicit left + right groups total at most 7 (`::`, `::1`, `fe80::`, `2001:db8::1`);
 *   - optional embedded IPv4 dotted-decimal tail occupying the final 32 bits (two groups), e.g.
 *     `::ffff:192.0.2.128`.
 * Rejects multiple `::`, empty groups other than the single compression, too few/too many
 * groups, zone IDs (`%eth0`), whitespace and non-hex characters. Linear in the bounded content.
 */
function isValidEmailIpv6Address(address: string): boolean {
  if (address.length < 2 || address.length > 45) return false;
  let working = address;
  if (working.indexOf(".") >= 0) {
    const lastColon = working.lastIndexOf(":");
    if (lastColon < 0) return false;
    const ipv4Tail = working.slice(lastColon + 1);
    if (!isValidEmailIpv4Literal(ipv4Tail)) return false;
    // The dotted tail is the last 32 bits == two 16-bit groups.
    working = working.slice(0, lastColon + 1) + "0:0";
  }
  for (let i = 0; i < working.length; i += 1) {
    const c = working.charCodeAt(i);
    const isHex = (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
    if (!isHex && c !== 58) return false;
  }
  const isValidGroup = (group: string): boolean => /^[0-9A-Fa-f]{1,4}$/.test(group);
  const firstDoubleColon = working.indexOf("::");
  if (firstDoubleColon >= 0) {
    // A second `::` (including `:::`) is never valid.
    if (working.indexOf("::", firstDoubleColon + 1) >= 0) return false;
    const left = working.slice(0, firstDoubleColon);
    const right = working.slice(firstDoubleColon + 2);
    const leftGroups = left.length === 0 ? [] : left.split(":");
    const rightGroups = right.length === 0 ? [] : right.split(":");
    // `::` must stand for at least one zero group.
    if (leftGroups.length + rightGroups.length > 7) return false;
    for (let i = 0; i < leftGroups.length; i += 1) {
      if (!isValidGroup(leftGroups[i])) return false;
    }
    for (let i = 0; i < rightGroups.length; i += 1) {
      if (!isValidGroup(rightGroups[i])) return false;
    }
    return true;
  }
  const groups = working.split(":");
  if (groups.length !== 8) return false;
  for (let i = 0; i < groups.length; i += 1) {
    if (!isValidGroup(groups[i])) return false;
  }
  return true;
}

/**
 * Validate a domain literal starting at `bracketIndex` (`text[bracketIndex] === "["`). Returns the
 * index just after the closing `]`, or -1 when the construct is not a valid `[IPv4]` /
 * `[IPv6:...]` literal. The close-bracket search only inspects a fixed-size window
 * (MAX_DOMAIN_LITERAL_CONTENT_LENGTH + one closing bracket), so a flood of unclosed brackets,
 * `@[` pairs or arbitrarily long invalid content is linear and can never scan to end-of-text per
 * `@` (contract E3b).
 */
function resolveEmailDomainLiteralEnd(text: string, bracketIndex: number): number {
  const contentStart = bracketIndex + 1;
  const maxClose = contentStart + MAX_DOMAIN_LITERAL_CONTENT_LENGTH;
  const limit = Math.min(text.length - 1, maxClose);
  let close = -1;
  for (let i = contentStart; i <= limit; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 93) {
      close = i;
      break;
    }
    // Whitespace, C0 controls, DEL and a nested `[` can never belong to either literal form.
    if (c <= 0x20 || c === 0x7f || c === 91) return -1;
  }
  if (close < 0) return -1;
  const content = text.slice(contentStart, close);
  if (content.length === 0 || content.length > MAX_DOMAIN_LITERAL_CONTENT_LENGTH) return -1;
  if (content.length >= 5 && content.slice(0, 5).toLowerCase() === "ipv6:") {
    return isValidEmailIpv6Address(content.slice(5)) ? close + 1 : -1;
  }
  return isValidEmailIpv4Literal(content) ? close + 1 : -1;
}

/**
 * Validate a semantic domain candidate ending at `startEnd` and return the final consumed end
 * (which may be shorter than the candidate). Default direction (224-M, contract E3):
 *   - a final label containing ASCII `-` that is not syntactic punycode (`xn--[a-z0-9-]{2,}`)
 *     rolls the boundary back to just before its FIRST `-` and re-judges the shorter candidate
 *     (`example.com-please` -> mask `example.com`, leave `-please`); `my-domain.com`,
 *     `sub-1.my-host.co.uk` and `xn--bcher-kva.example` remain whole. `pkg@1.2.3-rc` and
 *     `pkg@release-1.3.0-rc` roll back to a purely numeric last label and are naturally not
 *     email-shaped (not an exception, no special branch);
 *   - after rollback a candidate is EMAIL BY DEFAULT when it has >=2 non-empty labels and its
 *     final label opens with 2+ Unicode letters of any script (ASCII + diacritics/combining
 *     marks, punycode, Cyrillic, Indic, kana, Han, …). Trailing digits or letters after that
 *     opening run do not matter (`com1`, `com2024`, `xn--fiqs8s`), so they are masked whole;
 *   - Han labels keep longest known-prefix truncation so following prose is preserved; unknown
 *     Han tails prefer the shorter email-shaped domain before the separating dot
 *     (`example.com.谢谢` -> mask `alice@example.com`, keep `.谢谢`) and otherwise mask the
 *     whole original candidate;
 *   - non-Han labels (mixed Latin, рф, भारत, ストア, …) are accepted whole to the label boundary.
 * Only isNonEmailExceptionDomain may reject an otherwise email-shaped candidate.
 * Returns -1 when no email-shaped domain exists.
 */
function validateEmailDomainEnd(text: string, domainStart: number, startEnd: number): number {
  let end = startEnd;
  let fallbackWholeEnd = -1;
  while (end > domainStart) {
    const domain = text.slice(domainStart, end);
    const labels = domain.split(".");
    if (labels.length < 2) break;
    let hasEmptyLabel = false;
    for (let i = 0; i < labels.length; i += 1) {
      if (labels[i].length === 0) {
        hasEmptyLabel = true;
        break;
      }
    }
    if (hasEmptyLabel) break;
    const tld = labels[labels.length - 1];
    const tldStart = end - tld.length;
    // Hyphen rollback (E3a/E6): a final label carrying `-` that is not syntactic punycode is not
    // inspected as a TLD; the boundary rolls back to just before its first `-` and the shorter
    // candidate is judged from scratch. `alice@example.com-please` -> mask `example.com`;
    // `pkg@1.2.3-rc` / `pkg@release-1.3.0-rc` -> last label becomes purely numeric and the
    // candidate naturally stops being email-shaped (no version exception is involved).
    const hyphenIndex = tld.indexOf("-");
    if (hyphenIndex >= 0 && !IDN_PUNYCODE_TLD_RE.test(tld)) {
      if (hyphenIndex === 0) break;
      end = tldStart + hyphenIndex;
      continue;
    }
    // DEFAULT: mask. The only question is whether the final label opens with 2+ letters.
    if (!labelStartsWithTwoLetters(tld)) break;
    // Han keeps its own longest-prefix resolution and privacy-first unknown-tail fallback (E4).
    if (containsHanScript(tld)) {
      const matchedLength = matchKnownCjkTldPrefix(tld);
      if (matchedLength > 0) return tldStart + matchedLength;
      // Unknown Han tail: prefer the shorter valid domain before the separating dot; if that
      // shorter candidate is not email-shaped either, the whole original candidate is masked.
      if (fallbackWholeEnd < 0) fallbackWholeEnd = end;
      end = tldStart - 1;
      continue;
    }
    // Three whole-domain exceptions; anything else (including every delegated TLD, any
    // trailing-digit label such as com1, and version-prefixed real domains) returns the mask end.
    if (isNonEmailExceptionDomain(domain, tld)) break;
    return end;
  }
  if (fallbackWholeEnd >= 0) return fallbackWholeEnd;
  return -1;
}

/**
 * Resolve the semantic end of a raw scanned domain (dispatch 217-M):
 *   1. trim trailing `.` / `-` punctuation;
 *   2. inspect the final label by script: an ASCII/Latin label stops at the first non-Latin
 *      character (`例子.com了解详情` -> `例子.com`, leaving `了解详情`), while a non-Latin label
 *      stops before trailing ASCII/Latin characters (`example.рфtest` -> `example.рф`, `test`);
 *   3. drop trailing `.`/`-` created by that script cut, then resolve/validate the domain.
 * Returns -1 when no email-shaped domain exists.
 */
function resolveEmailDomainEnd(text: string, domainStart: number, rawEnd: number): number {
  let end = trimEmailTrailingPunctuation(text, domainStart, rawEnd);
  if (end <= domainStart) return -1;
  let labelStart = domainStart;
  for (let i = end - 1; i >= domainStart; i -= 1) {
    if (text.charCodeAt(i) === 46) {
      labelStart = i + 1;
      break;
    }
  }
  let cut = labelStart;
  let scriptMode = 0; // 0 = unset, 1 = ASCII/Latin, 2 = other Unicode script
  while (cut < end) {
    const info = readEmailCodePointAt(text, cut);
    let scriptClass: number;
    if (isUnicodeMarkCodePoint(info)) {
      // Combining marks belong to the preceding base script (Devanagari matras stay with भारत;
      // a decomposed Latin accent stays with its Latin label).
      scriptClass = scriptMode === 0 ? 2 : scriptMode;
    } else if (isLatinScriptCodePoint(info)) {
      scriptClass = 1;
    } else {
      scriptClass = 2;
    }
    if (scriptMode === 0) scriptMode = scriptClass;
    else if (scriptClass !== scriptMode) break;
    cut += info.ch.length;
  }
  let semanticEnd = cut;
  while (semanticEnd > labelStart) {
    const c = text.charCodeAt(semanticEnd - 1);
    if (c === 46 || c === 45) semanticEnd -= 1;
    else break;
  }
  if (semanticEnd <= labelStart) return -1;
  return validateEmailDomainEnd(text, domainStart, semanticEnd);
}

/** Resolve the domain right of `at`: RFC domain literal or ordinary semantic domain, else -1. */
function resolveEmailDomainAfterAt(text: string, at: number): number {
  if (at + 1 >= text.length) return -1;
  if (text.charCodeAt(at + 1) === 91) {
    // `[` after @ selects the domain-literal grammar only; arbitrary bracket text is not email.
    return resolveEmailDomainLiteralEnd(text, at + 1);
  }
  const rawEnd = scanEmailDomainRawEnd(text, at + 1);
  if (rawEnd <= at + 1) return -1;
  return resolveEmailDomainEnd(text, at + 1, rawEnd);
}

interface QuotedEmailLocalRange {
  open: number;
  close: number;
  outerAt: number;
}

/**
 * Contract E2c: before any inner `@` can be treated as an independent address, pair every
 * unescaped closing `"` that is directly followed by `@` with its opening quote using the same
 * bounded backward rule / backslash escaping / 128-code-unit limit as scanEmailLocalStart.
 * Returns a map from each internal `@` position to the paired range that owns it. A malformed
 * overlap is resolved deterministically in favour of the earliest opening quote (and then the
 * earliest closing quote). Each range spans at most 129 code units, so both pairing and filling
 * the map are bounded linear work over the whole input. The map is only consulted for `@`
 * positions; whether the outer domain is valid is decided lazily at that moment, which is what
 * enables the "outer invalid -> fall back to internal addresses" rule without a second pass.
 */
function collectQuotedEmailInternalAts(text: string): Map<number, QuotedEmailLocalRange> {
  const internalAtRanges = new Map<number, QuotedEmailLocalRange>();
  let closing = text.indexOf('"');
  while (closing >= 0) {
    if (text.charCodeAt(closing + 1) === 64) {
      const open = findQuotedEmailLocalStart(text, closing, 0);
      if (open >= 0) {
        const range: QuotedEmailLocalRange = { open, close: closing, outerAt: closing + 1 };
        for (let p = open + 1; p < closing; p += 1) {
          if (text.charCodeAt(p) !== 64) continue;
          const existing = internalAtRanges.get(p);
          if (existing === undefined || open < existing.open || (open === existing.open && closing < existing.close)) {
            internalAtRanges.set(p, range);
          }
        }
      }
    }
    closing = text.indexOf('"', closing + 1);
  }
  return internalAtRanges;
}

/**
 * Linear email masker (no `[chars]+@[chars]+` backtracking on long token runs). Implements the
 * sole contract in the email-section header comment (220-M; default mask 224-M):
 *   1. pre-pair quoted-string ranges whose closing quote is directly followed by `@`; an `@`
 *      inside such a range first checks the outer address as one whole email and only falls
 *      back to ordinary inner-address scanning when the outer domain is invalid;
 *   2. every other `@` is a candidate whose local part is scanned left with the RFC 5322
 *      atext / quoted-string / EAI rules and whose domain right is an RFC domain literal
 *      `[IPv4]` / `[IPv6:...]` or the unified label/script domain scanner above.
 * Only the semantic address span is replaced: trailing sentence punctuation, `-word` suffixes
 * after an accepted final label, CJK prose after the TLD/script boundary, external wrappers and
 * the three whole-domain non-email exceptions (resource extension, numeric density, complete
 * version) all stay outside the placeholder. `placeholder` is either a fixed string or a callback
 * invoked exactly once per recognized address with that address's raw original slice; its return
 * value is appended verbatim and the scan continues in the original text after the replaced span
 * (callback output is never re-scanned as email). Linear on adversarial
 * input: quoted look-back is bounded by MAX_QUOTED_LOCAL_LENGTH, domain-literal look-ahead by
 * MAX_DOMAIN_LITERAL_CONTENT_LENGTH, and every `@`/quote position is visited O(1) times.
 */
function redactEmailsLinear(text: string, placeholder: EmailPlaceholder): string {
  if (text.indexOf("@") < 0) return text;
  const quotedInternalAts = collectQuotedEmailInternalAts(text);
  let out = "";
  let last = 0;
  let at = text.indexOf("@");
  while (at >= 0) {
    // E2c: `at` is inside a paired quoted-string whose closing quote is directly followed by the
    // outer `@`. If the outer domain is valid, the whole quoted local + outer domain is one
    // address and is masked on the first call; otherwise fall through to ordinary inner rules.
    const quotedRange = quotedInternalAts.get(at);
    if (quotedRange !== undefined && quotedRange.open >= last && quotedRange.outerAt > at) {
      const outerEnd = resolveEmailDomainAfterAt(text, quotedRange.outerAt);
      if (outerEnd > quotedRange.outerAt + 1) {
        const addressText = text.slice(quotedRange.open, outerEnd);
        out += text.slice(last, quotedRange.open) + (typeof placeholder === "function" ? placeholder(addressText) : placeholder);
        last = outerEnd;
        at = text.indexOf("@", outerEnd);
        continue;
      }
    }
    const start = scanEmailLocalStart(text, at, last);
    if (start < at) {
      const semanticEnd = resolveEmailDomainAfterAt(text, at);
      if (semanticEnd > at + 1) {
        const addressText = text.slice(start, semanticEnd);
        out += text.slice(last, start) + (typeof placeholder === "function" ? placeholder(addressText) : placeholder);
        // Consume only through the semantic end; punctuation, `-word` suffixes, prose and any
        // following `@…` remain available to the output and to the next iteration.
        last = semanticEnd;
        at = text.indexOf("@", semanticEnd);
        continue;
      }
    }
    at = text.indexOf("@", at + 1);
  }
  return last === 0 ? text : out + text.slice(last);
}

/* ------------------------------------------------------------------ */
/* redactPrivateText                                                   */
/* ------------------------------------------------------------------ */

/**
 * Full private-text funnel: paths -> structural credentials -> optional emails -> long-secret
 * heuristic -> optional length cap. Redaction ALWAYS precedes truncation, so a partial
 * secret/path/email can never survive at the cap. When email masking is enabled, real addresses
 * are replaced whole BEFORE the broad >=32-char long-secret heuristic, while URL userinfo and
 * key/value rules still run first (so `https://user:pass@host/path` stays a credential).
 */
export function redactPrivateText(text: string, options: RedactPrivateTextOptions = {}): string {
  let out = typeof text === "string" ? text : String(text ?? "");
  // Path spans are removed first so the credential long-secret heuristic can never bite a
  // forward-slash absolute path (`F:/Users/.../longname`) before the path scanner sees it.
  out = redactPaths(out, options);
  const credentialPlaceholder = options.credentialPlaceholder ?? CREDENTIAL_PLACEHOLDER;
  out = redactStructuredCredentialText(out, credentialPlaceholder);
  if (options.redactEmails) {
    out = redactEmailsLinear(out, options.emailPlaceholder ?? DEFAULT_EMAIL_PLACEHOLDER);
  }
  out = redactLongSecretRuns(out, credentialPlaceholder);
  const maxLength = options.maxLength;
  if (maxLength !== undefined && Number.isFinite(maxLength)) {
    const limit = Math.max(0, Math.floor(maxLength));
    if (out.length > limit) {
      const marker = options.truncationMarker ?? DEFAULT_TRUNCATION_MARKER;
      if (limit === 0) return "";
      if (marker.length >= limit) return marker.slice(0, limit);
      return out.slice(0, limit - marker.length) + marker;
    }
  }
  return out;
}
