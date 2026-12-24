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
 *                                         well-known token prefixes, key/value assignments,
 *                                         long secret-like runs)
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
 *   emailPlaceholder, maxLength, truncationMarker }. Redaction always happens BEFORE the final
 *   cap; the truncation marker is counted inside maxLength so the result is strictly <= maxLength.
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

export interface RedactPrivateTextOptions extends RedactPathsOptions {
  /** Also mask email addresses (default false: path/credential callers opt in explicitly). */
  redactEmails?: boolean;
  /** Replacement for email addresses when redactEmails is true. Default "[邮箱已隐藏]". */
  emailPlaceholder?: string;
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
  // 4. Well-known token prefixes and JWTs.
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
 * 邮箱脱敏唯一契约（派单 220-M 契约化重设计；后续复审直接引用本块）
 * ═════════════════════════════════════════════════════════════════════
 * 入口与顺序
 *   - 仅 redactPrivateText(text,{redactEmails:true}) 启用；redactCredentialText 不做邮箱。
 *   - 管道：路径 -> 结构化凭据（URL userinfo/query 必须先赢）-> 邮箱（本段）-> 长密钥启发式
 *     -> 可选 maxLength 截断。截断永远在脱敏之后；默认占位符 [邮箱已隐藏]，可由
 *     emailPlaceholder 覆盖。本契约处理纯文本中的 addr-spec 形态，不解析 MIME/HTML。
 *
 * E1 总原则：隐私优先
 *   - 契约内的地址在首次调用即整封替换为一个占位符：本地部（含 quoted-string 的引号与转义
 *     内容）和域名/域字面量整体消失，不残留本地部、域名标签、TLD 或域字面量片段。
 *   - 幂等：对输出再次调用 redactPrivateText(out, 同一 opts) 必须不变。占位符不含 @，再次
 *     扫描不得改写；带外层无效文本的 fallback 输出、保留的非邮箱文本与 cap 截断输出同样幂等。
 *   - 边界无法判定时，宁可多遮相邻正文，不可漏掉地址（E4 表外 Han 回退）。精度例外仅限本契约
 *     明确列出的外部包裹标点、句末标点、版本号/资源密度后缀与 EAI 正文边界。
 *
 * E2 本地部（@ 左侧）
 *   a) 普通 dot-atom / EAI 连续段：ASCII 字母数字、._%+-、Latin 字母；RFC 5322 atext 标点
 *      ! # $ & ' * / = ? ^ _ ` { | } ~ 可出现在内部（含连续出现）。纯前导的 atext 标点视为
 *      外部包裹并留在占位符外（**alice@…、`alice@…、'alice@… 等不吞包裹符）。非 ASCII 的
 *      Unicode 字母/组合符属 EAI；Latin-1/Extended 与 ASCII 同属 Latin。EAI 正文边界：
 *      紧贴 ASCII 本地部的非 Latin 文字（中文正文）不属于本地部；Unicode 直接邻接 @、或以
 *      ./+/数字连接、或本地部与相邻非 Latin 文字连成同一 run 时按 EAI 本地部整体遮蔽。
 *      空格不是本地部字符：alice @example.com、alice@ example.com 不构成邮箱。
 *   b) quoted-string：未转义开口双引号 + 内容 + 未转义闭合双引号，且闭合引号后紧邻 @。
 *      内容长度 1..MAX_QUOTED_LOCAL_LENGTH（128 UTF-16 code units），至少一个非空白字符，
 *      不得含 C0 控制符 U+0000..U+001F 或 DEL U+007F；其余可打印字符（含空格、@、Unicode、
 *      转义引号/反斜杠）均可。转义规则：字符前连续反斜杠为奇数则该字符被转义；闭合引号本身
 *      必须未转义（其前反斜杠为偶数），内部被转义的 " 不结束 quoted-string。
 *   c) 引号区间优先（Z2-217M-01）：扫描 @ 前，先对每个“未转义双引号后紧邻 @”的闭合引号用
 *      与 b) 相同的回看规则（上限 128、反斜杠奇偶）识别成对 quoted-string 区间 [open, close]。
 *      区间内部的 @（含多个 @、转义引号后的 @）先登记为内部 @，不得先被当成独立邮箱。处理
 *      内部 @ 时先验证外层 @（close+1）后的域名（普通域名或域字面量，按 E3/E4）：
 *        - 外层域名有效：把整个 quoted-string 及外层 @域名作为一封地址一次性整封遮蔽，输出
 *          单一占位符；本地部引号、内部 @、外层域名均不保留。例：
 *          "alice@example.com"@example.org 首次调用即 -> [邮箱已隐藏]。
 *          "a@b@alice@example.com"@example.org、含转义引号者同样整封一次遮蔽。
 *        - 外层域名无效（缺失、非 TLD、非邮箱资源后缀如 2x.mov、非法域字面量等）：回退按
 *          普通规则处理区间内部地址；内部合法地址各自整封遮蔽，外层引号与无效外层域名文本
 *          保留。例："alice@example.com"@invalid -> "[邮箱已隐藏]"@invalid；
 *          "alice@example.com"@2x.mov -> "[邮箱已隐藏]"@2x.mov；
 *          "alice@example.com bob@example.org"@invalid -> "[邮箱已隐藏] [邮箱已隐藏]"@invalid。
 *      无外层 @ 的普通包裹引号（如 "alice@example.com"）不构成该区间，内部地址正常遮蔽，
 *      包裹引号保留。病态重叠区间（同一 @ 同时落入多个候选）取 open 最小者，再取 close 最小
 *      者；正常语法不产生重叠。预识别与回看均为每候选有界 128 的线性扫描。
 *
 * E3 域名（@ 右侧）
 *   a) 普通域名：最大原始 run 由 ASCII 字母数字、点、连字符及 Unicode 字母/组合符组成；尾部
 *      ASCII . 与 - 先剥离并留在正文。至少两个非空点分标签；末标签按文字系统切分：ASCII/
 *      Latin 标签遇非 Latin 字符即止（例子.com了解详情 -> 遮 例子.com，保留 了解详情），
 *      非 Latin 标签遇 Latin 字符即止（example.рфtest -> 遮 example.рф，保留 test）。
 *      ASCII TLD 为 2+ ASCII 字母（大小写不敏感）；不要求它在 IANA 根区已委派（隐私优先，
 *      example.invalid 也遮），下列非邮箱结构例外原样保留：
 *        - SemVer/包版本：域名或尾段形如 v?数字(.数字){2,}(-预发布)?，如 1.3.0-rc、v2.0.0-rc；
 *        - NON_EMAIL_ASSET_TLDS：仅收固定 IANA 快照中未委派的常见资源扩展名（E5）；
 *        - 数字密度结构规则（E5）。
 *      TLD 候选含 ASCII - 且非 xn-- 时，回滚到该标签第一个 - 之前再验证：因此
 *      alice@example.com-please -> [邮箱已隐藏]-please，而 my-domain.com、sub-1.my-host.co.uk、
 *      xn--bcher-kva.example 保持整封遮蔽。xn--… TLD 在语法上直接接受（不逐个查根区）。
 *   b) 域字面量（219-Z1-02）：@ 后紧邻 [ 时只按 RFC 域字面量语法校验，合法则含 [ ] 整体属于
 *      地址并整封遮蔽；不做普通域名回退。合法形式仅：
 *        IPv4：[d.d.d.d]，恰 4 段 ASCII 十进制数字，每段 1..3 位且数值 0..255。为隐私优先
 *              允许前导零（192.168.001.001 仍视为 IPv4）；全角数字、正负号、空格、端口、
 *              少段/多段/非数字均非法。
 *        IPv6：[IPv6:addr]，标签 ASCII 大小写不敏感；addr 为 RFC 4291 IPv6 文本：
 *              十六进制组 1..8 个、每组 1..4 位 hex（大小写不敏感）；至多一个 :: 压缩一个
 *              或多个零组：有 :: 时左右显式组总数须 <=7（至少压缩一组），无 :: 时须恰 8 组；
 *              支持末 32 位内嵌 IPv4 点分写法（占末尾两组，如 ::ffff:192.0.2.128）；
 *              允许 ::、::1、fe80:: 等；拒绝多个 ::、空地址、恰好 8 组又带 ::、纯 IPv4 冒充
 *              IPv6、未带 IPv6: 标签的 [2001:db8::1]、IPv4: 等其他标签、区域 ID %eth0、
 *              空格/控制符/非 ASCII/嵌套 [。
 *        内容长度上界 50（"IPv6:" 5 + IPv6 最长 45）；关闭 ] 的查找只看 [ 后固定大小窗口，
 *        未闭合、超长、非法字符立即判非域字面量，线性有界，绝不从每个 @ 扫到文本末尾。
 *        例：user@[192.168.1.1]、"alice smith"@[127.0.0.1]、user@[IPv6:2001:db8::1]、
 *        "alice@example.com"@[127.0.0.1] 均整封遮蔽；user@[任意文字]、user@[not-an-ip]、
 *        user@[999.1.1.1]、user@[1.2.3]、user@[IPv6:not-ip] 等一概不遮。
 *
 * E4 TLD 与 Han 文种
 *   - ASCII TLD：见 E3a。真实委派 TLD .mov/.map 绝不放入 NON_EMAIL_ASSET_TLDS；
 *     alice@example.mov、alice@example.MOV、alice@sub.example.mov、alice@example.map 必须
 *     继续整封遮蔽。真实 ccTLD/gTLD（.ai、.zip、.md、.py、…）同样保持邮箱语义。
 *   - punycode：xn--[a-z0-9-]{2,} 语法接受。
 *   - 纯 Unicode 非 Han 标签（рф、भारत、ストア 等）：整标签接受到文字边界；当前 IANA 快照的
 *     假名 TLD 均为纯假名，不含 Han，走此通用分支，不需要也不应写入 KNOWN_CJK_TLDS。
 *   - Han TLD：KNOWN_CJK_TLDS 固定为 IANA 根区清单
 *       https://data.iana.org/TLD/tlds-alpha-by-domain.txt
 *       Version 2026122400, Last Updated Thu Dec 24 07:07:01 2026 UTC
 *     的 151 个 XN-- 条目经 IDNA 解码后，取其中 59 个含 Script=Han 字符的已委派标签；另保留
 *     旧契约的 "测试" 作为仅测试用的非委派条目（不在 IANA 清单中，不声称已委派）。
 *     匹配按长度降序的最长前缀 label.startsWith(tld)：alice@例子.公司失败 -> [邮箱已隐藏]失败；
 *     alice@example.网站优化 -> [邮箱已隐藏]优化；嘉里大酒店（5 字）优先于 嘉里（2 字）；
 *     组织机构、電訊盈科、香格里拉、家電、書籍、中國、台灣、澳門 等繁体/长标签均按原码点。
 *     假名与汉字混合：当前快照 59 个 Han 条目全为 Han（混假名 0 个），9 个假名条目全是纯假名
 *     （无 Han，混合 0 个，151 个解码条目混合总数 0）。现有切分把假名与汉字都归入非 Latin
 *     同一类而不切断，isPureUnicodeIdnLabel 也接受二者；若未来快照出现此类条目并整体进入
 *     本表，同一 startsWith 最长前缀逻辑可直接命中。未入表的混合标签按下方未知 Han 回退。
 *   - 表外（未知）Han 标签回退，有意取舍：末标签为纯 Unicode 且含 Han 但无表内前缀时，先
 *     记住整体；若末标签前有点，尝试去掉该末标签后的较短域名。较短域名有效时只遮该较短地址
 *     并保留点及未知 Han 尾（alice@example.com.谢谢 -> [邮箱已隐藏].谢谢）；较短域名无效或
 *     不存在时回退为整段遮蔽原始候选，把未知 Han 尾一并吞掉（alice@example.未知汉 ->
 *     [邮箱已隐藏]；alice@例子.未知汉后续 -> [邮箱已隐藏]）。这是隐私优先的有意取舍：无法
 *     判定 Han 尾是 TLD、品牌名还是紧贴正文时，宁可多遮正文也不漏可能的地址。更新到新清单
 *     才委派的 Han TLD 在表更新前按此保守回退；维护时整体替换表与测试常量，不逐例补丁。
 *
 * E5 资源扩展名与数字密度结构规则（219-Z1-04 修正）
 *   - 事实校正：.mov 是 IANA 已委派真实 TLD（Version 2026122400），不是可整体排除的资源
 *     后缀；.map 同为已委派真实 TLD。二者不进 NON_EMAIL_ASSET_TLDS。
 *   - NON_EMAIL_ASSET_TLDS 仅收 IANA 快照确认未委派的常见资源扩展名。本版在原有集合上加入
 *     经快照核对为非 TLD 的 avi、mkv、svgz、psd、aiff、opus、docx、tar；并将 map 移出——
 *     它是旧集合中唯一实际已委派的真实 TLD。旧集合其余扩展名在快照中均仍未委派，保留其既有
 *     行为不变。故 clip@example.svgz、report@example.docx 等保留不遮。
 *   - 数字密度结构规则：域名整体恰为“数字倍率 x.资源扩展名”时视为图片/密度资源后缀，不当
 *     邮箱并原样保留。形式化：
 *        domain 匹配 ^\d+(?:\.\d+)?x\.([A-Za-z][A-Za-z0-9]*)$（x 与扩展名 ASCII 大小写不敏感）
 *        且扩展名小写 ∈ DENSITY_RESOURCE_EXTENSIONS = NON_EMAIL_ASSET_TLDS ∪ {mov, map}。
 *      倍率为一个或多个 ASCII 数字，可选 . 后跟一个或多个数字（2x、3x、1x、2.5x、1.5x）；
 *      整个域名只有这两个标签，前标签必须以数字倍率 x 结尾，后标签必须是已确认资源扩展名。
 *      保留例：clip@2x.mov、design@3x.psd、photo@1.5x.png、data@2x.map、CLIP@2X.MOV。
 *      规则只看域名结构、与本地部无关（icon@2x.mov 或 alice@2x.mov 同为非邮箱形态）；这是
 *      为了不把真实 TLD .mov/.map 整体加入白名单而牺牲真实邮箱，只让渡数字密度这一结构。
 *      其他形态仍严格遮蔽：alice@example.mov、alice@example.MOV、alice@sub.example.mov、
 *      alice@example.map 遮蔽；alice@2x.company、alice@2x.com、alice@2x.ai、alice@2x.zip 因
 *      扩展名不属资源集合而遮蔽；icon@x.mov（无数字倍率）、alice@2x.mov.example（非整体
 *      两标签）同样遮蔽。真实 TLD 白名单外的语义永不因资源名放宽。
 *   - SemVer/版本号规则与既有资源白名单保持不变，先于 ASCII TLD 接受判定。
 *
 * E6 边界与管道不变量
 *   - 句末 ASCII . / -、省略点、破折号、全角标点、空白、括号/尖括号/Markdown/反引号/引号
 *     包裹符不进入地址；有效 TLD 后的 -word 后缀经回滚留在占位符外。以非地址字符分隔的多封
 *     地址各自遮蔽。
 *   - 本地部/域名超长不截半：邮箱规则先于长密钥 >=32 字符启发式与 maxLength 截断；跨 cap
 *     边界不得残留任何本地部/域名/字面量片段。redactEmails=false 时不走本段（既有语义）。
 *
 * E7 明确不支持项（复审直接引用；不在本契约保证内，不按个例扩展）
 *   1) 纯标点本地部（!@example.com、...@example.com、+@example.com 等）：RFC 5322 atext 形式
 *      上允许，但与正文/代码的运算符、包裹标点、省略号无法可靠区分；本契约要求本地部在前导
 *      包裹修剪后仍有字母数字或 EAI 字符核心，否则不视为地址。宁可漏这种不可实践形态，也不
 *      把普通正文运算/标记误遮。
 *   2) 裸 emoji/符号本地部（😀@example.com、♞@example.com 等）：Unicode 符号/象形不属于
 *      Unicode 字母 L、组合符 M 或 atext 语法，且与正文 emoji 边界不可判，不支持。写在
 *      quoted-string 内的 emoji 只是可打印内容，按 E2b 引号规则整体处理，不属此排除项。
 *   3) 无分隔的多地址拼接（alice@example.comBob@example.org、
 *      alice@example.com.bob@example.org、a@b@c@example.com 等裸串）：RFC 地址语法不包含
 *      相邻地址分隔符；扫描时前一地址的本地部/域名字符会与后一地址连成单一 run，无法唯一
 *      确定切分点，不承诺逐个拆分。以空白、逗号、分号、括号、尖括号、引号或全角标点分隔的
 *      多地址完全支持；quoted-string 外层 + 内部地址是 E2c 明确支持的例外。
 *   4) 带空白/注释的 addr-spec（alice @example.com、alice@ example.com、(comment)alice@…）：
 *      纯文本中空白是词边界，注释/折叠空白属 MIME 传输层；不跨空白或注释拼成一封地址，以免
 *      吞并普通正文。角括号显示名 <alice@example.com> 支持：遮内部地址并保留 < >。
 *   5) 原始/非标准域字面量：不带方括号的 user@2001:db8::1、无 IPv6: 标签的 [2001:db8::1]、
 *      IPv4:…、IPvFuture、其他通用地址标签、区域 ID %eth0、畸形/未闭合 [、超过 E3b 长度
 *      上界的字面量：不是本契约内合法域字面量，不遮（同时防止 @[任意文字] 误遮）。
 *   6) 非点分/单标签域名（user@localhost、user@intranet）、含下划线或非法标点的域名、以
 *      连字符开头/结尾的 TLD 候选：不当作可投递互联网邮箱。ASCII 语法 TLD 不逐一核对 IANA
 *      委派，未委派纯字母后缀（example.invalid）照样按隐私优先遮蔽；仅 NON_EMAIL 快照资源
 *      扩展名与 E5 密度结构例外。
 *   7) 非 Han 的未知 Unicode TLD 不做已知表/长前缀语义切分：整标签接受到文字边界（可能吞并
 *      紧随的同文字正文）；需要中文式“TLD 后接正文”切分的仅 Han 表及上述规则覆盖的形态。
 *   8) 超过 MAX_QUOTED_LOCAL_LENGTH（128）或含控制符的 quoted-string、转义破坏致闭合引号被
 *      转义的病态引号串：不按 quoted local 识别；内部若出现独立合法地址仍按普通规则处理，
 *      但不保证把整段当一封地址。上限用于有界线性扫描与防滥用。
 *   9) 晚于 Version 2026122400 才委派的 Han TLD，以及对域名做 IDNA 归一化/等价映射（全半角、
 *      大小写折叠、NFC/NFD 归一）：不做在线查询或隐式归一；按表与原始码点匹配，未知 Han 尾
 *      走 E4 保守回退。维护时整体更新表与测试常量，不逐例加分支。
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
 * File/asset extensions that look like an alphabetic TLD but are NOT delegated in the pinned IANA
 * root zone snapshot (Version 2026122400, Last Updated Thu Dec 24 07:07:01 2026 UTC).
 * Keeps ordinary filenames such as `icon@2x.webp`, `banner@3x.png`, `app@2x.js`,
 * `icon@2x.svgz`, `design@3x.psd` or `report@example.docx` readable without rejecting real
 * numeric-label domains (`user@163.com`, `user@360.cn`, `user@139.com`, …).
 * ONLY extensions absent from that IANA snapshot belong here. Real delegated TLDs that double as
 * resource extensions (`.mov`, `.map`, `.zip`, `.ai`, `.md`, `.py`, `.pl`, `.rs`, `.sh`, `.so`,
 * `.ps`, …) must NOT be listed: they remain valid email TLDs. Numeric density names such as
 * `icon@2x.mov` or `data@2x.map` are kept by the structural rule below instead of by a TLD
 * whitelist, so `alice@example.mov` / `alice@example.map` stay whole-address masked.
 * 220-M additions verified against the snapshot: avi, mkv, svgz, psd, aiff, opus, docx, tar;
 * `map` was the only existing entry that the snapshot showed to be a real delegated TLD and was
 * moved out (its density forms are preserved structurally).
 */
const NON_EMAIL_ASSET_TLDS = new Set([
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
 * SemVer / package-version shaped domains: `1.3.0-rc`, `2.0.0-beta.1`, `v2.0.0-rc`,
 * `release-1.3.0-rc`. Only domains whose tail is a dotted numeric version (optionally with a
 * prerelease suffix) are excluded; `163.com`, `126.com`, `qq.com`, `360.cn`, `139.com` and
 * ordinary domains such as `mail.example.co.uk` never match.
 */
const EMAIL_VERSION_LIKE_DOMAIN_RE = /(?:^|[.-])v?\d+(?:\.\d+){2,}(?:-[0-9A-Za-z.-]+)?$/i;

const UNICODE_LETTER_RE = /^\p{L}$/u;
const UNICODE_MARK_RE = /^\p{M}$/u;
const LATIN_SCRIPT_RE = /^\p{Script=Latin}$/u;
const HAN_SCRIPT_RE = /^\p{Script=Han}$/u;
const IDN_PUNYCODE_TLD_RE = /^xn--[a-z0-9-]{2,}$/i;
const ASCII_TLD_RE = /^[a-z]{2,}$/i;

/**
 * IANA-delegated Han TLDs — FULL root-zone snapshot, pinned (dispatch 220-M, contract E4).
 *
 * Source : https://data.iana.org/TLD/tlds-alpha-by-domain.txt
 * Version: 2026122400, Last Updated Thu Dec 24 07:07:01 2026 UTC
 * Method : decoded every XN-- entry to Unicode (IDNA/UTS#46 via WHATWG domainToUnicode) and kept
 *          the 59 labels containing at least one Script=Han character. The snapshot has 151
 *          XN-- entries in total: 59 Han, 9 pure-kana (no Han; they run through the generic
 *          non-Han pure-Unicode branch) and 0 entries mixing kana with Han.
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
 * True when every code point is a non-ASCII Unicode letter or combining mark with at least two
 * letters (`рф`, `भारत`, `公司`, …). Marks are allowed so Indic/Arabic IDN labels validate.
 */
function isPureUnicodeIdnLabel(label: string): boolean {
  let letters = 0;
  for (const ch of label) {
    const cp = ch.codePointAt(0) as number;
    if (cp <= 0x7f) return false;
    if (UNICODE_LETTER_RE.test(ch)) {
      letters += 1;
      continue;
    }
    if (UNICODE_MARK_RE.test(ch)) continue;
    return false;
  }
  return letters >= 2;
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
 * (which may be shorter than the candidate):
 *   - ASCII TLD: 2+ letters, not an asset extension and not a SemVer/package-version domain;
 *   - punycode `xn--…` TLD: valid as-is;
 *   - any other TLD label containing `-` is not punycode: roll the domain boundary back to just
 *     before the FIRST `-` of that TLD candidate (`example.com-please` -> `example.com`, leaving
 *     `-please` outside) and re-validate; this keeps `my-domain.com`, `sub-1.my-host.co.uk` and
 *     `xn--bcher-kva.example` whole while never letting a valid TLD leak behind `-word`;
 *   - pure Unicode TLD: Han labels use longest known-prefix truncation so following prose is
 *     preserved; unknown Han tails prefer the shorter valid domain before the separating dot
 *     (`example.com.谢谢` -> mask `alice@example.com`, keep `.谢谢`) and otherwise stay whole;
 *     non-Han Unicode TLDs (рф, भारत) are accepted whole to the label boundary.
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
    if (ASCII_TLD_RE.test(tld)) {
      // Numeric-density resource domains are structural image/assets suffixes, not mailboxes
      // (contract E5). The rule is checked on the whole candidate domain before the TLD
      // whitelist so real delegated TLDs (.mov, .map) never need to be excluded from email.
      if (isEmailDensitySuffixDomain(domain)) break;
      if (NON_EMAIL_ASSET_TLDS.has(tld.toLowerCase())) break;
      if (EMAIL_VERSION_LIKE_DOMAIN_RE.test(domain)) break;
      return end;
    }
    if (IDN_PUNYCODE_TLD_RE.test(tld)) {
      if (EMAIL_VERSION_LIKE_DOMAIN_RE.test(domain)) break;
      return end;
    }
    const hyphenIndex = tld.indexOf("-");
    if (hyphenIndex >= 0) {
      if (hyphenIndex === 0) break;
      end = tldStart + hyphenIndex;
      continue;
    }
    if (isPureUnicodeIdnLabel(tld)) {
      if (containsHanScript(tld)) {
        const matchedLength = matchKnownCjkTldPrefix(tld);
        if (matchedLength > 0) {
          const matchedEnd = tldStart + matchedLength;
          if (EMAIL_VERSION_LIKE_DOMAIN_RE.test(text.slice(domainStart, matchedEnd))) break;
          return matchedEnd;
        }
        if (tldStart > domainStart && text.charCodeAt(tldStart - 1) === 46) {
          if (fallbackWholeEnd < 0) fallbackWholeEnd = end;
          end = tldStart - 1;
          continue;
        }
        if (EMAIL_VERSION_LIKE_DOMAIN_RE.test(domain)) break;
        return end;
      }
      if (EMAIL_VERSION_LIKE_DOMAIN_RE.test(domain)) break;
      return end;
    }
    break;
  }
  if (fallbackWholeEnd >= 0 && !EMAIL_VERSION_LIKE_DOMAIN_RE.test(text.slice(domainStart, fallbackWholeEnd))) {
    return fallbackWholeEnd;
  }
  return -1;
}

/**
 * Resolve the semantic end of a raw scanned domain (dispatch 217-M):
 *   1. trim trailing `.` / `-` punctuation;
 *   2. inspect the final label by script: an ASCII/Latin label stops at the first non-Latin
 *      character (`例子.com了解详情` -> `例子.com`, leaving `了解详情`), while a non-Latin label
 *      stops before trailing ASCII/Latin characters (`example.рфtest` -> `example.рф`, `test`);
 *   3. drop trailing `.`/`-` created by that script cut, then validate/resolve the TLD.
 * Returns -1 when no valid email domain exists.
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
 * sole contract in the email-section header comment (dispatch 220-M):
 *   1. pre-pair quoted-string ranges whose closing quote is directly followed by `@`; an `@`
 *      inside such a range first checks the outer address as one whole email and only falls
 *      back to ordinary inner-address scanning when the outer domain is invalid;
 *   2. every other `@` is a candidate whose local part is scanned left with the RFC 5322
 *      atext / quoted-string / EAI rules and whose domain right is an RFC domain literal
 *      `[IPv4]` / `[IPv6:...]` or the unified label/script domain scanner above.
 * Only the semantic address span is replaced: trailing sentence punctuation, `-word` suffixes
 * after a valid TLD, CJK prose after the TLD/script boundary, external wrappers and non-email
 * asset/SemVer/numeric-density tokens all stay outside the placeholder. Linear on adversarial
 * input: quoted look-back is bounded by MAX_QUOTED_LOCAL_LENGTH, domain-literal look-ahead by
 * MAX_DOMAIN_LITERAL_CONTENT_LENGTH, and every `@`/quote position is visited O(1) times.
 */
function redactEmailsLinear(text: string, replacement: string): string {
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
        out += text.slice(last, quotedRange.open) + replacement;
        last = outerEnd;
        at = text.indexOf("@", outerEnd);
        continue;
      }
    }
    const start = scanEmailLocalStart(text, at, last);
    if (start < at) {
      const semanticEnd = resolveEmailDomainAfterAt(text, at);
      if (semanticEnd > at + 1) {
        out += text.slice(last, start) + replacement;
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
