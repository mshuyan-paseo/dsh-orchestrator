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
 * File/asset extensions that look like an alphabetic TLD but are never an email TLD in practice.
 * Keeps ordinary filenames such as `icon@2x.webp`, `banner@3x.png` or `app@2x.js` readable without
 * rejecting real numeric-label domains (`user@163.com`, `user@360.cn`, `user@139.com`, …).
 * Deliberately excludes ccTLDs that double as source/data extensions (`.md`, `.py`, `.pl`, `.rs`,
 * `.sh`, `.so`, `.zip`, `.mov`, `.ai`, `.ps`, …): those remain valid email TLDs.
 */
const NON_EMAIL_ASSET_TLDS = new Set([
  "webp", "png", "jpg", "jpeg", "jpe", "jfif", "gif", "svg", "avif", "ico", "bmp", "tif", "tiff",
  "heic", "heif", "apng", "css", "js", "mjs", "cjs", "jsx", "tsx", "ts", "mts", "cts", "map",
  "json", "jsonc", "json5", "html", "htm", "xhtml", "xml", "xsl", "xslt", "wasm", "woff", "woff2",
  "ttf", "otf", "eot", "scss", "sass", "less", "styl", "webm", "mp4", "mp3", "wav", "ogg", "flac",
  "aac", "m4a", "pdf", "csv", "txt", "log", "yml", "yaml", "toml", "ini", "bak", "tmp", "lock",
  "vue", "svelte", "pcss", "postcss", "webmanifest", "jsonl", "ndjson", "avifs", "jxl",
]);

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
 * Common delegated Chinese/Han IDN TLDs (dispatch 217-M). Han prose has no word delimiters, so a
 * Han TLD label is resolved by LONGEST known prefix: `例子.公司失败` masks `alice@例子.公司` and
 * leaves the diagnostic word `失败` outside the placeholder. Non-Han pure-Unicode TLDs (рф, भारत,
 * …) do not use this table; they run to the normal non-letter boundary of their label.
 */
const KNOWN_CJK_TLDS: readonly string[] = [
  "中国", "公司", "网络", "集团", "商城", "政务", "公益", "网址", "机构", "信息", "在线", "中文网",
  "移动", "娱乐", "游戏", "商店", "购物", "商标", "我爱你", "手机", "世界", "餐厅", "招聘", "香港",
  "台湾", "台灣", "澳門", "新加坡", "佛山", "广东", "慈善", "八卦", "新闻", "微博", "时尚", "健康", "测试",
];
const KNOWN_CJK_TLDS_BY_LENGTH = KNOWN_CJK_TLDS.slice().sort((a, b) => b.length - a.length);
const MAX_QUOTED_LOCAL_LENGTH = 128;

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
 * Find the opening quote of an RFC 5322 quoted-string local part whose closing quote is directly
 * before `@`. Only paired, non-empty, printable content up to a reasonable bound qualifies;
 * backslash-escaped quotes inside the content are skipped.
 */
function findQuotedEmailLocalStart(text: string, closingQuoteIndex: number, floor: number): number {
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

/**
 * Linear email masker (no `[chars]+@[chars]+` backtracking on long token runs). Every `@` is a
 * candidate; the local part is scanned left with the full RFC 5322 atext / quoted-string / EAI
 * rules and the domain right with the unified label/script scanner above. Only the semantic
 * address span is replaced: trailing sentence punctuation, `-word` suffixes after a valid TLD,
 * CJK prose after the TLD/script boundary, external wrappers and non-email asset/SemVer tokens
 * all stay outside the placeholder. Linear on adversarial input.
 */
function redactEmailsLinear(text: string, replacement: string): string {
  if (text.indexOf("@") < 0) return text;
  let out = "";
  let last = 0;
  let at = text.indexOf("@");
  while (at >= 0) {
    const start = scanEmailLocalStart(text, at, last);
    if (start < at) {
      const rawEnd = scanEmailDomainRawEnd(text, at + 1);
      if (rawEnd > at + 1) {
        const semanticEnd = resolveEmailDomainEnd(text, at + 1, rawEnd);
        if (semanticEnd > at + 1) {
          out += text.slice(last, start) + replacement;
          // Consume only through the semantic end; punctuation, `-word` suffixes, prose and any
          // following `@…` remain available to the output and to the next iteration.
          last = semanticEnd;
          at = text.indexOf("@", semanticEnd);
          continue;
        }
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
