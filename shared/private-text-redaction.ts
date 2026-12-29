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
 *      Only custom placeholders that pass `isInertPlaceholderValue` are accepted (otherwise the
 *      safe default is used). Placeholders whose BOTH edges are outside the long-run class
 *      (`<IP>`, `<INTERNAL_HOST>`, `[ip-redacted]`, `<ip>`) are parked behind opaque markers:
 *      already-rendered occurrences ONLY here (never before stages 1-4, so raw credentials/
 *      paths/emails keep their original lexemes) and fresh ones as they are emitted, so stage 6
 *      cannot rewrite them. All-run / mixed-edge validated placeholders such as `ip` are emitted
 *      literally, never substituted inside raw passwords/tokens, and are never shielded.
 *   6. remaining credential heuristics: known token prefixes, JWT, >=32-char long runs
 *   7. restore P2 tokens / URL "@" / network placeholders, re-run the idempotent path pass when
 *      a network placeholder was restored (new boundary predecessor).
 *
 * Full funnel = `redactCore` convergence + optional maxLength. `redactCore` runs once; only if
 * it changed the text does ONE more `redactCore` pass run (at most 2 linear passes), so the
 * untruncated output is already a fixed point before any budget is considered. When truncating,
 * one single linear interval scan backs a cut out of atomic spans (rendered placeholders, P2
 * coordinates, preserved UUID/error-code long tokens); one verification against `redactCore` is
 * performed, with at most ONE retry that drops only the single token at the cut. No retry loop
 * and no repeated whole-text redaction sequence exists.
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
 *   - "@" immediately followed by a bare IPv6 literal (`fd12:3456:789a::1`, `fe80::1`,
 *     `2001:db8::1`, `::1`, full 8-group or `::`-compressed with optional IPv4 tail) claims the
 *     WHOLE literal in the right span; an ordinary single-colon `host:port` is not IPv6 and
 *     keeps its `:8080` visible. There is NO startsWith(placeholder) skip: a raw source
 *     `local@[emailPlaceholder]` is byte-identical to rendered output, so every "@[...]" is masked
 *     fail-closed as a domain literal. Only a real literal that merely STARTS with the configured
 *     placeholder and carries a glued NON-delimiter tail closes at the next unescaped "]" after
 *     that prefix. A residual "@" immediately left of a masked span is absorbed with its whole left
 *     non-delimiter run (chained "@" included), so `x@"a"@example.com` emits the bare placeholder on
 *     the FIRST pass (a fixed point), never a half `x@`.
 *   - "@" immediately followed by "[" extends right through the next UNESCAPED "]" (including
 *     it); a "]" preceded by an odd-length backslash run is quoted-pair content (RFC 5322
 *     obs-dtext) and does not close the literal. Without an unescaped closing "]" it extends to
 *     the end of the physical line. Path UNC detection runs before this stage and accepts
 *     `\\<host>\<share>` with a non-empty host whose first character is any visible UNC-host char
 *     (ASCII alnum, `_`, `-`, `$`, CJK/non-ASCII) or a `[`-bracket IPv6 host; device `\\?\`/`\\.\`
 *     strictly require a fourth-char backslash. In the full funnel the path stage refuses to start
 *     ANY path kind (unc / drive / forward-unc / posix / tilde / file) strictly inside a legal
 *     "<local>@[...]" literal that this e-mail stage will consume whole — the guard is iff with
 *     e-mail consumption (a valid non-empty left local part), so a non-e-mail "@[...]" shell (line
 *     start / after a left delimiter) never freezes a real path, and standalone redactPaths never
 *     protects. A bracketed IPv6 UNC host is consumed WHOLE, so `\\[fe80::1]\share` is fully masked.
 *     Conversely, when a path-like local part (`~/…`, `C:\…`, `/…`, `file:///…`, `//host/share…`)
 *     runs into a legal "@[...]" literal, the unquoted path scan ABSORBS the whole literal through
 *     its parity-aware unescaped close (shared O(n) lazy lookup) into the path span — exactly as an
 *     ordinary "@domain" tail is swallowed — so no literal content leaks past the path placeholder
 *     (R5-必修-1). With no legal close on the line the scan still stops at "[".
 *   - Both sides must have content; "(@Override)" and "@scope/pkg" are untouched.
 *   - Chinese prose directly glued to the address with no delimiter is part of the same span
 *     and is masked with it (accepted); a listed punctuation delimiter always survives.
 *   - Sole exception: a package coordinate (P2) is left verbatim when the ENTIRE span matches
 *       [@scope/]name@v?MAJOR.MINOR.PATCH[-prerelease][+build]
 *     (lower-case ASCII npm-style name) AND either it carries "+build" (not a DNS character)
 *     or its final dot-label cannot be a delegated TLD by syntax: all digits, or contains an
 *     ASCII digit and does not start with "xn--". Alphabetic final labels (com, next, canary,
 *     beta...) always mask. No table lookup.
 *   - Linear: left/right run boundaries, line bounds, next UNESCAPED "]" (backslash-run parity)
 *     /unescaped-quote pairing are precomputed once (Int32Array/typed arrays), every "@" is
 *     checked O(1), covered spans are united with a difference array; output is replaced once.
 *     No backtracking regex on user text.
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
 *
 * Disruptive URL credential recovery lexical contract (R141 r8 authoritative convergence):
 *   - Contract A (strict valid outer JSON shell, Rule 1): a JSON string shell is armed ONLY when
 *     the URL lies inside a JSON string belonging to a complete, balanced, syntactically valid
 *     RFC 8259 JSON object/array (validated by memoized iterative `parseBlock`) or a standalone
 *     root JSON string reaching EOF. Inside a valid outer JSON shell, the URL scan ALWAYS ends at
 *     that string's closing `"` (even when `candidates.length === 0`), so adjacent JSON fields
 *     are never swallowed. Unclosed or malformed pseudo-JSON fragments never arm Rule 1 and fail
 *     closed across the full credential span.
 *   - Contract B (strict valid single-line logfmt shell, Rule 2): armed ONLY when `scheme://` sits
 *     directly adjacent to `<ident>="` and the remainder of that physical line parses strictly as
 *     a valid single-line logfmt sequence (`[ \t]+` separated `<ident>="<escaped>"` or
 *     `<ident>=<non-empty-no-raw-dquote>` tokens, zero stray quotes and zero keyless bare tokens;
 *     memoized O(n)), optionally terminated by a statement-ending `;` (followed by whitespace/EOF
 *     with no same-line bare `@host` password continuation). When armed, non-credential URLs
 *     carrying a `/` path or dotted host never cross into neighbor fields even at
 *     `candidates.length === 0`; only a bare single-label incomplete credential prefix
 *     (`user:CANARY` with no `/` and no dotted host) continues fail-closed. Any line with stray
 *     quotes or keyless bare tokens never arms Rule 2 and fails closed.
 *   - Contract C (explicit physical-newline boundary after complete JSON blocks / bare container
 *     closes, Rules 3 & 4): for a bare URL outside quoted shells, after a complete valid non-empty
 *     RFC 8259 JSON block (`[1,2,3]`, `{"a":1}`, pretty JSON) or a bare non-JSON container close
 *     (`{url: https://... }`, `[https://... ]`, including after ordinary log prefixes or before a
 *     `;` statement terminator), any bare `@host` password continuation on the SAME physical line
 *     (across spaces/TABs) still merges and is redacted whole; a PHYSICAL NEWLINE (LF/CRLF)
 *     immediately ends the post-block / post-container recovery window (the scanner deliberately
 *     does NOT cross a newline after a closed JSON block or container close to guess whether the
 *     next independent log line is a password continuation).
 *   - Multi-`@` weak single-label host rule (R141 r9): a single-label weak previous `@host` splits
 *     from a following independent e-mail ONLY when that label is a canonical lowercase RFC 1123
 *     internal hostname (`/^[a-z](?:[a-z0-9-]{1,61}[a-z0-9])$/`, e.g. `intranet`, `gitlab`, `db-01`)
 *     or already carries URL structure; non-hostname password fragments (`@SS`, `@ss`, `@P4ss`,
 *     `@a_b`, `@123`) keep merging fail-closed even when downstream single-line display funnels
 *     fold TAB/LF into ASCII space, across HTTP/WS/FTP/SSH/Git and DB/MQ schemes (`postgres`,
 *     `postgresql`, `mysql`, `redis`, `rediss`, `mongodb`, `mongodb+srv`, `amqp`, `amqps`).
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
  /**
   * INTERNAL (full funnel only), default false. When true the path stage refuses to start ANY path
   * kind (unc / drive / forward-unc / posix / tilde / file) strictly inside a legal "<local>@[...]"
   * e-mail domain literal that the e-mail stage will consume whole, so no recognizer can preempt the
   * literal and break its escaped-bracket parity. The public `redactPaths` always forces this false
   * (no e-mail stage runs there, so every real path must still be masked). `redactCore` sets it true
   * because e-mail masking is unconditional in the full funnel (legacy `redactEmails:false` is ignored).
   */
  preserveEmailDomainLiterals?: boolean;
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

/* ------------------------------------------------------------------ */
/* R98 boundary primitives (one shared separator / slot vocabulary)    */
/* ------------------------------------------------------------------ */

/**
 * R98 R3: length of the maximal consecutive-backslash run starting at `pos` (0 when none).
 * A run is ONE serialized path separator; its width carries the JSON serialization depth
 * (`1` native, `2` one JSON layer, `4` two layers, `8` three layers, ...).
 */
function backslashRunLength(text: string, pos: number): number {
  let end = pos;
  const n = text.length;
  while (end < n && text.charCodeAt(end) === 92) end += 1;
  return end - pos;
}

/**
 * R98 R3: a run width is a valid serialization separator width only for a power of two.
 * JSON escaping doubles every backslash per layer, so valid widths are 2, 4, 8, 16, ...
 */
function isPowerOfTwoWidth(value: number): boolean {
  return value >= 1 && value <= 0x40000000 && (value & (value - 1)) === 0;
}

/** R98-r2 S-01: UTF-16 surrogate helpers so a drive slot is anchored on a whole Unicode code point. */
function isHighSurrogateCode(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogateCode(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Width in UTF-16 code units of the word-final drive-slot code point at `index` (1 or 2). */
function driveSlotWidthAt(text: string, index: number): number {
  const first = text.charCodeAt(index);
  const second = text.charCodeAt(index + 1);
  return isHighSurrogateCode(first) && isLowSurrogateCode(second) ? 2 : 1;
}

/** Index of the ':' following a drive-slot anchor at `index` (after both units of a valid pair). */
function driveColonIndex(text: string, index: number): number {
  return index + driveSlotWidthAt(text, index);
}

/**
 * R98 R3: serialized drive separator depth. `D:\\` (one JSON layer) has width 2; nested
 * `D:\\\\` (two layers) has width 4. Native single `\` returns 1. Malformed widths (odd runs,
 * non-powers of two) return 0 and are never treated as a path start.
 */
function serializedDriveWidthAt(text: string, driveIndex: number): number {
  const sepStart = driveColonIndex(text, driveIndex) + 1;
  if (text[sepStart] !== "\\") return 1;
  const run = backslashRunLength(text, sepStart);
  if (run === 1) return text[sepStart + 1] === "/" ? 2 : 1; // `\/` escaped slash pair counts as depth-1 serialization
  // A leading separator run merges with the escaped first content quote when a filename starts
  // with `"` (`D:\"Quoted"\secret.txt`): at depth d the run is W separator backslashes followed
  // by W-1 escape backslashes = 2W-1 (3 at W=2, 7 at W=4, 15 at W=8). The effective separator
  // width is W, and content starts at the remaining W-1 escape backslashes before `"`.
  if (run >= 3 && run % 2 === 1 && text[sepStart + run] === '"') {
    const mergedWidth = (run + 1) / 2;
    if (mergedWidth >= 2 && isPowerOfTwoWidth(mergedWidth)) return mergedWidth;
  }
  return isPowerOfTwoWidth(run) ? run : 0;
}

/**
 * R98 R3 validation for depth >= 2 drive prefixes (`C:\\\\...`): a serialized separator
 * width is trusted only when the path is inside a JSON string literal (the character directly
 * before the drive word is the opening `"`) or when a following same-width backslash run
 * confirms the depth. A mixed-width run is malformed. This preserves legacy over-escaped
 * negatives (`D:\\\\a` bare, `C:\\\\private\a.txt`) while covering real two-layer serialization.
 * R98-r2 R-01: return at the FIRST confirming run. Candidates are visited left-to-right by the
 * main scanner and the scanned ranges before their next confirming run are disjoint (the next
 * candidate's own prefix run is a confirming run), so repeated `D:\\\\a|` stays O(n) instead of
 * each candidate rescanning to the line end.
 */
function hasConfirmingSerializedDriveSeparator(text: string, from: number, width: number): boolean {
  const n = text.length;
  for (let pos = from; pos < n; pos += 1) {
    const code = text.charCodeAt(pos);
    if (code === 10 || code === 13) return false;
    if (code === 92) {
      const run = backslashRunLength(text, pos);
      const residue = run % width;
      // A whole multiple of W is one or more serialized separators (a trailing separator may
      // precede an escaped quote); it confirms the depth immediately. A run of W-1 (mod W) is a
      // re-escaped content quote and is not a separator; keep scanning for the confirming run.
      if (residue === 0) return true;
      if (residue !== width - 1) return false;
      pos += run - 1;
    }
  }
  return false;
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

/**
 * R11 (rule 3): full glued prefix word ending at `colonIndex` (covers CJK/non-ASCII word chars
 * as well as RFC 3986 scheme punctuation `+`, `-`, `.`). Because callers only invoke this at a
 * `:` followed by `\\`, successive scans are separated by non-word characters and are disjoint O(n).
 */
function gluedWordBeforeColon(text: string, colonIndex: number): string {
  let k = colonIndex - 1;
  while (k >= 0) {
    const ch = text[k]!;
    if (isWordChar(ch) || ch === "+" || ch === "-" || ch === ".") k -= 1;
    else break;
  }
  return text.slice(k + 1, colonIndex);
}

/**
 * R12 (frozen privacy-first contract): case-insensitive well-known standard URL schemes (23 schemes)
 * so standard protocols (`HtTpS:\\`, `httpS:\\`, `GiT:\\`, `HTTP:\\`, `mms:\\`, ...) stay untouched.
 * Pure-lowercase compound RFC 3986 schemes (`/^[a-z][a-z0-9]*(?:[+.-][a-z0-9]+)+$/`, e.g.
 * `chrome-extension`, `vscode-insiders`, `git+ssh`) are also exempted. Every other glued `<word>:\\`
 * fails closed as a Windows drive (standard URLs for arbitrary unknown schemes use `://`, which is
 * permanently untouched; synthetic non-standard words with malformed `:\\` are syntactically
 * isomorphic to glued lowercase drives such as `logc:\\private\\a.txt`).
 */
const KNOWN_ASCII_URL_SCHEMES: ReadonlySet<string> = new Set([
  "http", "https", "ws", "wss", "ftp", "ftps", "file", "ssh", "git", "rtsp",
  "mms", "irc", "telnet", "ldap", "ldaps", "redis", "gopher", "steam",
  "mailto", "data", "sftp", "smb", "scp",
]);

const LOWERCASE_COMPOUND_RFC3986_SCHEME_RE = /^[a-z][a-z0-9]*(?:[+.-][a-z0-9]+)+$/;

/** `ENOENT:/opt/...`, `detail:/home/...`: a colon directly followed by one path slash. */
function isDiagnosticPrefixWord(word: string): boolean {
  if (word === "detail" || word === "error" || word === "err" || word === "errno" || word === "path") return true;
  return /^E[A-Z]{2,}$/.test(word);
}

/** True when `text` ends at `end` with a valid bounded URL scheme followed by "://". */
function hasUrlSchemeEndingAt(text: string, end: number): boolean {
  if (end < 4) return false;
  if (text.charCodeAt(end - 3) !== 58 || text.charCodeAt(end - 2) !== 47 || text.charCodeAt(end - 1) !== 47) return false;
  const schemeEnd = end - 4;
  let schemeStart = schemeEnd;
  while (schemeStart >= 0 && schemeEnd - schemeStart < 16 && /[A-Za-z0-9+.-]/.test(text[schemeStart]!)) schemeStart -= 1;
  if (schemeStart >= 0 && /[A-Za-z0-9+.-]/.test(text[schemeStart]!)) return false;
  const scheme = text.slice(schemeStart + 1, schemeEnd + 1);
  return /^[A-Za-z][A-Za-z0-9+.-]{0,15}$/.test(scheme);
}

function isCompleteBracketedPlaceholder(value: string): boolean {
  if (value.length < 2) return false;
  const open = value[0];
  const close = value[value.length - 1];
  return (open === "<" && close === ">") || (open === "[" && close === "]");
}

/**
 * Narrow URL-authority exemption: ONLY a configured complete `<...>` / `[...]` placeholder that
 * ends exactly where this slash begins, placed directly in authority position immediately after
 * `scheme://` or after `scheme://userinfo@`. These are the placeholders emitted by the network
 * stage (`<INTERNAL_HOST>`, `<IP>`, `<ip>`, `[ip-redacted]`, ...), whose punctuation tail would
 * otherwise look like a POSIX path predecessor on the next pass. It never exempts an arbitrary
 * `>` (`https://example.com>/etc/passwd`), a placeholder in a URL path
 * (`https://example.com/<IP>/etc/passwd`), or anything when no such placeholders are configured.
 */
function isConfiguredAuthorityPlaceholderSlash(text: string, slashIndex: number, placeholders: readonly string[]): boolean {
  if (placeholders.length === 0 || slashIndex <= 0) return false;
  for (const placeholder of placeholders) {
    if (!isCompleteBracketedPlaceholder(placeholder)) continue;
    const start = slashIndex - placeholder.length;
    if (start < 0 || !text.startsWith(placeholder, start)) continue;
    if (hasUrlSchemeEndingAt(text, start)) return true;
    if (start > 0 && text.charCodeAt(start - 1) === 64) { // '@' userinfo terminator
      let k = start - 2;
      while (k >= 0) {
        const c = text[k]!;
        if (c === "/" || c === "?" || c === "#" || c === "@" || /\s/u.test(c)) break;
        k -= 1;
      }
      if (hasUrlSchemeEndingAt(text, k + 1)) return true;
    }
  }
  return false;
}

function isUncHostBodyCharacter(ch: string): boolean {
  if (isWhitespace(ch) || isFullwidthPunctuation(ch)) return false;
  const code = ch.charCodeAt(0);
  if (code < 0x20 || code === 0x7f) return false;
  return !"\\[]?/:*\"<>|".includes(ch);
}

function isValidUncShareStart(ch: string | undefined): boolean {
  if (ch === undefined || ch === "") return false;
  if (isWhitespace(ch) || isFullwidthPunctuation(ch)) return false;
  const code = ch.charCodeAt(0);
  if (code < 0x20 || code === 0x7f) return false;
  return ch !== "\\";
}

/**
 * JSON-escaped Windows UNC prefix: `\\\\host\\share...` (four literal backslashes, a valid
 * non-empty host, a doubled separator `\\`, then a non-empty share start). JSON.stringify doubles
 * every Windows separator, so the ordinary two-backslash UNC check sees a backslash as the host's
 * first character and rejects. The host grammar is the same as the raw form (bracketed IPv6
 * hosts and the `?` / `.` extended-length/device namespaces). A pure backslash run before "]" or
 * prose never qualifies: the host must be non-empty and followed by the doubled separator plus a
 * valid share start.
 */
function isSerializedWindowsUncStart(text: string, i: number, width: number): boolean {
  const n = text.length;
  const hostStart = i + 2 * width;
  if (hostStart >= n) return false;
  const first = text[hostStart]!;
  if (first === "?") {
    // `?` is not a legal ordinary host character: only the extended-length namespace
    // `\\\\?\\UNC\\...`, `\\\\?\\Volume{...}`, `\\\\?\\GLOBALROOT\\...` (doubled separator + content).
    const sepStart = hostStart + 1;
    if (backslashRunLength(text, sepStart) !== width) return false;
    return isValidUncShareStart(text[sepStart + width]);
  }
  if (first === "." && backslashRunLength(text, hostStart + 1) === width) {
    // A real device prefix `\\\\.\\<non-empty>` (e.g. `\\\\.\\pipe\\secretpipe`).
    return isValidUncShareStart(text[hostStart + 1 + width]);
  }
  // R9 (R8-修复引入-1): a `.` host that is NOT the device prefix (`.hidden`, `.server`, `..`) must
  // fall through to the generic host scan below (`.` is a legal UNC-host body character), restoring
  // the R7 whole masking instead of the R8 early `return false` plaintext regression.
  if (first === "[") {
    let j = hostStart + 1;
    const contentStart = j;
    while (j < n && text[j] !== "]") {
      const c = text[j]!;
      if (c === "\\" || isWhitespace(c) || isFullwidthPunctuation(c)) return false;
      const code = c.charCodeAt(0);
      if (code < 0x20 || code === 0x7f) return false;
      j += 1;
    }
    if (j >= n || j === contentStart) return false; // missing "]" / empty host
    j += 1; // directly after the closing bracket
    if (backslashRunLength(text, j) !== width) return false;
    return isValidUncShareStart(text[j + width]);
  }
  if (!isUncHostBodyCharacter(first)) return false;
  let j = hostStart;
  while (j < n) {
    const c = text[j]!;
    if (c === "\\") break;
    if (!isUncHostBodyCharacter(c)) return false;
    j += 1;
  }
  if (j >= n) return false; // no host/share separator
  if (backslashRunLength(text, j) !== width) return false;
  return isValidUncShareStart(text[j + width]);
}

/**
 * First path-content character after JSON-escaped `D:\\` (the two literal backslashes are the
 * serialized form of one Windows separator). R12 frozen privacy-first contract — `'` is an ordinary
 * legal NTFS filename character with ZERO dependence on JSON quote offsets or a later `\\`:
 *   - undefined / newline / CR / bare closing `"` -> reject (`D:\\"`);
 *   - `\` accepted only when immediately followed by `"` (JSON-escaped leading `\"` segment);
 *     three/four-backslash runs (`C:\\\private`, `C:\\\\a`) remain rejected;
 *   - ordinary non-apostrophe, non-whitespace chars -> accept O(1);
 *   - `first === "'"` -> reject ONLY at true empty / closing boundaries:
 *       (1) bare `D:\\'` at EOF, `\n`, `\r`, or `"` (`D:\\'`, `{"path":"D:\\'"}`),
 *       (2) single-quoted bare drive root `'D:\\'` (`prevCharBeforeDrive === "'"` and `'` followed
 *           by whitespace / quote-closing punctuation, e.g. `x 'D:\\' y`, `x 'D:\\' y z`), or
 *       (3) `'` followed only by whitespace up to EOF / `\n` / `\r` / `"` (`{"path":"D:\\'   "}`).
 *     Every other apostrophe-led path carrying real content (`D:\\'single.txt`, `D:\\'My Folder'`,
 *     `D:\\''`, `D:\\' My Folder'`, `path=D:\\' My Folder`, `{"msg":"open D:\\' single.txt now"}`)
 *     is accepted unconditionally with zero cross-text context pollution;
 *   - leading spaces/tabs -> accept iff real non-quote content follows on this physical line
 *     (`C:\\ `, `C:\\\t`, `x D:\\ \nnext line`, `x D:\\ \t "quoted"` stay false).
 */
function isJsonEscapedDriveContentStart(
  text: string,
  firstIndex: number,
  prevCharBeforeDrive: string = "",
  serializedWidth: number = 2,
): boolean {
  const n = text.length;
  const first = text[firstIndex];
  if (first === undefined || first === "" || first === "\n" || first === "\r" || first === '"') return false;
  if (first === "\\") {
    if (serializedWidth <= 2) return text[firstIndex + 1] === '"';
    // Depth >= 2: a leading content quote is escaped at every layer, so after consuming the W
    // separator backslashes the merged prefix run leaves exactly W-1 backslashes before `"`.
    const remaining = backslashRunLength(text, firstIndex);
    return remaining === serializedWidth - 1 && text[firstIndex + remaining] === '"';
  }
  // O(1) fast path: an ordinary non-apostrophe, non-whitespace content character is real path content.
  if (first !== "'" && first !== " " && first !== "\t") return true;
  if (first === "'") {
    const next = text[firstIndex + 1];
    // (1) Bare `D:\\'` at EOF / line break / closing `"`.
    if (next === undefined || next === "\n" || next === "\r" || next === '"') return false;
    // (2) Single-quoted bare drive root `'D:\\'` closed by this `'`.
    if (prevCharBeforeDrive === "'" && isQuoteFollower(next)) return false;
    if (next !== " " && next !== "\t") {
      if (next === "\\") {
        const after = text[firstIndex + 2];
        return after === "\\" || after === '"';
      }
      return true;
    }
    // `'` followed by horizontal whitespace: accept iff real non-quote content follows on this line.
    let k = firstIndex + 1;
    while (k < n && (text[k] === " " || text[k] === "\t")) k += 1;
    if (k >= n || text[k] === "\n" || text[k] === "\r" || text[k] === '"') return false;
    return true;
  }
  // (3) Space/tab-led: accept iff real non-quote content follows on this physical line.
  let k = firstIndex + 1;
  while (k < n && (text[k] === " " || text[k] === "\t")) k += 1;
  if (k >= n || text[k] === "\n" || text[k] === "\r" || text[k] === '"') return false;
  return true;
}

/**
 * Valid Windows UNC path prefix `\\<host>\<share...>`: the host is non-empty and followed by a
 * separator backslash plus a non-empty share start. The host's first character may be any visible
 * UNC-host character — ASCII alphanumeric, "_", "-", "$", CJK / other non-ASCII — or "[" for a
 * bracketed IPv6 host; it excludes backslash, brackets, whitespace, control characters and
 * full-width/ASCII punctuation separators (isUncHostBodyCharacter). Runs of backslashes before "]"
 * inside an e-mail domain literal never qualify (each adjacent pair leaves "\" or "]" as the first
 * character), and the path stage additionally refuses to start ANY UNC inside an "@[...]" literal.
 * The extended-length/device prefixes `\\?\...` and `\\.\...` keep their established path-kind
 * coverage but STRICTLY require a fourth-character backslash plus a non-empty follower, so a bare
 * `\\?` / `\\.` (e.g. domain-literal escape material) is never mistaken for a device path.
 */
function isWindowsUncStart(text: string, i: number, prev: string): boolean {
  if (prev === "\\") return false; // interior of a longer backslash run
  // R98 R3: leading run 2 = native `\\host\share`; run 2*W with W a power of two >= 2 is a
  // serialized UNC at depth log2(W) (4 leading -> one JSON layer, 8 leading -> two layers, ...).
  // A serialized UNC's internal separators must have exactly width W (same depth), checked below.
  const leadingRun = backslashRunLength(text, i);
  if (leadingRun >= 4) {
    if (!isPowerOfTwoWidth(leadingRun)) return false;
    const width = leadingRun / 2;
    if (width < 2 || !isPowerOfTwoWidth(width)) return false;
    return isSerializedWindowsUncStart(text, i, width);
  }
  const n = text.length;
  const hostStart = i + 2;
  if (hostStart >= n) return false;
  const first = text[hostStart]!;
  if (first === "?" || first === ".") {
    return text[i + 3] === "\\" && isValidUncShareStart(text[i + 4]);
  }
  if (first !== "[" && !isUncHostBodyCharacter(first)) return false;
  let j = hostStart;
  if (first === "[") {
    j = hostStart + 1;
    const contentStart = j;
    while (j < n && text[j] !== "]") {
      const c = text[j]!;
      if (c === "\\" || isWhitespace(c) || isFullwidthPunctuation(c)) return false;
      const code = c.charCodeAt(0);
      if (code < 0x20 || code === 0x7f) return false;
      j += 1;
    }
    if (j >= n || j === contentStart) return false; // missing "]"/empty host
    j += 1; // directly after the closing bracket
    if (text[j] !== "\\") return false;
  } else {
    while (j < n) {
      const c = text[j]!;
      if (c === "\\") break;
      if (!isUncHostBodyCharacter(c)) return false;
      j += 1;
    }
    if (j >= n) return false; // no host/share separator
  }
  return isValidUncShareStart(text[j + 1]);
}

function detectPathStart(
  text: string,
  i: number,
  authorityPlaceholders: readonly string[],
): PathKind | null {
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
      // R98 R3: a rendered home placeholder `~` immediately followed by the structural escaped
      // closing quote of a deeper JSON layer (`~\"}` at depth 2, `~\\\"}` at depth 3) must stay
      // inert on the convergence pass; a backslash run directly before `"` is serialization
      // structure, not a `~\...` home path.
      let structuralEscape = false;
      if (nx === '"') structuralEscape = true;
      else if (nx === "\\") {
        const run = backslashRunLength(text, i + 1);
        if (text[i + 1 + run] === '"') structuralEscape = true;
      }
      if (nx !== undefined && !structuralEscape && nx !== " " && nx !== "\t" && nx !== "\n" && nx !== "\r" && !isFullwidthPunctuation(nx)) return "tilde";
    }
  }

  // Drive letter C:\ or C:/ (also JSON-escaped C:\\ and deeper serialized runs).
  // R98 R1: the drive-slot character is any word-final character, not only an ASCII letter:
  // digits (`backup2024:\\...`), underscore (`foo_:\\...`) and non-ASCII word chars
  // (`报告2:\\...`) enter the same branch. The legacy anchor is that final character (the
  // replacement starts there, exactly like `logc:\\` -> `log[路径已隐藏]`); the full glued word
  // is still what R2's release whitelist examines.
  // R98-r2 S-01: the anchor may be a supplementary code point (two UTF-16 units); colon and
  // separator offsets are measured after the WHOLE code point, never from its low surrogate.
  const slotWidth = isHighSurrogateCode(ch.charCodeAt(0)) && isLowSurrogateCode(text.charCodeAt(i + 1)) ? 2 : 1;
  const driveColon = i + slotWidth;
  const driveSepStart = driveColon + 1;
  if (isWordChar(ch) && text[driveColon] === ":" && (text[driveSepStart] === "\\" || text[driveSepStart] === "/")) {
    if (text[driveSepStart] === "/") {
      // R2 unchanged: `scheme://` (any word) is a standard URL, never a drive. A glued
      // forward-slash tail (`backup2024:/host`) remains excluded exactly like `logc:/host`.
      if (text[driveSepStart + 1] === "/") return null;
      if (isWordChar(prev)) return null;
      return "drive";
    }
    // Backslash separator: R98 R3 reads the maximal run. Width 1 is a native single `\`;
    // widths 2,4,8,... are JSON-serialized separators at depth 1,2,3,...
    const run = backslashRunLength(text, driveSepStart);
    if (run === 1) {
      if (text[driveSepStart + 1] === "/") {
        // `\/` escaped-slash separator after a drive colon. `scheme:\/\/` is the encoded form
        // of `scheme://` and stays plaintext for every scheme word (standard URL rule).
        if (text[driveSepStart + 2] === "\\" && text[driveSepStart + 3] === "/") return null;
        if (isWordChar(prev)) {
          const word = gluedWordBeforeColon(text, driveColon);
          if (
            KNOWN_ASCII_URL_SCHEMES.has(word.toLowerCase()) ||
            LOWERCASE_COMPOUND_RFC3986_SCHEME_RE.test(word)
          ) {
            return null;
          }
        }
        return "drive";
      }
      // Native single-backslash drive (`C:\...`, `logC:\...`): established behavior unchanged.
      return "drive";
    }
    // Serialized run: powers of two are valid JSON escaping widths. A leading separator run may
    // merge with the escaped first content quote (`D:\"Quoted"...`): at width W the merged run is
    // 2W-1 before `"` (3 at depth 1, 7 at depth 2, 15 at depth 3); effective width is W and the
    // content starts at the remaining W-1 escape backslashes. Other odd/non-power runs are malformed.
    let serializedWidth = run;
    if (run >= 3 && run % 2 === 1 && text[driveSepStart + run] === '"') {
      const mergedWidth = (run + 1) / 2;
      if (mergedWidth >= 2 && isPowerOfTwoWidth(mergedWidth)) serializedWidth = mergedWidth;
    }
    if (!isPowerOfTwoWidth(serializedWidth)) return null;
    // R2: when glued after a word char, exempt ONLY real URL schemes:
    //   1. Known standard URL schemes (case-insensitive, 23 schemes);
    //   2. Pure-lowercase compound RFC 3986 schemes (`chrome-extension`, `vscode-insiders`,
    //      `git+ssh`, `soap.beep`); uppercase-drive labels (`build-2024D`, `report.v2C`,
    //      `my-appC`, `foo+barD`) do not match and fall through to drive redaction.
    // Every other glued `<word>:\...` fails closed as a Windows drive (via content-start check).
    if (isWordChar(prev)) {
      const word = gluedWordBeforeColon(text, driveColon);
      if (
        KNOWN_ASCII_URL_SCHEMES.has(word.toLowerCase()) ||
        LOWERCASE_COMPOUND_RFC3986_SCHEME_RE.test(word)
      ) {
        return null;
      }
    }
    const contentStart = driveSepStart + serializedWidth;
    if (!isJsonEscapedDriveContentStart(text, contentStart, prev, serializedWidth)) return null;
    if (serializedWidth === 2) return "drive"; // established one-layer JSON behavior
    // R98 R3 depth >= 2: require same-width confirmation inside the token, or the JSON string
    // opening quote directly before the drive word. Malformed mixed-width forms return null.
    if (prev === '"') return "drive";
    if (hasConfirmingSerializedDriveSeparator(text, contentStart, serializedWidth)) return "drive";
    return null;
  }

  // UNC / extended-length prefix: \\server\share, \\?\C:\...
  if (ch === "\\" && text[i + 1] === "\\") {
    if (isWindowsUncStart(text, i, prev)) return "unc";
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

  // R98 R4: escaped-slash POSIX/tilde path `\/home\/alice\/secret.txt` and deeper JSON layers.
  // R98-r2 R-02: a run of one or more backslashes immediately followed by `/` (`\/`, `\\/`,
  // `\\\\/`, ...; JSON depth d produces 2^(d-1) backslashes before each slash) is ONE separator.
  // A leading escaped-slash separator is a POSIX absolute-path start only at a POSIX left
  // boundary (start, whitespace, opening punctuation, CJK punctuation); `:\/` after a scheme or
  // drive is handled above, and two consecutive escaped-slash separators (`\/\/`, `\\/\\/`, ...,
  // encoded `//` authority) are not a POSIX path start.
  if (ch === "\\") {
    // R98-r3 R2-01: interior backslashes of a run are non-starts; reject BEFORE measuring the
    // remaining run, so every consecutive backslash run is scanned at most once (strict O(n)).
    if (prev === "\\") return null;
    const escapedRun = backslashRunLength(text, i);
    if (text[i + escapedRun] !== "/") return null; // fall through? only backslash+slash candidates handled here
    if (prev === "/" || prev === ":" || isWordChar(prev)) return null;
    if (!isPosixStartFollower(prev)) return null;
    const nextSeparator = i + escapedRun + 1;
    if (text[nextSeparator] === "\\") {
      const nextRun = backslashRunLength(text, nextSeparator);
      if (text[nextSeparator + nextRun] === "/") return null;
    }
    const nx = text[nextSeparator];
    if (nx === undefined || nx === "/" || nx === "\\" || nx === " " || nx === "\t" || nx === "\n" || nx === "\r" || nx === ".") return null;
    if (isFullwidthPunctuation(nx) || "`'\"<>|[]{};:,!?".includes(nx)) return null;
    return "posix";
  }

  // POSIX absolute path.
  if (ch === "/") {
    if (prev === "/" || prev === "\\") return null;
    if (prev === ":") {
      const word = wordBeforeColon(text, i - 1);
      if (!isDiagnosticPrefixWord(word)) return null; // https://, ftp://, custom:// normal URLs
    } else if (!isPosixStartFollower(prev)) {
      return null;
    } else if (prev === ">" && isConfiguredAuthorityPlaceholderSlash(text, i, authorityPlaceholders)) {
      return null; // URL path directly after a configured network placeholder in authority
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

/** True when `pos` is preceded by an odd-length run of backslashes (i.e. the character is escaped). */
function hasOddPrecedingBackslashes(text: string, pos: number): boolean {
  let odd = false;
  let k = pos - 1;
  while (k >= 0 && text.charCodeAt(k) === 92) {
    odd = !odd;
    k -= 1;
  }
  return odd;
}

/**
 * Precompute, for one quote kind, the nearest accepted closing quote at or after every position
 * on the same physical line (-1 when none). The acceptance test is exactly the one the old
 * `findQuotedEnd` applied to each candidate while walking forward; answering a path start is
 * now an O(1) table lookup instead of rescanning to the end of the line. Building is O(n):
 * `quoteIsClosing` skips whitespace runs that are disjoint per candidate and inspects at most
 * 120 following characters. This removes the O(n^2) behaviour on floods of unpaired `"C:\a`.
 *
 * R10 (rule 2) unified parity-lookahead close, used for BOTH native and JSON-escaped double-quoted
 * paths (no more "is the next char whitespace" guessing):
 *   - an EVEN-backslash `"` is always a closing candidate (subject to the follower / quoteIsClosing
 *     test); an even `"` followed by a NON-follower is an OPENING quote and barriers the closer
 *     search for earlier positions (it starts a new quoted span, so a later closer belongs to it);
 *   - an ODD-backslash `\"` is a native trailing-separator closing quote ONLY when no even-backslash
 *     closing candidate follows on the line (`closest === -1`); otherwise it is an embedded escaped
 *     quote (content) and is skipped. Thus `x "C:\Private\" y` closes at the `\"`, while
 *     `x "D:\Private \"Secret\" tail" y` and JSON `…\"Secret\", dir\\a.txt"` skip every intermediate
 *     `\"` and mask whole up to the even closing quote. Single quotes keep R6/R7 acceptance.
 */
function buildClosingQuoteIndex(text: string, quote: string): Int32Array {
  const n = text.length;
  const nextClosing = new Int32Array(n);
  let closest = -1;
  for (let pos = n - 1; pos >= 0; pos -= 1) {
    const code = text.charCodeAt(pos);
    if (code === 10 || code === 13) {
      closest = -1;
      nextClosing[pos] = -1;
      continue;
    }
    if (text[pos] === quote) {
      const next = text[pos + 1];
      if (quote === '"') {
        const odd = hasOddPrecedingBackslashes(text, pos);
        if (!odd) {
          if (isQuoteFollower(next)) {
            if (next === " " || next === "\t") {
              if (quoteIsClosing(text, pos, quote)) closest = pos;
            } else {
              closest = pos;
            }
          } else {
            closest = -1; // opening quote: a new span, barrier the closer search for earlier positions
          }
        } else if (closest === -1 && isQuoteFollower(next)) {
          // odd `\"` with no later even closing candidate = native trailing-separator closing quote
          if (next === " " || next === "\t") {
            if (quoteIsClosing(text, pos, quote)) closest = pos;
          } else {
            closest = pos;
          }
        }
        // else: odd `\"` with a later even closer = embedded escaped quote (content), skip
      } else if (isQuoteFollower(next)) {
        if (next === " " || next === "\t") {
          if (quoteIsClosing(text, pos, quote)) closest = pos;
          // internal apostrophe followed by the rest of the same path
        } else {
          closest = pos;
        }
      }
    }
    nextClosing[pos] = closest;
  }
  return nextClosing;
}

/** True when `pos` begins a distinct new absolute path (used to stop extended `;`/`!` merging). */
function isNewAbsolutePathStartAt(text: string, pos: number, jsonEscaped: boolean): boolean {
  const n = text.length;
  if (pos >= n) return false;
  const ch = text[pos]!;
  if (ch === "\\" && text[pos + 1] === "\\") {
    if (!jsonEscaped) return true;
    return text[pos + 2] === "\\" && text[pos + 3] === "\\";
  }
  if (ch === "/" && text[pos + 1] === "/") return true;
  if (ch === "/" && pos + 1 < n) {
    const nx = text[pos + 1]!;
    if (nx !== "/" && nx !== "\\" && nx !== " " && nx !== "\t" && nx !== "\n" && nx !== "\r" && nx !== "." && !isFullwidthPunctuation(nx)) {
      return true;
    }
  }
  if (ch === "~" && (text[pos + 1] === "/" || text[pos + 1] === "\\")) return true;
  if (isAsciiLetter(ch) && text[pos + 1] === ":" && (text[pos + 2] === "\\" || text[pos + 2] === "/")) return true;
  if ((ch === "f" || ch === "F") && text.slice(pos, pos + 5).toLowerCase() === "file:" && (text[pos + 5] === "/" || text[pos + 5] === "\\")) return true;
  return false;
}

/**
 * R11 (R10-必修-1 + R10-可选-2): nearest same-path separator (`/` or `\`) at/after each position on
 * the same physical line before any `:`, unescaped `"`, hard stop, URL scheme, or fresh absolute
 * path start. Keeps extended `;`/`!` continuation after an extension-bearing segment
 * (`dir.v2; name\file.txt`, `dir.v2; name/file.txt`) accurate without merging unrelated later paths
 * (`secret.txt; see C:\Other\a.txt`). R98-r2 R-03: a forward slash is a separator exactly like a
 * backslash for every path kind (POSIX, drive, forward-slash drive, UNC, mixed); JSON-escaped
 * backslash separators keep the established doubled-run rule, while `/` is never doubled by JSON.
 * R98-r3 R2-S01: entries encode which kind was found so extension-bearing continuation can keep
 * every real forward-slash path (`name/file.txt`, `src/ui`) while rejecting obvious English prose
 * slash compounds (`and/or`, `he/she`, ...). Encoding: `0` = none, `pos+1` = backslash separator
 * (legacy always-continue), `-(pos+1)` = forward slash separator (checked by the prose predicate).
 * Single O(n) pass.
 */
function buildNextSamePathSeparatorOnLine(text: string, jsonEscaped: boolean): Int32Array {
  const n = text.length;
  let parityBefore: Uint8Array | null = null;
  if (jsonEscaped) {
    parityBefore = new Uint8Array(n);
    let parity = 0;
    for (let pos = 0; pos < n; pos += 1) {
      parityBefore[pos] = parity;
      if (text.charCodeAt(pos) === 92) parity ^= 1;
      else parity = 0;
    }
  }
  const next = new Int32Array(n);
  let sepBackslash = -1;
  let sepSlash = -1;
  for (let pos = n - 1; pos >= 0; pos -= 1) {
    const ch = text[pos]!;
    const code = ch.charCodeAt(0);
    if (
      code < 0x20 || code === 0x7f ||
      code === 58 || code === 96 ||
      code === 60 || code === 62 || code === 124 ||
      (code === 34 && !(jsonEscaped && parityBefore![pos] === 1)) ||
      isFullwidthPunctuation(ch)
    ) {
      sepBackslash = -1;
      sepSlash = -1;
      next[pos] = 0;
      continue;
    }
    const prevCh = pos > 0 ? text[pos - 1]! : "";
    const atTokenStart = pos === 0 || prevCh === " " || prevCh === "\t" || "([{'\"=,".includes(prevCh);
    if (atTokenStart && (isNewAbsolutePathStartAt(text, pos, jsonEscaped) || isUrlSchemeAt(text, pos))) {
      sepBackslash = -1;
      sepSlash = -1;
      next[pos] = 0;
      continue;
    }
    if (code === 47) {
      sepSlash = pos;
    } else if (code === 92) {
      if (!jsonEscaped) {
        sepBackslash = pos;
      } else if (pos + 1 < n && text.charCodeAt(pos + 1) === 92) {
        sepBackslash = pos;
      }
    }
    next[pos] = sepBackslash >= 0 ? sepBackslash + 1 : sepSlash >= 0 ? -(sepSlash + 1) : 0;
  }
  return next;
}

/**
 * R10 (rule 2, native unquoted): next ODD-backslash `"` at/after each position on the same physical
 * line (-1 when none). An odd `\"` with a later odd `\"` is a paired embedded escaped-quote pair
 * (content, consumed through the pair); an isolated odd `\"` with no later pair is a native trailing
 * separator-quote that stops the scan. Single backward O(n) pass.
 */
function buildNextOddQuoteOnLine(text: string): Int32Array {
  const n = text.length;
  const next = new Int32Array(n);
  let q = -1;
  for (let pos = n - 1; pos >= 0; pos -= 1) {
    const code = text.charCodeAt(pos);
    if (code === 10 || code === 13) {
      q = -1;
      next[pos] = -1;
      continue;
    }
    if (code === 34 && hasOddPrecedingBackslashes(text, pos)) q = pos;
    next[pos] = q;
  }
  return next;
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

/**
 * R98 R3: is a `"` at `quotePos` path CONTENT (an embedded escaped quote) for a JSON-serialized
 * path of separator width `serializedWidth`?
 *   - depth 0/1 (width <= 2): established parity rule, any odd-length backslash run escapes it;
 *   - depth >= 2: raw content quotes are re-escaped at every layer, arriving as a run of
 *     `W - 1` backslashes (3 at W=4, 7 at W=8); a structural inner closing quote arrives as
 *     `W/2 - 1` (1 at W=4). Only content-width runs are content; everything else ends the token.
 */
function isSerializedQuotedContent(text: string, quotePos: number, serializedWidth: number): boolean {
  if (serializedWidth <= 2) return hasOddPrecedingBackslashes(text, quotePos);
  let run = 0;
  let pos = quotePos - 1;
  while (pos >= 0 && text.charCodeAt(pos) === 92) {
    run += 1;
    pos -= 1;
  }
  return run % serializedWidth === serializedWidth - 1;
}

function isUnquotedStop(text: string, i: number, start: number, jsonEscaped: boolean = false, serializedWidth: number = 2): boolean {
  const n = text.length;
  const ch = text[i];
  const code = ch.charCodeAt(0);
  if (code < 0x20 || code === 0x7f) return true;
  if (ch === '"') {
    // R10 (rule 2): a JSON-escaped odd `\"` is path content. A native quote stops here; a PAIRED
    // native embedded odd `\"` is consumed through its pair by scanUnquotedEnd before this call,
    // and an isolated native trailing odd `\"` stops (`x C:\Private\a.txt\" y` keeps `" y`).
    // R98 R3: deeper serialization uses the width-aware content test above.
    if (jsonEscaped && isSerializedQuotedContent(text, i, serializedWidth)) return false;
    return true;
  }
  if (ch === "`") return true;
  if (ch === "'") {
    // R10 (rule 3): in a JSON-escaped unquoted path the apostrophe is an ordinary NTFS name char.
    if (jsonEscaped) return false;
    // Internal apostrophe of an unquoted path: O'Brien, Bob's, Users' (word on both sides).
    if (i > start && isWordChar(text[i - 1]) && isWordChar(text[i + 1])) return false;
    return true;
  }
  if (ch === "\u2019") {
    if (i > start && isWordChar(text[i - 1]) && isWordChar(text[i + 1])) return false;
    return true;
  }
  if (isFullwidthPunctuation(ch)) return true;
  // R98 R5: `[ ] { } ; ! ?` are handled contextually by scanUnquotedEnd before this predicate;
  // reaching this fallback (e.g. after whitespace lookahead) keeps the legacy hard-stop answer.
  // `< > |` remain NTFS-illegal hard stops.
  if ("<>|[]{};!?".includes(ch)) return true;
  if (ch === ":") {
    const next = text[i + 1];
    if (next === undefined || next === " " || next === "\t" || next === "\n" || next === "\r") return true;
    if (isFullwidthPunctuation(next) || ")]}>'\"`".includes(next)) return true;
    return false;
  }
  return false;
}

/**
 * R98 R5: after confirmed path content, a soft mark (`?` directly attached, or an UNMATCHED
 * closing bracket at depth zero) belongs to the filename only when real path content follows in
 * the same token. We look ahead (bounded 32) over legal filename punctuation for a word character
 * before any whitespace, control, full-width punctuation, structural/plain quote or hard
 * delimiter. This absorbs legal names such as `foo?bar`, `a?b/c.txt`, `name])part`, `x]}.txt`,
 * `}!?}-[name`, `?'secret` while a sentence `report? next`, `report?`, `[~/foo@bar]`,
 * `(@[x …\\secret.txt])`, `[path]; next`, `[path]! next` stops at the mark/punctuation.
 * Serialized content quotes are filename characters; structural quotes end the lookahead.
 * Bounded lookahead keeps repeated punctuation linear.
 */
function pathContentFollowsInToken(text: string, pos: number, jsonEscaped: boolean, serializedWidth: number): boolean {
  const n = text.length;
  // Lookahead budget grows with the serialization depth so two re-escaped content quotes
  // (2*(W-1) backslashes plus delimiters) fit; each backslash run is skipped in O(1) via its
  // precomputed length, and at most 32 logical steps are examined.
  const limit = Math.min(n, pos + Math.max(64, 4 * serializedWidth + 16));
  let steps = 0;
  let k = pos;
  while (k < limit && steps < 32) {
    steps += 1;
    const ch = text[k]!;
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return false;
    if (isWhitespace(ch) || /\s/u.test(ch)) return false;
    if (isFullwidthPunctuation(ch)) return false;
    if (ch === '"') {
      // Serialized content quotes (escaped at every layer) are filename characters, not a
      // boundary; a structural/plain quote ends the lookahead.
      if (!(jsonEscaped && isSerializedQuotedContent(text, k, serializedWidth))) return false;
      k += 1;
      continue;
    }
    if (ch === "'") {
      if (!jsonEscaped) return false; // native apostrophe stays a contextual quote boundary
      k += 1; // ordinary NTFS/POSIX name character in serialized paths
      continue;
    }
    if ("`<>|".includes(ch)) return false;
    if (isWordChar(ch)) return true;
    if (ch === "\\") {
      // Skip the whole escaped run (content quote escapes arrive here as W-1 backslashes).
      k += Math.max(1, backslashRunLength(text, k));
      continue;
    }
    k += 1;
  }
  return false;
}

/**
 * R98 R5: a soft mark (`?` directly attached to confirmed path content, or an unmatched closing
 * bracket/brace at depth zero) is filename content when the very next character is visible
 * non-whitespace path content (`foo?bar`, `foo?/bar`, `foo?.txt`, `?'. ZQ`, `name]# (`, `a]b`).
 * Only when the next character is closing/sentence punctuation (`) ] } , ; : ! ?`) do we require
 * word content to follow within the token via pathContentFollowsInToken. A trailing or
 * space-separated mark (`report? next`, `report?`, `[id]? now`, `[~/foo@bar]`, `[path]; next`,
 * `(@[x …\\secret.txt])`) therefore still ends the path with surrounding punctuation intact.
 */
function pathSoftMarkContinues(text: string, pos: number, jsonEscaped: boolean, serializedWidth: number): boolean {
  const next = text[pos];
  if (next === undefined || next === "") return false;
  const code = next.charCodeAt(0);
  if (code < 0x20 || code === 0x7f) return false;
  if (isWhitespace(next) || /\s/u.test(next)) return false;
  if (isFullwidthPunctuation(next)) return false;
  if (next === '"' || next === "`" || next === "<" || next === ">" || next === "|") return false;
  if (")]},;:!?".includes(next)) return pathContentFollowsInToken(text, pos, jsonEscaped, serializedWidth);
  return true;
}

/**
 * R98 R5: a closing bracket followed by whitespace is still name content when the same token
 * visibly continues into a later path segment (`...\\name] 7a\\file.txt`) or a file-extension
 * shaped tail (`...\\name] final.txt`). Surrounding punctuation followed by plain prose
 * (`@[x …\\secret.txt] tail`, `[path]; next`) has neither and keeps the legacy stop. Bounded (128)
 * forward lookahead only over visible non-structural characters.
 */
function pathEvidenceFollowsSoftMark(text: string, pos: number, jsonEscaped: boolean, serializedWidth: number): boolean {
  const n = text.length;
  const limit = Math.min(n, pos + 128);
  let previous = text[pos - 1] !== undefined ? text[pos - 1]! : "";
  for (let k = pos; k < limit; k += 1) {
    const ch = text[k]!;
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return false;
    if (isFullwidthPunctuation(ch)) return false;
    if (ch === '"') {
      if (jsonEscaped && isSerializedQuotedContent(text, k, serializedWidth)) {
        previous = ch;
        continue;
      }
      return false;
    }
    if (ch === "`" || ch === "<" || ch === ">" || ch === "|") return false;
    if (ch === "\\") {
      const run = backslashRunLength(text, k);
      if (text[k + run] === '"') return false; // structural closing escape or trailing-separator quote
      return true;
    }
    if (ch === "/") return true;
    if ((ch === " " || ch === "\t") && previous !== "" && previous !== " " && previous !== "\t") {
      // Track that whitespace was seen between a filename word and the extension candidate.
      previous = ch;
      continue;
    }
    if (ch === "." && previous !== "" && previous !== " " && previous !== "\t" && previous !== ".") {
      const ext = text[k + 1];
      if (ext !== undefined && /[A-Za-z0-9]/.test(ext)) return true;
    }
    previous = ch;
  }
  return false;
}

/**
 * R98 R5: ordinary unquoted path scan. The soft filename marks `[ ] { } ; ! ?` are contextual:
 *   - `[ ] { }` never stop (legal POSIX/NTFS name characters, same as extended namespaces);
 *   - `;` / `!` continue through the SAME shared `extendedContinuesAfterSemiBang` rule used by the
 *     extended-length scanner (attached content continues; after whitespace the extension test
 *     decides, with an immediate same-path separator lookup for extension-bearing segments);
 *   - `?` continues only when glued to content and followed by a path-content character;
 *   - depth >= 2 serialized paths stop before a structural escaped closing quote while treating a
 *     content-width escaped quote as path content (R3).
 * All pre-existing hard stops, quote handling, greedy-space trade-offs and `@[...]` absorption stay.
 */
function scanUnquotedEnd(
  text: string,
  start: number,
  nextUnescapedClose: Int32Array | null = null,
  jsonEscaped: boolean = false,
  nextOddQuote: Int32Array | null = null,
  getSamePathSeparator: (() => Int32Array) | null = null,
  serializedWidth: number = 2,
  contextualQuestion: boolean = true,
): number {
  const n = text.length;
  let i = start;
  let lastSepPos = start - 1;
  // R98 R5: bracket nesting opened INSIDE the path token. `[id]`, `{slug}` and legal bracket
  // names are content; a closing bracket with no opener inside the token is surrounding
  // punctuation and stops the span (e.g. `@[x \\server\share\secret.txt]`, `[~/foo@bar]`).
  let squareDepth = 0;
  let curlyDepth = 0;
  while (i < n) {
    const ch = text[i];
    // R98 R3 depth >= 2: an inner JSON string's closing quote is escaped once per outer layer,
    // arriving as a run of W/2 - 1 backslashes directly before `"`. That run and the quote are
    // structure, not path content: stop BEFORE the run so the suffix stays byte-identical.
    // Wider runs of the same residue class are trailing separators plus that closing escape.
    if (jsonEscaped && serializedWidth >= 4 && ch === "\\" && (i === start || text[i - 1] !== "\\")) {
      const run = backslashRunLength(text, i);
      if (text[i + run] === '"' && run % serializedWidth === serializedWidth / 2 - 1) {
        // R98-r2 S-02: a run of k*W trailing separator backslashes merges with the structural
        // closing escape (W/2-1 backslashes). Consume the k*W escaped separators with the path
        // body and leave only the structural escape + quote as suffix (zero when no trailing sep).
        i += run - (serializedWidth / 2 - 1);
        break;
      }
    }
    if (ch === " " || ch === "\t") {
      // Greedy across spaces unless what follows is a hard boundary, punctuation separator, or a
      // normal URL (which must stay readable). Trailing spaces are never swallowed.
      let k = i;
      while (k < n && (text[k] === " " || text[k] === "\t")) k += 1;
      if (k >= n) break;
      const nx = text[k];
      if (nx === "\n" || nx === "\r") break;
      if (nx === ":") break; // ` :: ` / `: reason` sentence separator after a space
      // R98 R5: a semicolon after spaces still joins the filename when content is attached on
      // its right (`name ;part`); a prose separator (`name ; next`) keeps the legacy stop.
      if (nx === ";") {
        const afterSemi = text[k + 1];
        if (afterSemi !== undefined && afterSemi !== " " && afterSemi !== "\t" && afterSemi !== "\n" && afterSemi !== "\r") {
          i = k;
          continue;
        }
        break;
      }
      // A known errno / diagnostic code after the space is the reason text, not a path tail:
      // `cannot access C:\x\db EACCES: permission denied` keeps `EACCES: permission denied`.
      if ((nx === "E" || nx === "U") && /^(?:E[A-Z]{2,}|UNKNOWN):/.test(text.slice(k, k + 16))) break;
      // R98 R5: an opening filename bracket after a space is content; a closing bracket is
      // content only when its opener lies inside this token.
      if (nx === "[" || nx === "{") {
        i = k;
        continue;
      }
      if (nx === "]" || nx === "}") {
        const matchedInside = (nx === "]" && squareDepth > 0) || (nx === "}" && curlyDepth > 0);
        if (
          matchedInside ||
          pathSoftMarkContinues(text, k + 1, jsonEscaped, serializedWidth) ||
          pathEvidenceFollowsSoftMark(text, k + 1, jsonEscaped, serializedWidth)
        ) {
          i = k;
          continue;
        }
      }
      // R98 R5: `?` after greedy spaces is literal only when the very next character is path
      // content (`/opt/app/ ?Name/...`); a trailing `? ` / `?` still ends the token.
      if (nx === "?" && contextualQuestion && (squareDepth > 0 || curlyDepth > 0 || pathSoftMarkContinues(text, k + 1, jsonEscaped, serializedWidth))) {
        i = k;
        continue;
      }
      // R98 R5: after whitespace a `!` run is judged by the shared soft-mark rule, mirroring
      // scanExtendedNamespaceEnd. (`;` after whitespace remains the legacy sentence separator.)
      if (nx === "!") {
        let runEnd = k + 1;
        while (runEnd < n && (text[runEnd] === ";" || text[runEnd] === "!")) runEnd += 1;
        if (
          getSamePathSeparator !== null &&
          extendedContinuesAfterSemiBang(text, i, runEnd, lastSepPos + 1, jsonEscaped, getSamePathSeparator)
        ) {
          i = runEnd;
          continue;
        }
        break;
      }
      if (isUnquotedStop(text, k, start, jsonEscaped, serializedWidth)) break;
      if (isUrlSchemeAt(text, k)) break;
      const code = nx.charCodeAt(0);
      if (code < 0x20 || code === 0x7f) break;
      i = k;
      continue;
    }
    // R5-必修-1 / R8: a path-like local part may run into an "@[...]" domain literal. Absorb the
    // WHOLE literal (through its parity-aware UNESCAPED close on this physical line), exactly as
    // an ordinary "@domain" tail is swallowed. A following "/sub" or "\sub" continues the span.
    // R8 fail-closed: with NO legal close on this physical line (malformed/unclosed `@[...`), the
    // path span consumes to the physical line end (newlines preserved) or string end, so the tail
    // can never be released as plaintext (`D:\\user@[secret-token-123`, `~/foo@[secret`).
    if (ch === "[" && i > start && text[i - 1] === "@") {
      const close = nextUnescapedClose !== null ? nextUnescapedClose[i]! : -1;
      if (close > i) {
        i = close + 1;
        continue;
      }
      // R98 R3: in a depth >= 2 serialized path an unclosed `@[` still fails closed over all
      // following path content, but stops at the surrounding JSON string's structural end
      // (escaped closing quote of width W/2 - 1) instead of swallowing the outer JSON suffix to
      // the physical line end. Depth 0/1 behavior (line end) is unchanged.
      if (jsonEscaped && serializedWidth >= 4) {
        let stop = i + 1;
        while (stop < n) {
          const c = text[stop]!;
          if (c === "\n" || c === "\r") break;
          if (c === "\\" && (stop === start || text[stop - 1] !== "\\")) {
            const run = backslashRunLength(text, stop);
            if (text[stop + run] === '"' && run % serializedWidth === serializedWidth / 2 - 1) break;
          }
          stop += 1;
        }
        i = stop;
        break;
      }
      let lineEnd = i + 1;
      while (lineEnd < n && text[lineEnd] !== "\n" && text[lineEnd] !== "\r") lineEnd += 1;
      i = lineEnd;
      break;
    }
    // R10 (rule 2): a native odd-backslash `\"` with a later paired odd `\"` on this line is an
    // embedded escaped-quote pair — consume through the pair (both quotes are path content). An
    // isolated trailing odd `\"` (no later pair) falls through to isUnquotedStop and stops.
    if (!jsonEscaped && ch === '"' && hasOddPrecedingBackslashes(text, i)) {
      const match = nextOddQuote !== null && i + 1 < n ? nextOddQuote[i + 1]! : -1;
      if (match > i) {
        i = match + 1;
        continue;
      }
    }
    // R98 R5: contextual bracket continuation. Opening brackets always belong to the filename
    // (legal POSIX/NTFS characters, privacy-first). A closing bracket belongs to the token only
    // when matched inside it, or when glued to further path content (`a]b.txt`); otherwise it is
    // a surrounding delimiter and ends the span, unchanged from legacy output positions.
    if (ch === "[" || ch === "{") {
      if (ch === "[") squareDepth += 1;
      else curlyDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "]" || ch === "}") {
      const square = ch === "]";
      const depth = square ? squareDepth : curlyDepth;
      if (depth > 0) {
        if (square) squareDepth -= 1;
        else curlyDepth -= 1;
        i += 1;
        continue;
      }
      // A closing bracket/brace directly after a path separator opens a filename segment
      // (`.../] name/...`, `...\\} name\\...`): it is unambiguously name content.
      if (i > start && (text[i - 1] === "/" || text[i - 1] === "\\")) {
        i += 1;
        continue;
      }
      if (pathSoftMarkContinues(text, i + 1, jsonEscaped, serializedWidth) || pathEvidenceFollowsSoftMark(text, i + 1, jsonEscaped, serializedWidth)) {
        i += 1;
        continue;
      }
      break;
    }
    // R98 R5: attached `;`/`!` runs use the shared contextual continuation rule.
    if (ch === ";" || ch === "!") {
      let runEnd = i + 1;
      while (runEnd < n && (text[runEnd] === ";" || text[runEnd] === "!")) runEnd += 1;
      if (
        getSamePathSeparator !== null &&
        extendedContinuesAfterSemiBang(text, i, runEnd, lastSepPos + 1, jsonEscaped, getSamePathSeparator)
      ) {
        i = runEnd;
        continue;
      }
      break;
    }
    // R98 R5: literal question mark inside a confirmed path only when followed by path content.
    if (ch === "?") {
      if (contextualQuestion && (squareDepth > 0 || curlyDepth > 0 || pathSoftMarkContinues(text, i + 1, jsonEscaped, serializedWidth))) {
        i += 1;
        continue;
      }
      break;
    }
    if (isUnquotedStop(text, i, start, jsonEscaped, serializedWidth)) break;
    // Track the start of the current path segment for the shared extension test. Both slash
    // spellings (and every character of a serialized backslash run) are separators.
    if (ch === "\\" || ch === "/") lastSepPos = i;
    i += 1;
  }
  return i;
}

/** True when the current path segment `[segStart, segEnd)` already ends with a common file extension. */
function segmentHasFileExtension(text: string, segStart: number, segEnd: number): boolean {
  let end = segEnd;
  while (end > segStart && (text[end - 1] === " " || text[end - 1] === "\t")) end -= 1;
  if (end - segStart < 3) return false;
  const windowStart = Math.max(segStart, end - 10);
  return /[^.\s\\]\.[A-Za-z0-9]{1,8}$/.test(text.slice(windowStart, end));
}

/** Hard stop characters for extended-namespace scanning (excluding `;`/`!`, handled separately). */
function isExtendedHardStop(text: string, i: number, jsonEscaped: boolean): boolean {
  const ch = text[i];
  if (ch === undefined) return true;
  const code = ch.charCodeAt(0);
  if (code < 0x20 || code === 0x7f) return true;
  if (ch === '"') {
    if (jsonEscaped && hasOddPrecedingBackslashes(text, i)) return false;
    return true;
  }
  if (ch === "`") return true;
  if (ch === "'" || ch === "\u2019") {
    // Apostrophe is a legal NTFS name character in extended namespaces ('Quoted', O'Brien).
    return false;
  }
  if (isFullwidthPunctuation(ch)) return true;
  if ("<>|".includes(ch)) return true; // NTFS-illegal
  // `{ } [ ]` are legal NTFS name characters: never stop.
  if (ch === ":") {
    const next = text[i + 1];
    if (next === undefined || next === " " || next === "\t" || next === "\n" || next === "\r") return true;
    if (isFullwidthPunctuation(next) || ")]}>'\"`".includes(next)) return true;
    return false;
  }
  return false;
}

/**
 * R98-r3 R2-S01: obvious English prose slash compounds that are not path continuations. Only
 * pure-letter exactly-two-segment slash expressions are checked; anything carrying path evidence
 * (dot/extension, digits, underscore, hyphen, backslash, punctuation, ...) never enters this set,
 * and ordinary extensionless relative paths such as `src/ui` or `name/file` are not listed.
 */
const OBVIOUS_PROSE_SLASH_PAIRS: ReadonlySet<string> = new Set([
  "and/or", "or/and", "he/she", "she/he", "him/her", "her/him", "his/her", "her/his",
  "himself/herself", "herself/himself", "him/herself", "her/himself",
  "yes/no", "no/yes", "true/false", "false/true", "either/or", "neither/nor", "nor/neither",
  "and/nor", "or/nor", "pro/con", "con/pro", "for/against", "against/for",
  "win/lose", "lose/win", "win/win", "lose/lose", "more/less", "less/more", "good/bad", "bad/good",
  "before/after", "after/before", "now/then", "then/now", "here/there", "there/here",
]);

/**
 * Inspect the whitespace-delimited continuation token starting at `tokenStart`. Return true only
 * when the ENTIRE pure-letter slash expression is exactly TWO segments and that exact pair is in
 * the prose table (`and/or`, `he/she`, `yes/no`, optional trailing sentence punctuation/case).
 * R98-r4 R3-S01: three or more segments (`and/or/secret`, `he/she/data`, ...) are path-like and
 * return false so they continue masking. A dotted name (`and/or.txt`), underscore/number suffix
 * or any non pure-letter segment also returns false so real path continuations stay masked.
 */
function isObviousProseSlashExpression(text: string, tokenStart: number): boolean {
  const n = text.length;
  let end = tokenStart;
  while (end < n) {
    const ch = text[end]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || isFullwidthPunctuation(ch) || ",;!?()[]{}<>\"`|".includes(ch)) break;
    end += 1;
  }
  const normalized = text.slice(tokenStart, end).replace(/[.,;:!?]+$/g, "").toLowerCase();
  if (!/^[a-z]+(?:\/[a-z]+)+$/.test(normalized)) return false;
  const parts = normalized.split("/");
  return parts.length === 2 && OBVIOUS_PROSE_SLASH_PAIRS.has(parts[0]! + "/" + parts[1]!);
}

/**
 * R11 (R10-必修-1 + R10-可选-2): decide whether a `;`/`!` run `[semiPos, runEnd)` inside an
 * extended-namespace path continues as part of the same path/filename:
 *   - immediately followed by a non-whitespace, non-stop char (`a;b`, `a!b`) -> continue;
 *   - followed by horizontal whitespace (` ` / `\t`): skip whitespace to `k`, reject line-end /
 *     hard stops / `;`/`!` / URL schemes / errno codes / new absolute path starts; then:
 *       * if the current segment `[segStart, semiPos)` already carries a file extension
 *         (`secret.txt`), STOP unless an immediate same-path backslash continuation follows
 *         (`dir.v2; name\file.txt` or `dir.v2; name/file.txt`, checked O(1) via `getSamePathSeparator`);
 *       * if the current segment has NO file extension (`dir`, `report`, `secret`), CONTINUE
 *         (`dir; name\file.txt`, `report; final`, `report! final`, `secret; 1.txt`).
 * O(1) per `;`/`!` run (lazy O(n) table only when an extension-bearing segment hits `;`/`!` + space).
 */
function extendedContinuesAfterSemiBang(
  text: string,
  semiPos: number,
  runEnd: number,
  segStart: number,
  jsonEscaped: boolean,
  getSamePathSeparator: () => Int32Array,
): boolean {
  const n = text.length;
  if (runEnd >= n) return false;
  const next = text[runEnd]!;
  if (next === "\n" || next === "\r") return false;
  if (next !== " " && next !== "\t") {
    return !isExtendedHardStop(text, runEnd, jsonEscaped);
  }
  let k = runEnd;
  while (k < n && (text[k] === " " || text[k] === "\t")) k += 1;
  if (k >= n) return false;
  const nx = text[k]!;
  if (nx === "\n" || nx === "\r" || nx === ";" || nx === "!") return false;
  if (isExtendedHardStop(text, k, jsonEscaped)) return false;
  if (isUrlSchemeAt(text, k)) return false;
  if ((nx === "E" || nx === "U") && /^(?:E[A-Z]{2,}|UNKNOWN):/.test(text.slice(k, k + 16))) return false;
  if (isNewAbsolutePathStartAt(text, k, jsonEscaped)) return false;
  if (segmentHasFileExtension(text, segStart, semiPos)) {
    const ref = getSamePathSeparator()[k]!;
    if (ref > 0) return true; // legacy backslash separator: always continues
    if (ref < 0) {
      // R2-S01: keep genuine forward-slash path continuations but do not swallow obvious prose.
      return !isObviousProseSlashExpression(text, k);
    }
    return false;
  }
  return true;
}

/**
 * R8/R9/R11 extended-length/device namespace consumption. `contentStart` points just after the
 * namespace opener (`\\?\` native or `\\\\?\\` JSON-escaped), or at the drive letter for a native
 * `\\?\C:\...` split tail (R11). `Volume{GUID}` skips through its closing brace first (unclosed
 * fails closed to line end). NTFS-legal `{ } [ ] '` never stop; `;`/`!` runs are consumed in O(n)
 * via `extendedContinuesAfterSemiBang`, preserving greedy whitespace / URL / errno / sentence boundaries.
 */
function scanExtendedNamespaceEnd(
  text: string,
  contentStart: number,
  nextUnescapedClose: Int32Array | null,
  jsonEscaped: boolean,
  getSamePathSeparator: () => Int32Array,
): number {
  const n = text.length;
  let i = contentStart;
  let lastSepPos = contentStart - 1;
  if (contentStart < n && text.slice(contentStart, contentStart + 7).toLowerCase() === "volume{") {
    let close = contentStart + 7;
    while (close < n && text[close] !== "}" && text[close] !== "\n" && text[close] !== "\r") close += 1;
    if (close < n && text[close] === "}") {
      i = close + 1;
    } else {
      let lineEnd = contentStart;
      while (lineEnd < n && text[lineEnd] !== "\n" && text[lineEnd] !== "\r") lineEnd += 1;
      return lineEnd;
    }
  }
  while (i < n) {
    const ch = text[i]!;
    if (ch === " " || ch === "\t") {
      let k = i;
      while (k < n && (text[k] === " " || text[k] === "\t")) k += 1;
      if (k >= n) break;
      const nx = text[k]!;
      if (nx === "\n" || nx === "\r") break;
      if (nx === ":" || nx === ";") break; // sentence separator after a space
      if ((nx === "E" || nx === "U") && /^(?:E[A-Z]{2,}|UNKNOWN):/.test(text.slice(k, k + 16))) break;
      if (nx === "!") {
        let runEnd = k + 1;
        while (runEnd < n && (text[runEnd] === ";" || text[runEnd] === "!")) runEnd += 1;
    if (extendedContinuesAfterSemiBang(text, i, runEnd, lastSepPos + 1, jsonEscaped, getSamePathSeparator)) {
          i = runEnd;
          continue;
        }
        break;
      }
      if (isExtendedHardStop(text, k, jsonEscaped)) break;
      if (isUrlSchemeAt(text, k)) break;
      const code = nx.charCodeAt(0);
      if (code < 0x20 || code === 0x7f) break;
      i = k;
      continue;
    }
    if (ch === ";" || ch === "!") {
      let runEnd = i + 1;
      while (runEnd < n && (text[runEnd] === ";" || text[runEnd] === "!")) runEnd += 1;
    if (extendedContinuesAfterSemiBang(text, i, runEnd, lastSepPos + 1, jsonEscaped, getSamePathSeparator)) {
        i = runEnd;
        continue;
      }
      break;
    }
    if (ch === "[" && i > contentStart && text[i - 1] === "@") {
      const close = nextUnescapedClose !== null ? nextUnescapedClose[i]! : -1;
      if (close > i) {
        i = close + 1;
        continue;
      }
      let lineEnd = i + 1;
      while (lineEnd < n && text[lineEnd] !== "\n" && text[lineEnd] !== "\r") lineEnd += 1;
      i = lineEnd;
      break;
    }
    if (isExtendedHardStop(text, i, jsonEscaped)) break;
    if (ch === "\\") lastSepPos = i;
    i += 1;
  }
  return i;
}

/* ------------------------------------------------------------------ */
/* domain-literal interior guard (path stage must not preempt "@[...]") */
/* ------------------------------------------------------------------ */

/**
 * Mark every position that lies STRICTLY INSIDE a legal "@[...]" e-mail domain literal on its
 * physical line: from just after the "[" up to (but not including) the next UNESCAPED "]" — the
 * same backslash-parity close the e-mail stage uses — or to the physical line end when unclosed.
 * The path stage consults this to refuse starting ANY path kind inside such a literal, leaving the
 * intact lexeme for the e-mail stage to mask whole (R3-必修-1 / R4-必修-1).
 *
 * Iff guard (R4-修复引入-1): a literal interior is marked ONLY when the e-mail stage will actually
 * consume this "<local>@[...]" — i.e. the SAME left-local-part test as redactEmailsByBoundary yields
 * start >= 0: a non-empty, non-left-delimiter local part (or a quoted local part) immediately left of
 * the "@". A line-start "@[", or "@[" after whitespace / "(" / any other left delimiter, is NOT an
 * e-mail and is never protected, so a real UNC/path inside it stays maskable. For an "@[" the right
 * span always exists (close or line end) and no P2 allowlist applies, so "has a left local part" is
 * exactly the e-mail-consumption condition.
 *
 * Built once per path pass, lazily, only when protection is on and a path candidate exists; it reuses
 * the SAME lazy next-unescaped-close array as scanUnquotedEnd's literal absorption (buildNextUnescaped-
 * CloseBracket), then one line-end pass and a difference-array union of (possibly overlapping) literals.
 * Returns an all-zero array when no "@[" is present (nextClose === null). Strictly O(n).
 */
/**
 * Next UNESCAPED "]" at/after each position on the same physical line, or -1. A "]" preceded by an
 * odd-length backslash run is escaped quoted-pair content and never closes. Single O(n) parity +
 * backward pass; shared lazily by the domain-literal interior guard and scanUnquotedEnd absorption.
 */
function buildNextUnescapedCloseBracket(text: string): Int32Array {
  const n = text.length;
  const parityBefore = new Uint8Array(n);
  let parity = 0;
  for (let pos = 0; pos < n; pos += 1) {
    parityBefore[pos] = parity;
    if (text.charCodeAt(pos) === 92) parity ^= 1;
    else parity = 0;
  }
  const nextClose = new Int32Array(n);
  nextClose.fill(-1);
  let close = -1;
  for (let pos = n - 1; pos >= 0; pos -= 1) {
    const code = text.charCodeAt(pos);
    if (isPhysicalLineBreakCode(code)) close = -1;
    else if (code === 93 && parityBefore[pos] === 0) close = pos;
    nextClose[pos] = close;
  }
  return nextClose;
}

function buildDomainLiteralInterior(text: string, nextClose: Int32Array | null): Uint8Array {
  const n = text.length;
  const interior = new Uint8Array(n);
  if (nextClose === null) return interior; // no "@[" present

  // Exclusive physical line end at/after pos.
  const lineEnd = new Int32Array(n);
  let end = n;
  for (let pos = n - 1; pos >= 0; pos -= 1) {
    const code = text.charCodeAt(pos);
    if (isPhysicalLineBreakCode(code)) {
      end = pos;
      lineEnd[pos] = pos;
    } else {
      lineEnd[pos] = end;
    }
  }

  // Union of literal interiors via a difference array.
  const diff = new Int32Array(n + 1);
  let at = text.indexOf("@[");
  while (at >= 0) {
    // Condition B: reuse the e-mail stage's left-local-part decision. start >= 0 iff at > 0 and the
    // char left of "@" is a double quote (quoted local part) or a non-left-delimiter. Otherwise the
    // e-mail stage produces no span here and the interior must NOT be protected.
    const hasLocalPart = at > 0 && (text[at - 1] === '"' || !isEmailLeftBreak(text[at - 1]!));
    if (hasLocalPart) {
      const contentStart = at + 2;
      if (contentStart < n) {
        const closeBracket = nextClose[contentStart]!;
        const stop = closeBracket >= 0 ? closeBracket : lineEnd[contentStart]!;
        if (stop > contentStart) {
          diff[contentStart] = diff[contentStart]! + 1;
          diff[stop] = diff[stop]! - 1;
        }
      }
    }
    at = text.indexOf("@[", at + 1);
  }
  let covered = 0;
  for (let pos = 0; pos < n; pos += 1) {
    covered += diff[pos]!;
    if (covered > 0) interior[pos] = 1;
  }
  return interior;
}

/* ------------------------------------------------------------------ */
/* home-class classification                                           */
/* ------------------------------------------------------------------ */

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

/**
 * Canonical forward-slash form used for home classification. JSON text carries Windows separators
 * as doubled backslashes, so after slash normalization a drive path reads `C://Users//Alice` and
 * a UNC path reads `////server//share`. Collapse those doubled runs (preserving a leading UNC
 * `//`) so both homeDirs matching and the generic home-shape checks see the raw-path shape.
 */
function canonicalizeHomeSlashes(value: string): string {
  if (/^[A-Za-z]:\//.test(value)) {
    return value.slice(0, 2) + "/" + value.slice(2).replace(/^\/+/, "").replace(/\/{2,}/g, "/");
  }
  if (value.startsWith("//")) {
    return "//" + value.slice(2).replace(/^\/+/, "").replace(/\/{2,}/g, "/");
  }
  return value.replace(/\/{2,}/g, "/");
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
  const stripped = stripFileUrl(normalized);
  const candidateRaw = canonicalizeHomeSlashes(stripped);
  const candidateDecoded = canonicalizeHomeSlashes(normalizeSlashes(safeDecodeUri(stripped)));
  if (homeDirs && homeDirs.length > 0) {
    for (const rawHome of homeDirs) {
      if (typeof rawHome !== "string") continue;
      const home = canonicalizeHomeSlashes(normalizeSlashes(rawHome).replace(/\/+$/, ""));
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
  // The unstripped canonical form keeps `file:/home/<name>` / `file:///C:/Users/<name>` classifiable
  // (the `file:` prefix is not a drive and is not stripped for the generic shape check).
  for (const candidate of [canonicalizeHomeSlashes(normalized), candidateRaw, candidateDecoded]) {
    if (/\/(?:Users|home)\/[^/]+(?:\/|$)/.test(candidate)) return true;
    if (/\/(?:Users|home)\/[^/]+\//i.test(candidate)) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* redactPaths                                                         */
/* ------------------------------------------------------------------ */

const NO_AUTHORITY_PLACEHOLDERS: readonly string[] = [];

/**
 * Redact absolute path spans from free-form text. Pure, idempotent, linear: closing-quote
 * candidates are indexed once per quote kind, lazily, on the first quoted path start.
 * The public helper has no configured network placeholders, so URL `>/absolute-path` text is
 * always masked here. The full funnel passes its active validated network placeholders to the
 * internal variant for the narrow authority-position exemption.
 */
export function redactPaths(text: string, options: RedactPathsOptions = {}): string {
  // Standalone path helper has NO e-mail stage: never protect domain-literal interiors, so every real
  // path (even inside a non-e-mail "@[...]" shell) is still masked. Condition A.
  return redactPathsWithAuthorityPlaceholders(text, { ...options, preserveEmailDomainLiterals: false }, NO_AUTHORITY_PLACEHOLDERS);
}

function redactPathsWithAuthorityPlaceholders(
  text: string,
  options: RedactPathsOptions,
  authorityPlaceholders: readonly string[],
): string {
  if (typeof text !== "string" || text.length === 0) return text;
  const mode: RedactPathsMode = options.mode === "home" ? "home" : "all";
  const placeholder = options.placeholder ?? DEFAULT_PATH_PLACEHOLDER;
  const homePlaceholder = options.homePlaceholder ?? DEFAULT_HOME_PLACEHOLDER;
  const homeDirs = options.homeDirs;
  const preserveEmailDomainLiterals = options.preserveEmailDomainLiterals === true;
  const n = text.length;
  let out = "";
  let i = 0;
  let doubleClosingQuotes: Int32Array | null = null;
  let singleClosingQuotes: Int32Array | null = null;
  // R10/R11/R12 lazy O(n) helper tables:
  //   - nextOddQuoteOnLine: native unquoted embedded-escape pairing;
  //   - nextSamePathSeparatorNative / Json: `;`/`!` continuation after an extension segment (`/` or `\`).
  let nextOddQuoteOnLine: Int32Array | null = null;
  let nextOddQuoteBuilt = false;
  let nextSamePathSeparatorNative: Int32Array | null = null;
  let nextSamePathSeparatorJson: Int32Array | null = null;
  let domainLiteralInterior: Uint8Array | null = null;
  // ONE lazy next-unescaped-close array shared by the interior guard and scanUnquotedEnd's literal
  // absorption. Built at most once per path pass, only when the text actually contains "@[" (O(n)).
  let domainLiteralClose: Int32Array | null = null;
  let domainLiteralCloseBuilt = false;
  const literalClose = (): Int32Array | null => {
    if (!domainLiteralCloseBuilt) {
      domainLiteralCloseBuilt = true;
      if (text.indexOf("@[") >= 0) domainLiteralClose = buildNextUnescapedCloseBracket(text);
    }
    return domainLiteralClose;
  };
  const samePathSeparatorNative = (): Int32Array => {
    if (nextSamePathSeparatorNative === null) {
      nextSamePathSeparatorNative = buildNextSamePathSeparatorOnLine(text, false);
    }
    return nextSamePathSeparatorNative;
  };
  const samePathSeparatorJson = (): Int32Array => {
    if (nextSamePathSeparatorJson === null) {
      nextSamePathSeparatorJson = buildNextSamePathSeparatorOnLine(text, true);
    }
    return nextSamePathSeparatorJson;
  };
  const oddQuoteOnLine = (): Int32Array => {
    if (!nextOddQuoteBuilt) {
      nextOddQuoteBuilt = true;
      nextOddQuoteOnLine = buildNextOddQuoteOnLine(text);
    }
    return nextOddQuoteOnLine!;
  };
  while (i < n) {
    const kind = detectPathStart(text, i, authorityPlaceholders);
    if (kind === null) {
      out += text[i];
      i += 1;
      continue;
    }
    // R3-必修-1 / R4-必修-1 / R4-修复引入-1: when the full funnel's e-mail stage will consume a legal
    // "<local>@[...]" whole, NO path kind (unc / drive / forward-unc / posix / tilde / file) may preempt
    // it. The interior guard is iff with e-mail consumption (a valid non-empty left local part), so a
    // non-e-mail "@[...]" shell never freezes a real path. Leave the intact lexeme for the e-mail stage.
    if (preserveEmailDomainLiterals) {
      if (domainLiteralInterior === null) domainLiteralInterior = buildDomainLiteralInterior(text, literalClose());
      if (domainLiteralInterior[i] === 1) {
        out += text[i];
        i += 1;
        continue;
      }
    }
    const openingQuote = i > 0 ? text[i - 1] : "";
    // R98 R3: at depth >= 2 the opening quote of the inner JSON string is itself escaped in the
    // outer string (`\"C:\\\\…`); it is structure of the surrounding serialization, not a native
    // quote delimiting this path. Only an even-backslash (normally plain) `"` opens a quoted span.
    // The odd run before that opening quote carries the container depth: 1 backslash = two JSON
    // layers (W=4), 3 = three layers (W=8), i.e. q = W/2 - 1. Forward-slash POSIX/tilde paths in
    // nested JSON have no backslash separators of their own, so this context supplies the depth
    // needed to stop before the structural escaped closing quote.
    let openingEscapeRun = 0;
    if (openingQuote === '"') {
      let p = i - 2;
      while (p >= 0 && text.charCodeAt(p) === 92) {
        openingEscapeRun += 1;
        p -= 1;
      }
    }
    let containerWidth = 0;
    if (openingEscapeRun > 0 && openingEscapeRun % 2 === 1) {
      const candidate = 2 * (openingEscapeRun + 1);
      if (isPowerOfTwoWidth(candidate) && openingEscapeRun === candidate / 2 - 1) containerWidth = candidate;
    }
    const quoted = openingQuote === "'" || (openingQuote === '"' && containerWidth === 0);
    // R10/R98 R3: jsonEscaped drives the unquoted `\"`/`'`-as-content rules. Depth 1 is width 2
    // (`X:\\…`, UNC `\\\\…`, or `\/` escaped-slash forms); depth d >= 2 is width 2^d from the
    // separator run (`X:\\\\…` width 4, UNC eight leading backslashes width 4, ...).
    let jsonEscaped = false;
    let serializedWidth = 2;
    if (kind === "drive") {
      const width = serializedDriveWidthAt(text, i);
      if (width >= 2) {
        jsonEscaped = true;
        serializedWidth = width;
      }
    } else if (kind === "unc") {
      const leadingRun = backslashRunLength(text, i);
      if (leadingRun >= 4) {
        jsonEscaped = true;
        serializedWidth = leadingRun / 2;
      }
    } else if (kind === "posix" && text[i] === "\\") {
      // R98-r2 R-02: escaped-slash depth from the run width r before `/` (1 -> width2,
      // 2 -> width4, 4 -> width8, 8 -> width16, ...). Non-power widths still mask as escaped
      // slash paths but get the plain depth-1 quote rules.
      const escapedRun = backslashRunLength(text, i);
      if (text[i + escapedRun] === "/") {
        jsonEscaped = true;
        serializedWidth = isPowerOfTwoWidth(escapedRun) ? Math.max(2, 2 * escapedRun) : 2;
      }
    }
    if (containerWidth >= 4) {
      jsonEscaped = true;
      if (containerWidth > serializedWidth) serializedWidth = containerWidth;
    }
    const samePathSeparator = jsonEscaped ? samePathSeparatorJson : samePathSeparatorNative;
    let end = -1;
    if (quoted) {
      if (openingQuote === '"') {
        if (doubleClosingQuotes === null) doubleClosingQuotes = buildClosingQuoteIndex(text, '"');
        end = doubleClosingQuotes[i]!;
      } else {
        if (singleClosingQuotes === null) singleClosingQuotes = buildClosingQuoteIndex(text, "'");
        end = singleClosingQuotes[i]!;
      }
    }
    if (end <= i) {
      // R8/R11: native `\\?\...` / `\\.\...` and JSON-escaped `\\\\?\\...` namespaces. Native
      // `\\?\C:\...` keeps its legacy `\\` + `?\` split masking (win-extended vector + R4 compat),
      // and the immediately following drive segment scans via `scanExtendedNamespaceEnd` (R11).
      const jsonExtendedDevice = kind === "unc" && text[i] === "\\" && text[i + 1] === "\\" && text[i + 2] === "\\" && text[i + 3] === "\\" && text[i + 4] === "?" && text[i + 5] === "\\" && text[i + 6] === "\\";
      const nativeExtendedDevice = kind === "unc" && text[i] === "\\" && text[i + 1] === "\\" && (text[i + 2] === "?" || text[i + 2] === ".") && text[i + 3] === "\\";
      const nativeExtendedDriveCompat = nativeExtendedDevice && text[i + 2] === "?" && /^[A-Za-z]:[\\/]/.test(text.slice(i + 4, i + 7));
      const nativeExtendedDriveTail = kind === "drive" && !jsonEscaped && i >= 4 && text.slice(i - 4, i) === "\\\\?\\";
      // Raw bracketed host opens at i+2; a JSON-escaped bracketed host has four backslashes and
      // opens at i+4 (`\\\\[fe80::1]\\\\share`). Both are consumed whole, then the tail is scanned
      // from directly after the closing bracket.
      const escapedBracketHost = text[i + 2] === "\\" && text.startsWith("\\\\\\\\", i) && text[i + 4] === "[";
      if (jsonExtendedDevice) {
        end = scanExtendedNamespaceEnd(text, i + 7, literalClose(), true, samePathSeparatorJson);
      } else if (nativeExtendedDevice && !nativeExtendedDriveCompat) {
        end = scanExtendedNamespaceEnd(text, i + 4, literalClose(), false, samePathSeparatorNative);
      } else if (nativeExtendedDriveTail) {
        end = scanExtendedNamespaceEnd(text, i, literalClose(), false, samePathSeparatorNative);
      } else if (kind === "unc" && (text[i + 2] === "[" || escapedBracketHost)) {
        // R3-必修-2: a bracketed IPv6 UNC host must be consumed WHOLE. isWindowsUncStart already
        // validated a non-empty "[...]" host (no backslash/whitespace inside) followed by "\share".
        // Consume the paired bracket host, then continue the ordinary unquoted scan over the share
        // tail, instead of stopping at "[" and masking only the two leading backslashes.
        let j = text[i + 2] === "[" ? i + 3 : i + 5;
        while (j < n && text[j] !== "]") j += 1;
        end = j < n
          ? scanUnquotedEnd(text, j + 1, literalClose(), jsonEscaped, jsonEscaped ? null : oddQuoteOnLine(), samePathSeparator, serializedWidth)
          : scanUnquotedEnd(text, i, literalClose(), jsonEscaped, jsonEscaped ? null : oddQuoteOnLine(), samePathSeparator, serializedWidth);
      } else {
        // Native `\\?\C:\...` deliberately keeps its legacy split via the `?` hard stop.
        end = scanUnquotedEnd(text, i, literalClose(), jsonEscaped, jsonEscaped ? null : oddQuoteOnLine(), samePathSeparator, serializedWidth, !nativeExtendedDriveCompat);
      }
    }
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
// R141-r11 O(n) fast path: every key accepted by isSensitiveKeyName contains at least one of these
// stems (all `*key` names / phrases contain "key"; the remaining sensitive words are listed).
// Texts without any stem (e.g. thousands of already-masked short credential URLs) cannot contain a
// sensitive assignment, so the token-by-token semantic classifier is skipped entirely. This is a
// pure prefilter: a hit falls through to the unchanged authoritative scan below.
const SENSITIVE_KEY_HINT_RE = /key|token|secret|pass(?:word|wd|phrase)?|pwd|authorization|cookie|credential/i;

function redactKeyValuePairs(text: string, credentialPlaceholder: string): string {
  if (!SENSITIVE_KEY_HINT_RE.test(text)) return text;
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

const LONG_RUN_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/_=-";

/** Character class of LONG_SECRET_RUN_RE: a "long token" run in the heuristics. */
function isLongRunCharacter(ch: string | undefined): boolean {
  return ch !== undefined && ch !== "" && LONG_RUN_CHARACTERS.includes(ch);
}

/**
 * A network placeholder is opaque only when BOTH edges are outside the LONG_SECRET_RUN_RE
 * class: `<IP>`, `<INTERNAL_HOST>`, `[ip-redacted]`, `<ip>` are genuinely self-delimiting and
 * cannot be part of a token run on either side. Only these validated placeholders are parked
 * behind private-use markers at stage 5. Placeholders that begin/end with run characters
 * (all-run `ip`, or mixed `ip.redacted`) are emitted literally as inert text and never
 * substituted into source; stage 5 does not rewrite them. This keeps raw passwords/tokens/paths
 * untouched while still allowing validated short lexical placeholders such as `ip`.
 */
function isOpaqueNetworkPlaceholder(placeholder: string): boolean {
  if (placeholder.length === 0) return false;
  return !isLongRunCharacter(placeholder[0]) && !isLongRunCharacter(placeholder[placeholder.length - 1]);
}

/**
 * URL userinfo redaction WITHOUT a backtracking regex: a bounded scheme
 * (`[a-z][a-z0-9+.-]{0,15}://`) cannot scan an unbounded token run when no `://` follows, and
 * the authority tail is a simple character class. Linear on adversarial input.
 *
 * R141-r11: the former URL query regex (scheme prefix, greedy `[^\s?]+`, `\?`, then `[^\s#]*`,
 * global /i) was quadratic on minified JSON arrays of short credential URLs: for every scheme in a whitespace-free
 * token its greedy `[^\s?]+` scanned to the end of the whole array looking for a `?`, so 3,000
 * URLs (117 KB, no query at all) took ~2.6 s per structured pass. `redactUrlQueriesLinear` is the
 * exact replacement with one monotonic forward scan: a scheme candidate that finds no `?` before
 * whitespace proves the rest of that token has none and jumps straight to the token end; a match
 * consumes its whole query (`[^\s#]*`) before continuing. Every character is visited O(1) times.
 */
function isUrlQueryWhitespaceAt(text: string, pos: number): boolean {
  const code = text.charCodeAt(pos);
  if (code <= 0x20) return code === 32 || (code >= 9 && code <= 13);
  if (code < 0x7f) return false;
  return /\s/u.test(text[pos]!);
}

/** True iff some suffix of text[colon-16, colon) matches `[a-z][a-z0-9+.-]{0,15}` (ASCII, /i). */
function hasUrlSchemeBeforeColon(text: string, colon: number): boolean {
  let start = colon;
  let steps = 0;
  let hasLetter = false;
  while (start > 0 && steps < 16) {
    const code = text.charCodeAt(start - 1);
    const isLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    const isSchemeChar = isLetter || (code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46;
    if (!isSchemeChar) break;
    if (isLetter) hasLetter = true;
    start -= 1;
    steps += 1;
  }
  return hasLetter;
}

/**
 * Linear equivalent of replacing the former global /i regex (scheme prefix, greedy `[^\s?]+`,
 * `\?`, then `[^\s#]*`) with
 * `$1?<credentialPlaceholder>`: the scheme prefix and the first `?` stay verbatim, the query run up
 * to the next whitespace / `#` (or EOF) becomes the placeholder. A zero-length query is still a
 * match (`https://h/p?` -> `https://h/p?[REDACTED]`); `scheme://?q` has no base character and is
 * not a match at that scheme.
 */
function redactUrlQueriesLinear(text: string, credentialPlaceholder: string): string {
  if (text.indexOf("://") < 0 || text.indexOf("?") < 0) return text;
  const n = text.length;
  let out = "";
  let last = 0;
  let search = 0;
  while (search < n) {
    const colon = text.indexOf("://", search);
    if (colon < 0) break;
    if (!hasUrlSchemeBeforeColon(text, colon)) {
      search = colon + 1;
      continue;
    }
    // First `?` of the non-whitespace run after `scheme://` (base cannot contain `?`).
    let j = colon + 3;
    while (j < n) {
      const code = text.charCodeAt(j);
      if (code === 63 || isUrlQueryWhitespaceAt(text, j)) break;
      j += 1;
    }
    if (j >= n || text.charCodeAt(j) !== 63) {
      // No `?` anywhere in the remainder of this whitespace-delimited token: no later scheme
      // occurrence inside it can match either, so skip the whole token in one step.
      search = j;
      continue;
    }
    if (j === colon + 3) {
      // `scheme://?...`: `[^\s?]+` requires at least one base character.
      search = colon + 1;
      continue;
    }
    let e = j + 1;
    while (e < n) {
      const code = text.charCodeAt(e);
      if (code === 35 || isUrlQueryWhitespaceAt(text, e)) break;
      e += 1;
    }
    out += text.slice(last, j + 1) + credentialPlaceholder;
    last = e;
    search = e;
  }
  return last === 0 ? text : out + text.slice(last);
}

/** Character class of the literal `scheme://userinfo@` rule: not `\s / ? # @ " ' < > { } ` , ;`. */
function isLiteralUrlUserinfoCharAt(text: string, pos: number): boolean {
  const code = text.charCodeAt(pos);
  if (code <= 0x20) return !(code === 32 || (code >= 9 && code <= 13));
  if (code >= 0x7f) return code === 0x7f || !/\s/u.test(text[pos]!);
  if (code === 47 || code === 63 || code === 35 || code === 64 || code === 34 || code === 39) return false;
  if (code === 60 || code === 62 || code === 123 || code === 125 || code === 96 || code === 44 || code === 59) return false;
  return true;
}

/**
 * R141-r11: linear equivalent of the former global /i regex
 * `/([a-z][a-z0-9+.-]{0,15}:\/\/)[^\s\/?#@"'<>{}`,;]+@/` replaced by `$1<cred><atSeparator>`.
 * That regex was already linear but ran a generic backtracking engine over every byte of large
 * already-masked JSON arrays twice (credentials placeholders contain no literal `@` in the full
 * funnel). This scanner touches each byte O(1) times: at a valid scheme `://`, consume the allowed
 * userinfo run; if it ends in `@` after at least one character, emit the canonical mask, otherwise
 * resume at the next `://` (exactly like the regex engine advancing its start).
 */
function redactLiteralUrlUserinfo(text: string, credentialPlaceholder: string, atSeparator: string): string {
  if (text.indexOf("://") < 0 || text.indexOf("@") < 0) return text;
  const n = text.length;
  let out = "";
  let last = 0;
  let search = 0;
  while (search < n) {
    const colon = text.indexOf("://", search);
    if (colon < 0) break;
    if (!hasUrlSchemeBeforeColon(text, colon)) {
      search = colon + 1;
      continue;
    }
    let p = colon + 3;
    while (p < n && isLiteralUrlUserinfoCharAt(text, p)) p += 1;
    if (p > colon + 3 && p < n && text.charCodeAt(p) === 64) {
      out += text.slice(last, colon + 3) + credentialPlaceholder + atSeparator;
      last = p + 1;
      search = p + 1;
    } else {
      search = colon + 1;
    }
  }
  return last === 0 ? text : out + text.slice(last);
}

/**
 * R98-r2 D3 (240-G2): WHATWG URL preprocessing for special schemes. The URL parser removes all
 * ASCII tab/LF/CR bytes from the input and treats http/https/ws/wss/ftp/file as special schemes
 * where the authority begins after the colon and ANY number (including zero) of `/` or `\`
 * separators. The legacy URL_USERINFO_RE above only sees literal `://` and excludes whitespace,
 * so `https://user<TAB>:pass@host`, `https:user:pass@host`, `https:/...`, `https:\\...` fell
 * through to the e-mail stage, which masked only the password segment and leaked the username.
 *
 * This scanner recognizes the complete userinfo (username-only token or user:password) up to the
 * last literal `@` of the authority and replaces everything from the scheme through that `@`
 * with the canonical safe shape `scheme://<credentialPlaceholder><atSeparator>`. Ignored bytes
 * are dropped inside the matched span. `colonToken` lets the full funnel park the file scheme's
 * colon on a private-use guard until after the path stage (so a masked `file://…@host` URL is
 * not mistaken for a filesystem path); legacy credentials-only callers pass ":".
 */
const WHATWG_SPECIAL_URL_SCHEMES: ReadonlySet<string> = new Set(["http", "https", "ws", "wss", "ftp", "file"]);

function isWhatwgIgnoredByteCode(code: number): boolean {
  return code === 9 || code === 10 || code === 13;
}

function isAsciiAlphaCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isUrlSchemeCode(code: number, first: boolean): boolean {
  if (isAsciiAlphaCode(code)) return true;
  if (first) return false;
  return isAsciiDigitCode(code) || code === 43 || code === 45 || code === 46; // + - .
}

interface BracketedHostShape {
  bracketed: boolean;
  validIpv6: boolean;
  hasIgnored: boolean;
}

function parseIpv6SideUnits(side: string, allowIpv4Tail: boolean): number {
  if (side === "") return 0;
  const parts = side.split(":");
  let units = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part === "") return -1;
    if (i === parts.length - 1 && allowIpv4Tail && part.includes(".")) {
      const octets = part.split(".");
      if (octets.length !== 4) return -1;
      for (const octet of octets) {
        if (!/^[0-9]{1,3}$/.test(octet) || Number(octet) > 255) return -1;
      }
      units += 2;
    } else {
      if (!/^[0-9A-Fa-f]{1,4}$/.test(part)) return -1;
      units += 1;
    }
  }
  return units;
}

/** WHATWG bracketed IPv6 literal body (no brackets/zones); compressed `::` compresses >=1 group. */
function isValidIpv6LiteralBody(body: string): boolean {
  if (body.length === 0) return false;
  const compressed = body.indexOf("::");
  if (compressed >= 0) {
    if (body.indexOf("::", compressed + 2) >= 0) return false;
    const left = body.slice(0, compressed);
    const right = body.slice(compressed + 2);
    const leftUnits = left === "" ? 0 : parseIpv6SideUnits(left, false);
    const rightUnits = right === "" ? 0 : parseIpv6SideUnits(right, true);
    return leftUnits >= 0 && rightUnits >= 0 && leftUnits + rightUnits < 8;
  }
  return parseIpv6SideUnits(body, true) === 8;
}

/**
 * Inspect the host immediately after the last authority '@' (skipping WHATWG ignored bytes).
 * Only a closed, grammatically valid bracketed IPv6 literal is treated as the R2-02 credential
 * shape; unclosed/invalid bracketed domain-literal-like tokens keep the legacy e-mail/path rules.
 * The probe is bounded (max valid IPv6 text is far below this cap) so it is O(1) per masked URL.
 */
function bracketedHostAfterAt(text: string, lastAt: number): BracketedHostShape {
  const n = text.length;
  let open = lastAt + 1;
  let hasIgnored = false;
  while (open < n && isWhatwgIgnoredByteCode(text.charCodeAt(open))) {
    hasIgnored = true;
    open += 1;
  }
  if (open >= n || text.charCodeAt(open) !== 91) return { bracketed: false, validIpv6: false, hasIgnored };
  const limit = Math.min(n, open + 1 + 256);
  let body = "";
  let closed = false;
  for (let p = open + 1; p < limit; p += 1) {
    const c = text.charCodeAt(p);
    if (isWhatwgIgnoredByteCode(c)) {
      hasIgnored = true;
      continue;
    }
    if (c === 93) {
      closed = true;
      break;
    }
    body += text[p]!;
  }
  return { bracketed: true, validIpv6: closed && isValidIpv6LiteralBody(body), hasIgnored };
}

/* ------------------------------------------------------------------ */
/* R141 (SH-242A4-01): disruptive URL userinfo recovery               */
/* ------------------------------------------------------------------ */

/**
 * R141 linear recovery for credential URLs whose password contains characters that the strict
 * WHATWG authority scan must stop at: raw spaces, `?`, `#`, `/`, `\`, quotes, `<`, etc., plus
 * the transport schemes (`ssh`, `git`, `git+ssh`, `ssh+git`) the legacy literal-`://` rule never
 * covered. The reference implementation is the fleet-root R100 scanner
 * (`agent-evolver/src/utils/secret-patterns.ts`): inside the password (after the first
 * userinfo `:`) a delimiter only continues the authority when a controlled same-line lookahead
 * proves a later valid `@host` exists; ordinary `host:port` prefixes are never reclassified as
 * credentials. The complete `scheme://user:password@` span is then replaced by the canonical
 * masked shape `scheme://<credentialPlaceholder><atSeparator>` (the same shape the existing
 * strict scanner emits), so the prefix can never survive into a later e-mail/query stage.
 *
 * Performance: every lookahead is cached per enclosing-container mode (<= 4n character visits),
 * the scheme walk is strictly monotonic, and host-token validation is bounded O(1). No regex
 * backtracking is involved; 100 KB adversarial floods stay linear.
 */
const RECOVERY_SPECIAL_URL_SCHEMES: ReadonlySet<string> = new Set(["http", "https", "ws", "wss", "ftp"]);
const RECOVERY_TRANSPORT_URL_SCHEMES: ReadonlySet<string> = new Set([
  "ssh", "git", "git+ssh", "ssh+git",
  "postgres", "postgresql", "mysql", "redis", "rediss",
  "mongodb", "mongodb+srv", "amqp", "amqps",
]);
const RECOVERY_URL_CONTROL_CHARS = /[\t\r\n]/g;
const RECOVERY_URL_TEXT_TERMINATOR = /[\s"<>\u2026]/;
const RECOVERY_HOSTLIKE_PREFIX_RE = /^(?:[A-Za-z0-9_](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?\.)+[A-Za-z0-9_](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?$/;
const RECOVERY_HOSTLIKE_PORT_PREFIX_RE = /^(?:[^@\s]+@)?(?:[A-Za-z0-9_](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?\.)+[A-Za-z0-9_](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?$/;
const RECOVERY_HOSTLIKE_IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const RECOVERY_HOSTLIKE_LABEL_RE = /^[A-Za-z0-9_](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?$/;
const RECOVERY_MAX_HOST_TOKEN_LENGTH = 1024;
const RECOVERY_MAX_LINE_CONTINUATION = 1024;

function isRecoveryHostLikeToken(host: string): boolean {
  const stripped = host.endsWith(".") ? host.slice(0, -1) : host;
  if (!stripped) return false;
  if (stripped.startsWith("[") && stripped.endsWith("]")) {
    return isValidIpv6LiteralBody(stripped.slice(1, -1));
  }
  if (stripped.toLowerCase() === "localhost") return true;
  if (RECOVERY_HOSTLIKE_IPV4_RE.test(stripped)) {
    return stripped.split(".").every((octet) => Number(octet) <= 255);
  }
  if (RECOVERY_HOSTLIKE_PREFIX_RE.test(stripped)) return true;
  return RECOVERY_HOSTLIKE_LABEL_RE.test(stripped) && /[A-Za-z]/.test(stripped);
}

function isRecoveryValidWhatwgPort(portStr: string): boolean {
  if (!/^\d+$/.test(portStr)) return false;
  const trimmed = portStr.replace(/^0+/, "");
  if (trimmed.length === 0) return true;
  if (trimmed.length > 5) return false;
  return Number(trimmed) <= 65535;
}

function isRecoveryHostPortAuthorityPrefix(compact: string): boolean {
  if (compact.startsWith("[")) {
    const close = compact.indexOf("]");
    if (close < 0) return false;
    const rest = compact.slice(close + 1);
    if (!rest.startsWith(":")) return false;
    const portStr = rest.slice(1);
    if (portStr.includes(":") || !isRecoveryValidWhatwgPort(portStr)) return false;
    return isRecoveryHostLikeToken(compact.slice(0, close + 1));
  }
  const colon = compact.indexOf(":");
  if (colon <= 0) return false;
  if (compact.indexOf(":", colon + 1) >= 0) return false;
  const portStr = compact.slice(colon + 1);
  if (!isRecoveryValidWhatwgPort(portStr)) return false;
  const hostPart = compact.slice(0, colon);
  const at = hostPart.indexOf("@");
  if (at >= 0) {
    if (hostPart.indexOf("@", at + 1) >= 0) return false;
    return isRecoveryHostLikeToken(hostPart.slice(at + 1));
  }
  return isRecoveryHostLikeToken(hostPart);
}

function isRecoveryHostPortProseFalsePositive(userinfoRaw: string, hostToken: string | null, afterHost: string): boolean {
  const tail = afterHost.replace(/^[\t\r\n]+/, "");
  const firstColon = userinfoRaw.indexOf(":");
  if (firstColon < 0) return false;
  const rawPrefix = userinfoRaw.slice(0, firstColon);
  const prefix = rawPrefix.replace(RECOVERY_URL_CONTROL_CHARS, "");
  if (!RECOVERY_HOSTLIKE_PREFIX_RE.test(prefix) && !RECOVERY_HOSTLIKE_PORT_PREFIX_RE.test(prefix)) return false;
  const postColon = userinfoRaw.slice(firstColon + 1);
  if (postColon.includes("@")) return false;
  const portMatch = /^(\d+)([\s\S]*)$/.exec(postColon);
  if (!portMatch) return false;
  if (!isRecoveryValidWhatwgPort(portMatch[1]!)) return false;
  let rest = portMatch[2]!;
  if (rest.length === 0) return false;
  // A host:port prefix followed by URL path/query/fragment/backslash (even when afterHost also
  // starts with '/') is an ordinary host:port URL, never a credential. This closes the r1
  // `afterHost` slash early-allow hole.
  if (/^[/?#\\"]/.test(rest)) return true;
  if (/^[,;.:]/.test(rest)) {
    const afterPunctuation = rest.slice(1);
    if (!/^[\t\r\n ]/.test(afterPunctuation)) return false;
    rest = afterPunctuation;
  }
  if (!/^[\t\r\n ]/.test(rest)) return false;
  const trimmed = rest.replace(/^[\t\r\n ]+/, "");
  if (trimmed.length === 0) return hostToken !== null;
  if (/[\t\r\n ]/.test(trimmed)) return true;
  const singleLabelAfterNewline = /[\r\n]/.test(rest) && hostToken !== null && !/[.:[\]]/.test(hostToken) && hostToken.toLowerCase() !== "localhost";
  if (singleLabelAfterNewline) return true;
  if (!/[\r\n]/.test(rest) && hostToken !== null) {
    const localOrIpHost = hostToken.toLowerCase() === "localhost" || hostToken.startsWith("[") || /^[0-9.]+$/.test(hostToken);
    if (!localOrIpHost) return true;
  }
  return false;
}

/**
 * Read + validate the raw host candidate after an `@`. Mirrors root R100's acceptance (IDN,
 * percent-encoded hosts, underscore hosts, bracketed IPv6 with optional RFC 6874 zone id) without
 * the WHATWG URL constructor, so the module remains dependency-free in every plugin runtime.
 */
function readRecoveryCredentialHostToken(text: string, start: number): string | null {
  const n = text.length;
  if (start >= n) return null;
  let token: string;
  if (text[start] === "[") {
    const close = text.indexOf("]", start + 1);
    if (close < 0) return null;
    token = text.slice(start, close + 1);
  } else {
    let i = start;
    while (i < n && !/[:/?#@\\\s"'<>()\[\]{},;\u2026]/.test(text[i]!)) i += 1;
    token = text.slice(start, i);
  }
  if (!token || token.length > RECOVERY_MAX_HOST_TOKEN_LENGTH) return null;
  if (token.startsWith("[")) {
    const body = token.slice(1, -1).replace(/(?:%25|%)[A-Za-z0-9._-]+$/, "");
    return isValidIpv6LiteralBody(body) ? token : null;
  }
  const maskedPercent = token.replace(/%[0-9A-Fa-f]{2}/g, "A");
  if (!/[A-Za-z0-9]|[^\x00-\x7F]/.test(maskedPercent)) return null;
  return token;
}

function canStartRecoveryCredentialHostCode(code: number): boolean {
  if (code <= 0x20 || code === 0x7f) return false;
  if (
    code === 58 || code === 47 || code === 63 || code === 35 || code === 64 || code === 92 ||
    code === 34 || code === 39 || code === 60 || code === 62 || code === 40 || code === 41 ||
    code === 93 || code === 123 || code === 125 || code === 44 || code === 59 || code === 0x2026
  ) {
    return false;
  }
  return true;
}

function isRecoveryFreshUrlSchemeAt(text: string, pos: number): boolean {
  const n = text.length;
  if (pos >= n || !isAsciiAlphaCode(text.charCodeAt(pos))) return false;
  const limit = Math.min(n, pos + 32);
  let i = pos + 1;
  while (i < limit && isUrlSchemeCode(text.charCodeAt(i), false)) i += 1;
  return i + 2 < n && text.charCodeAt(i) === 58 && text.charCodeAt(i + 1) === 47 && text.charCodeAt(i + 2) === 47;
}

/**
 * R141-r3: a fresh independent URL scheme is a hard boundary for the credential region. Recognizes
 * BOTH any `scheme://` and a KNOWN scheme followed by a colon with any WHATWG separator spelling
 * (`ftp:\\…`, `https:/…`, zero-separator `https:…`), so a second malformed URL in the same text is
 * never merged into the first credential. Whitespace before the scheme is skipped.
 */
function recoveryFreshSchemeBoundaryAt(text: string, pos: number): boolean {
  const n = text.length;
  let i = pos;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) { i += 1; continue; }
    break;
  }
  if (i >= n || !isAsciiAlphaCode(text.charCodeAt(i))) return false;
  if (isRecoveryFreshUrlSchemeAt(text, i)) return true;
  return lineStartsFreshKnownScheme(text, i);
}

function isRecoveryStructuralCloseAt(text: string, i: number): boolean {
  if (i + 1 >= text.length) return true;
  return /[\s,;}\]"']/.test(text[i + 1]!);
}

function isRecoveryJsonWhitespaceCode(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

function isRecoveryHexCode(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isRecoveryLogfmtIdentStartCode(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isRecoveryLogfmtIdentContCode(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 46 || c === 45;
}

function isRecoveryLogfmtIdentLeftBoundary(c: number): boolean {
  return c < 0 || c <= 0x20 || c === 44 || c === 59 || c === 40 || c === 91 || c === 123 || c === 124 || c === 58;
}

function isRecoveryJsonBlockFollower(text: string, idx: number): boolean {
  if (idx >= text.length) return true;
  const c = text.charCodeAt(idx);
  if (c <= 0x20 || c === 0x7f) return true;
  if (
    c === 44 || c === 59 || c === 58 || c === 46 || c === 41 || c === 93 || c === 125 ||
    c === 34 || c === 39 || c === 62 || c === 124 || c === 33 || c === 63
  ) {
    return true;
  }
  return c > 0x7f && (isFullwidthPunctuation(text[idx]) || /\s/u.test(text[idx]!));
}

interface RecoveryJsonBlockResult {
  end: number;
  nonEmpty: boolean;
}

interface RecoveryJsonStringSpan {
  openQuote: number;
  closeQuote: number;
  blockEnd: number;
}

interface RecoveryJsonParser {
  parseStringEnd(start: number): number;
  parseNumberEnd(start: number): number;
  parseBlock(start: number): RecoveryJsonBlockResult | null;
  isNonEmptyBlockAt(start: number): boolean;
  findValidJsonStringSpan(pos: number): RecoveryJsonStringSpan | null;
}

/**
 * R141-r6: strict RFC 8259 iterative + memoized JSON value/block validator (strict O(n), no recursion).
 * Replaces the r5 2-char lookahead heuristic (`isRecoveryRealJsonOpenAt`):
 *   - Supports full JSON whitespace `[ \t\r\n]` (pretty-printed objects/arrays: NEW-2).
 *   - Rejects unclosed / malformed fragments (`{" CANARYTAIL`, `["`, `[{`, `[[`: RES-2).
 *   - Distinguishes non-empty vs empty `{}` / `[]` (NEW-3: bare empty `{}` / `[]` never severs a
 *     password continuation).
 *   - Memoizes every parsed/failed `{` and `[` frame (including all remaining stack frames on failure)
 *     and every string literal end, guaranteeing linear O(n) worst-case time on adversarial inputs.
 */
function createRecoveryJsonParser(text: string): RecoveryJsonParser {
  const n = text.length;
  const stringEndMemo = new Map<number, number>();
  // Encoded value in blockMemo: -1 = invalid/unclosed; >0 = end * 2 + (nonEmpty ? 1 : 0).
  const blockMemo = new Map<number, number>();

  const skipWs = (i: number): number => {
    while (i < n && isRecoveryJsonWhitespaceCode(text.charCodeAt(i))) i += 1;
    return i;
  };

  const parseStringEnd = (start: number): number => {
    const cached = stringEndMemo.get(start);
    if (cached !== undefined) return cached;
    if (start >= n || text.charCodeAt(start) !== 34) {
      stringEndMemo.set(start, -1);
      return -1;
    }
    let i = start + 1;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 34) {
        stringEndMemo.set(start, i + 1);
        return i + 1;
      }
      // R141-r11: a raw TAB inside a hand-written JSON-ish log record is invalid RFC 8259, but
      // TAB is WHATWG-ignorable inside URL userinfo. Recognizing the surrounding quoted field as
      // a string shell lets a credential URL whose password is a literal TAB be masked ONLY up
      // to its own closing quote (instead of leaking across `","note":"@alice"`), after which the
      // removed TAB leaves a strictly valid JSON document. Other raw controls stay rejected.
      if (c < 0x20 && c !== 9) {
        stringEndMemo.set(start, -1);
        return -1;
      }
      if (c === 92) {
        i += 1;
        if (i >= n) {
          stringEndMemo.set(start, -1);
          return -1;
        }
        const esc = text.charCodeAt(i);
        if (
          esc === 34 || esc === 92 || esc === 47 || esc === 98 ||
          esc === 102 || esc === 110 || esc === 114 || esc === 116
        ) {
          i += 1;
          continue;
        }
        if (esc === 117) {
          if (
            i + 4 >= n ||
            !isRecoveryHexCode(text.charCodeAt(i + 1)) ||
            !isRecoveryHexCode(text.charCodeAt(i + 2)) ||
            !isRecoveryHexCode(text.charCodeAt(i + 3)) ||
            !isRecoveryHexCode(text.charCodeAt(i + 4))
          ) {
            stringEndMemo.set(start, -1);
            return -1;
          }
          i += 5;
          continue;
        }
        stringEndMemo.set(start, -1);
        return -1;
      }
      i += 1;
    }
    stringEndMemo.set(start, -1);
    return -1;
  };

  const parseNumberEnd = (start: number): number => {
    let i = start;
    if (i < n && text.charCodeAt(i) === 45) i += 1;
    if (i >= n) return -1;
    const firstDigit = text.charCodeAt(i);
    if (firstDigit === 48) {
      i += 1;
    } else if (firstDigit >= 49 && firstDigit <= 57) {
      i += 1;
      while (i < n && isAsciiDigitCode(text.charCodeAt(i))) i += 1;
    } else {
      return -1;
    }
    if (i < n && text.charCodeAt(i) === 46) {
      i += 1;
      if (i >= n || !isAsciiDigitCode(text.charCodeAt(i))) return -1;
      while (i < n && isAsciiDigitCode(text.charCodeAt(i))) i += 1;
    }
    if (i < n && (text.charCodeAt(i) === 101 || text.charCodeAt(i) === 69)) {
      i += 1;
      if (i < n && (text.charCodeAt(i) === 43 || text.charCodeAt(i) === 45)) i += 1;
      if (i >= n || !isAsciiDigitCode(text.charCodeAt(i))) return -1;
      while (i < n && isAsciiDigitCode(text.charCodeAt(i))) i += 1;
    }
    return i;
  };

  const parseBlock = (start: number): RecoveryJsonBlockResult | null => {
    const cached = blockMemo.get(start);
    if (cached !== undefined) {
      if (cached < 0) return null;
      return { end: Math.floor(cached / 2), nonEmpty: (cached & 1) === 1 };
    }
    if (start >= n) return null;
    const openCode = text.charCodeAt(start);
    if (openCode !== 123 && openCode !== 91) return null;

    // Explicit iterative stack: kind 0 = object, 1 = array; state: 0 = after open, 1 = expect value, 2 = after value.
    const stackKind: number[] = [openCode === 123 ? 0 : 1];
    const stackStart: number[] = [start];
    const stackNonEmpty: number[] = [0];
    const stackState: number[] = [0];
    let i = start + 1;

    const failAll = (): null => {
      for (let s = 0; s < stackStart.length; s += 1) {
        blockMemo.set(stackStart[s]!, -1);
      }
      return null;
    };

    while (stackKind.length > 0) {
      const top = stackKind.length - 1;
      const kind = stackKind[top]!;
      const state = stackState[top]!;
      i = skipWs(i);
      if (i >= n) return failAll();

      if (kind === 0) {
        if (state === 0) {
          if (text.charCodeAt(i) === 125) {
            const frameStart = stackStart.pop()!;
            stackKind.pop();
            stackNonEmpty.pop();
            stackState.pop();
            i += 1;
            blockMemo.set(frameStart, i * 2);
            continue;
          }
          const keyEnd = parseStringEnd(i);
          if (keyEnd < 0) return failAll();
          i = skipWs(keyEnd);
          if (i >= n || text.charCodeAt(i) !== 58) return failAll();
          i += 1;
          stackNonEmpty[top] = 1;
          stackState[top] = 1;
          continue;
        }
        if (state === 2) {
          const ch = text.charCodeAt(i);
          if (ch === 125) {
            const frameStart = stackStart.pop()!;
            const nonEmpty = stackNonEmpty.pop()!;
            stackKind.pop();
            stackState.pop();
            i += 1;
            blockMemo.set(frameStart, i * 2 + nonEmpty);
            continue;
          }
          if (ch !== 44) return failAll();
          i = skipWs(i + 1);
          const keyEnd = parseStringEnd(i);
          if (keyEnd < 0) return failAll();
          i = skipWs(keyEnd);
          if (i >= n || text.charCodeAt(i) !== 58) return failAll();
          i += 1;
          stackState[top] = 1;
          continue;
        }
      } else {
        if (state === 0) {
          if (text.charCodeAt(i) === 93) {
            const frameStart = stackStart.pop()!;
            stackKind.pop();
            stackNonEmpty.pop();
            stackState.pop();
            i += 1;
            blockMemo.set(frameStart, i * 2);
            continue;
          }
          stackNonEmpty[top] = 1;
          stackState[top] = 1;
          // fall through to parse element value at current `i`
        } else if (state === 2) {
          const ch = text.charCodeAt(i);
          if (ch === 93) {
            const frameStart = stackStart.pop()!;
            const nonEmpty = stackNonEmpty.pop()!;
            stackKind.pop();
            stackState.pop();
            i += 1;
            blockMemo.set(frameStart, i * 2 + nonEmpty);
            continue;
          }
          if (ch !== 44) return failAll();
          i = skipWs(i + 1);
          if (i >= n) return failAll();
          stackState[top] = 1;
          // fall through to parse next element value at current `i`
        }
      }

      // state === 1: parse one RFC 8259 JSON value at `i`
      const vc = text.charCodeAt(i);
      if (vc === 123 || vc === 91) {
        const subCached = blockMemo.get(i);
        if (subCached !== undefined) {
          if (subCached < 0) return failAll();
          i = Math.floor(subCached / 2);
          stackState[top] = 2;
          continue;
        }
        stackState[top] = 2;
        stackKind.push(vc === 123 ? 0 : 1);
        stackStart.push(i);
        stackNonEmpty.push(0);
        stackState.push(0);
        i += 1;
        continue;
      }
      if (vc === 34) {
        const strEnd = parseStringEnd(i);
        if (strEnd < 0) return failAll();
        i = strEnd;
        stackState[top] = 2;
        continue;
      }
      if (vc === 45 || (vc >= 48 && vc <= 57)) {
        const numEnd = parseNumberEnd(i);
        if (numEnd < 0) return failAll();
        i = numEnd;
        stackState[top] = 2;
        continue;
      }
      if (vc === 116 && text.startsWith("true", i)) {
        i += 4;
        stackState[top] = 2;
        continue;
      }
      if (vc === 102 && text.startsWith("false", i)) {
        i += 5;
        stackState[top] = 2;
        continue;
      }
      if (vc === 110 && text.startsWith("null", i)) {
        i += 4;
        stackState[top] = 2;
        continue;
      }
      return failAll();
    }

    const encoded = blockMemo.get(start);
    if (encoded === undefined || encoded < 0) return null;
    return { end: Math.floor(encoded / 2), nonEmpty: (encoded & 1) === 1 };
  };

  const isNonEmptyBlockAt = (start: number): boolean => {
    const blk = parseBlock(start);
    return blk !== null && blk.nonEmpty && isRecoveryJsonBlockFollower(text, blk.end);
  };

  // R141-r8 Contract A: lazy O(n) extraction of every JSON string span `[start, closeQuote]`
  // belonging to a complete, balanced, syntactically valid RFC 8259 JSON object/array (or a
  // standalone root JSON string reaching EOF). Queried in O(log n) without any quote-parity scan.
  let validStringsInit = false;
  const validStrStarts: number[] = [];
  const validStrCloses: number[] = [];
  const validStrBlockEnds: number[] = [];

  const ensureValidStrings = (): void => {
    if (validStringsInit) return;
    validStringsInit = true;
    if (text.indexOf('"') < 0) return;
    const rootStart = skipWs(0);
    if (rootStart < n && text.charCodeAt(rootStart) === 34) {
      const rootEnd = parseStringEnd(rootStart);
      if (rootEnd > rootStart + 1 && skipWs(rootEnd) >= n) {
        validStrStarts.push(rootStart);
        validStrCloses.push(rootEnd - 1);
        validStrBlockEnds.push(rootEnd);
        return;
      }
    }
    let i = 0;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 123 || c === 91) {
        const blk = parseBlock(i);
        if (blk !== null) {
          let p = i;
          while (p < blk.end) {
            if (text.charCodeAt(p) === 34) {
              const se = parseStringEnd(p);
              if (se > p + 1) {
                validStrStarts.push(p);
                validStrCloses.push(se - 1);
                validStrBlockEnds.push(blk.end);
                p = se;
                continue;
              }
            }
            p += 1;
          }
          i = blk.end;
          continue;
        }
      }
      i += 1;
    }
  };

  const findValidJsonStringSpan = (pos: number): RecoveryJsonStringSpan | null => {
    ensureValidStrings();
    if (validStrStarts.length === 0) return null;
    // Last string whose opening quote index `< pos`.
    let lo = 0;
    let hi = validStrStarts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (validStrStarts[mid]! < pos) lo = mid + 1;
      else hi = mid;
    }
    const idx = lo - 1;
    if (idx < 0) return null;
    const closeQuote = validStrCloses[idx]!;
    return pos < closeQuote ? { openQuote: validStrStarts[idx]!, closeQuote, blockEnd: validStrBlockEnds[idx]! } : null;
  };

  return { parseStringEnd, parseNumberEnd, parseBlock, isNonEmptyBlockAt, findValidJsonStringSpan };
}

/**
 * R141-r2 R2: a line break is an absolute start boundary for a fresh URL scheme on the next line.
 * `ERROR\nhttps://...` / `line1\nssh://...` must never concatenate the previous log word into the
 * next line's scheme. The only compatibility continuation is the pre-existing WHATWG split-scheme
 * legacy shape (`h\ntt\rps://...`) where the next line is NOT itself a complete known scheme.
 */
const RECOVERY_FRESH_SCHEME_SET: ReadonlySet<string> = new Set([
  "http", "https", "ws", "wss", "ftp", "file",
  "ssh", "git", "git+ssh", "ssh+git",
  "postgres", "postgresql", "mysql", "redis", "rediss",
  "mongodb", "mongodb+srv", "amqp", "amqps",
]);

function lineStartsFreshKnownScheme(text: string, breakPos: number): boolean {
  const n = text.length;
  let i = breakPos;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 10 || c === 13 || c === 9 || c === 32) {
      i += 1;
      continue;
    }
    break;
  }
  if (i >= n || !isAsciiAlphaCode(text.charCodeAt(i))) return false;
  let token = "";
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 9) {
      i += 1;
      continue;
    }
    if (!isUrlSchemeCode(c, token.length === 0)) break;
    token += text[i]!;
    i += 1;
  }
  let colon = i;
  while (colon < n && text.charCodeAt(colon) === 9) colon += 1;
  return text.charCodeAt(colon) === 58 && RECOVERY_FRESH_SCHEME_SET.has(token.toLowerCase());
}

/**
 * R141-r4 W1: true when the whitespace at `k` merely splits a KNOWN compound transport scheme
 * (`git+ssh` / `ssh+git`) whose first half is already accumulated in `rawScheme` (ending in `+`).
 * In that case the TAB/CR/LF is an ignorable byte inside ONE scheme, not a fresh-scheme boundary,
 * so `git+\tssh://` / `git+\nssh://` re-normalize to `git+ssh://` instead of being cut into
 * `git+` + a separate `ssh://`. Any other fresh scheme after the whitespace still breaks.
 */
function compoundTransportContinuesAt(text: string, k: number, rawScheme: string): boolean {
  if (!rawScheme.endsWith("+")) return false;
  const n = text.length;
  let i = k;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) i += 1;
    else break;
  }
  if (i >= n || !isAsciiAlphaCode(text.charCodeAt(i))) return false;
  let token = "";
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 9) { i += 1; continue; }
    if (!isUrlSchemeCode(c, token.length === 0)) break;
    token += text[i]!;
    i += 1;
  }
  while (i < n && text.charCodeAt(i) === 9) i += 1;
  if (i >= n || text.charCodeAt(i) !== 58) return false;
  return RECOVERY_TRANSPORT_URL_SCHEMES.has((rawScheme + token).toLowerCase());
}

interface RecoverySchemeCandidate {
  rawScheme: string;
  k: number;
  colon: number;
}

/**
 * Read one scheme candidate at `pos`. TAB stays a WHATWG-ignorable byte inside a scheme token;
 * CR/LF terminate the token whenever the following line begins a fresh known scheme. On ordinary
 * multi-line logs this means the preceding word is abandoned and the next line's scheme is read
 * independently on the next scanner step.
 *
 * R141-r3 R2b: a TAB (or any ASCII whitespace) that immediately precedes a COMPLETE fresh known
 * scheme is a scheme start boundary, not an ignorable byte. `ERROR\thttps://…` must never glue the
 * previous log word into `ERRORhttps`; the real `https://` is re-read independently. A TAB inside
 * a split scheme spelling (`ht\ttps://`) still stays ignorable because `tps` is not a fresh scheme.
 */
function readRecoverySchemeCandidate(text: string, pos: number): RecoverySchemeCandidate {
  const n = text.length;
  let k = pos;
  let rawScheme = "";
  let first = true;
  while (k < n) {
    const c = text.charCodeAt(k);
    if (c === 32) {
      // R141-r9: downstream single-line display funnels (MFO/RWS) fold TAB/LF/CRLF inside a
      // compound transport scheme (`git+\tssh://`, `git+\nssh://`) to an ASCII space (`git+ ssh://`).
      // Re-join ONLY when `rawScheme` already ends in `+` and the space run completes a known
      // compound transport (`git+ssh` / `ssh+git` / `mongodb+srv`) immediately before `:`.
      if (!compoundTransportContinuesAt(text, k, rawScheme)) break;
      k += 1;
      while (k < n) {
        const rc = text.charCodeAt(k);
        if (rc === 32 || rc === 9 || rc === 10 || rc === 13) k += 1;
        else break;
      }
      continue;
    }
    if (c === 9 || c === 10 || c === 13) {
      // R141-r4 W1: a TAB/CR/LF completing a known compound transport (git+ssh / ssh+git) stays an
      // ignorable byte inside ONE scheme; otherwise a fresh known scheme is a hard start boundary
      // (R2b). R141-r4 P1: skip the whole contiguous ignorable run once (the fresh-scheme test
      // already inspected the first non-whitespace byte after the run) so the walk stays linear.
      if (lineStartsFreshKnownScheme(text, k) && !compoundTransportContinuesAt(text, k, rawScheme)) break;
      k += 1;
      while (k < n) {
        const rc = text.charCodeAt(k);
        if (rc === 9 || rc === 10 || rc === 13) k += 1;
        else break;
      }
      continue;
    }
    if (!isUrlSchemeCode(c, first)) break;
    rawScheme += text[k]!;
    first = false;
    k += 1;
  }
  let colon = k;
  while (colon < n && text.charCodeAt(colon) === 9) colon += 1;
  return { rawScheme, k, colon };
}

function isRecoveryStrongHost(hostToken: string): boolean {
  if (hostToken.startsWith("[")) return true;
  if (hostToken.includes(".")) return true;
  return hostToken.toLowerCase() === "localhost";
}

/**
 * R141-r3: true when a host token is immediately followed by URL structure (path `/`, port `:`,
 * query `?`, fragment `#`, or special-scheme backslash `\`), skipping WHATWG ignored bytes. A
 * standalone e-mail domain has none of these after it.
 */
function recoveryHostHasUrlStructureAfter(text: string, hostEnd: number): boolean {
  const n = text.length;
  let i = hostEnd;
  while (i < n && isWhatwgIgnoredByteCode(text.charCodeAt(i))) i += 1;
  if (i >= n) return false;
  const c = text.charCodeAt(i);
  return c === 47 || c === 58 || c === 63 || c === 35 || c === 92;
}

interface RecoveryAtCandidate {
  at: number;
  hostToken: string;
  hostEnd: number;
}

/**
 * R141-r5 (R-4) + R141-r6 (ADV-2): true ONLY when the continuation target after `hostEnd` is a VCS
 * repository remote path — a `/` or `\` path (strictly before any `?` query or `#` fragment) whose
 * last non-empty segment ends in the `.git` repo suffix (`/repo.git`, `/org/repo.git`). Query
 * parameters (`/api?file=x.git`) and fragments (`/api#x.git`) are excluded so non-repo URLs split
 * cleanly as independent mentions, while real repo remotes with query/fragment (`/repo.git?ref=main`)
 * still merge. Ordinary document extensions (`.pdf`/`.xlsx`/`.pem`/`.kdbx`/`.env`/`.sqlite`/`.docx`)
 * are NOT repo assets and always split. Bounded read keeps the decision O(1).
 */
function recoveryTargetHasAssetPath(text: string, hostEnd: number): boolean {
  const n = text.length;
  let i = hostEnd;
  while (i < n && isWhatwgIgnoredByteCode(text.charCodeAt(i))) i += 1;
  if (i >= n) return false;
  const first = text.charCodeAt(i);
  if (first !== 47 && first !== 92) return false; // only a '/' or '\' path, not :port/?query/#frag
  const limit = Math.min(n, i + RECOVERY_MAX_HOST_TOKEN_LENGTH);
  let end = i;
  while (end < limit) {
    const c = text.charCodeAt(end);
    if (
      c <= 0x20 || c === 0x7f || c === 63 || c === 35 ||
      c === 34 || c === 39 || c === 60 || c === 62 || c === 123 || c === 125 || c === 44 || c === 59 || c === 64
    ) {
      break;
    }
    end += 1;
  }
  const segs = text.slice(i, end).split(/[\\/]/);
  for (let s = segs.length - 1; s >= 0; s -= 1) {
    const seg = segs[s]!;
    if (seg.length === 0) continue;
    if (seg.length < 5) return false;
    const windowStart = Math.max(0, seg.length - 10);
    return /[^.\s\\]\.git$/i.test(seg.slice(windowStart));
  }
  return false;
}

/**
 * R141-r4 unified R3/I2 credential-boundary model (one syntax rule, no per-case/sample heuristics).
 *
 * While walking the legal `@host` candidates of one credential URL left→right, decide whether the
 * NEXT candidate is a STANDALONE INDEPENDENT MENTION (the credential URL already ended at the
 * previous `@`, so this one is left to the e-mail redactor) or a password continuation that keeps
 * merging to the farthest `@`. Let `seg` be the raw text between the previous host's end and the
 * next `@`, and classify it:
 *   - singleWsToken   = one horizontal-whitespace run + ONE clean local-part (`^[ \t]+…$`);
 *   - singleSpaceToken= the same but SPACE-only (`^ +…$`);
 *   - tailEmailLike   = ends in whitespace + a clean local-part (multi-word / path-prefix allowed).
 *
 * STRONG previous host (dotted / localhost / IP / bracketed IPv6):
 *   - singleWsToken  → independent mention, whether the target is bare (I2) or carries an
 *     extensionless path (I2r-2). ONLY an extension-bearing asset/repo path keeps merging
 *     (frozen R3 dotted-first-host contract, see recoveryTargetHasAssetPath).
 *   - otherwise (multi-word / newline / special continuation) → merge to the farthest `@` (R3b),
 *     EXCEPT natural prose after a previous host that already carries a URL path, which is an
 *     independent e-mail (`…@api.example.invalid/v1?… and mail local@host.`).
 *
 * WEAK previous host (single label):
 *   - target carries a path/port → merge (frozen password shape `…@ss word@github.com/org/repo.git`);
 *   - singleSpaceToken + bare strong target → independent prose e-mail (I2r-1);
 *   - single TAB/newline token + bare strong target → merge (frozen `…@SS\tword@github.com` /
 *     `…@SS\nword@github.com` password continuations);
 *   - multi-word prose tail → independent e-mail (frozen `…@intranet mail bob@example.com`).
 * A weak NEXT host is never an independent e-mail (it is a password fragment / repo host).
 */
/**
 * R141-r9: canonical lowercase RFC 1123 single-label internal hostname (`intranet`, `gitlab`,
 * `db-01`, `redis`, ...). Must be lowercase ASCII `[a-z0-9-]`, start with a letter, end with a
 * letter/digit, and have length >= 3. Short 1–2 char fragments (`ss`, `SS`, `a`), uppercase/mixed-
 * case fragments (`SS`, `P4ss`, `PASS`), digit-leading tokens (`1234`), and non-hostname chars
 * (`a_b`, `p$`) are password fragments rather than standalone hostnames.
 */
const RECOVERY_PLAUSIBLE_SINGLE_LABEL_HOST_RE = /^[a-z](?:[a-z0-9-]{1,61}[a-z0-9])$/;

function isRecoveryIndependentEmailBoundary(prev: RecoveryAtCandidate, next: RecoveryAtCandidate, text: string): boolean {
  if (!isRecoveryStrongHost(next.hostToken)) return false;
  const seg = text.slice(prev.hostEnd, next.at);
  const nextBare = !recoveryHostHasUrlStructureAfter(text, next.hostEnd);
  const singleWsToken = /^[ \t]+[A-Za-z0-9._%+-]+$/.test(seg);
  const singleSpaceToken = /^ +[A-Za-z0-9._%+-]+$/.test(seg);
  const singleAnyWsToken = /^[ \t\r\n]+[A-Za-z0-9._%+-]+$/.test(seg);
  const tailEmailLike = /[ \t\r\n]+[A-Za-z0-9._%+-]+$/.test(seg);
  if (isRecoveryStrongHost(prev.hostToken)) {
    if (singleWsToken) {
      if (nextBare) return true;
      return !recoveryTargetHasAssetPath(text, next.hostEnd);
    }
    if (!nextBare) return false;
    if (!tailEmailLike) return false;
    return recoveryHostHasUrlStructureAfter(text, prev.hostEnd);
  }
  if (!nextBare) return false;
  const prevPlausibleHost = RECOVERY_PLAUSIBLE_SINGLE_LABEL_HOST_RE.test(prev.hostToken);
  if (singleSpaceToken) return prevPlausibleHost;
  if (singleAnyWsToken) return false;
  if (!tailEmailLike) return false;
  return prevPlausibleHost || recoveryHostHasUrlStructureAfter(text, prev.hostEnd);
}

interface RecoveryEnclosingState {
  mode: number;
  braceHasKey: boolean;
}

function createRecoveryEnclosingLookup(text: string): (index: number) => RecoveryEnclosingState {
  let cursor = 0;
  const braceHasColon: boolean[] = [];
  let bracketDepth = 0;
  let quoteBsParity = -1;
  let bsRun = 0;
  return (index: number): RecoveryEnclosingState => {
    while (cursor < index) {
      const c = text.charCodeAt(cursor);
      if (c === 10 || c === 13) {
        braceHasColon.length = 0;
        bracketDepth = 0;
        quoteBsParity = -1;
        bsRun = 0;
        cursor += 1;
        continue;
      }
      if (c === 92) {
        bsRun += 1;
        cursor += 1;
        continue;
      }
      if (c === 34) {
        const parity = bsRun & 1;
        if (quoteBsParity < 0) quoteBsParity = parity;
        else if (quoteBsParity === parity) quoteBsParity = -1;
        bsRun = 0;
        cursor += 1;
        continue;
      }
      bsRun = 0;
      if (quoteBsParity < 0) {
        // R141-r9: a `{`/`[` at line start, after whitespace (e.g. log prefix `pad {url: ...}` or
        // `wx [https://...]`), or after a structural separator (`:`, `[`, `,`, `(`, `=`, `;`) arms
        // the container stack. Safety against prose leaks is enforced downstream by
        // `candidates.length > 0` (r5 R-2), `braceHasKey`, and `hasBarePasswordAtAfterOnLine`
        // (r6 RES-3 / r8 Contract C).
        const prevC = cursor > 0 ? text.charCodeAt(cursor - 1) : -1;
        const containerBoundary =
          prevC < 0 || prevC === 32 || prevC === 9 || prevC === 10 || prevC === 13 ||
          prevC === 58 || prevC === 91 || prevC === 44 || prevC === 40 || prevC === 61 || prevC === 59;
        if (c === 123) {
          if (containerBoundary) braceHasColon.push(false);
        } else if (c === 125 && braceHasColon.length > 0) {
          braceHasColon.pop();
        } else if (c === 91) {
          if (containerBoundary) bracketDepth += 1;
        } else if (c === 93 && bracketDepth > 0) {
          bracketDepth -= 1;
        } else if (c === 58 && braceHasColon.length > 0) {
          braceHasColon[braceHasColon.length - 1] = true;
        }
      }
      cursor += 1;
    }
    if (quoteBsParity >= 0) return { mode: 0, braceHasKey: false };
    const hasBrace = braceHasColon.length > 0;
    return {
      mode: (hasBrace ? 1 : 0) | (bracketDepth > 0 ? 2 : 0),
      braceHasKey: hasBrace && braceHasColon[braceHasColon.length - 1] === true,
    };
  };
}

function isRecoveryBareDanglingAtPrevCode(c: number): boolean {
  return (
    c <= 0x20 || c === 0x7f || c === 44 || c === 59 || c === 58 ||
    c === 123 || c === 125 || c === 91 || c === 93 || c === 40 || c === 41 || c === 34 || c === 39
  );
}

interface RecoveryAtIndex {
  nextAtOnSameLine(from: number): RecoveryAtCandidate | null;
  firstBareDanglingAtOnSameLine(from: number): number;
  hasBarePasswordAtAfterOnLine(from: number, jsonParser: RecoveryJsonParser): boolean;
  hasMultipleAtOnSameLine(from: number): boolean;
  hasQuoteOnSameLine(from: number): boolean;
  rawLineEnd(from: number): number;
}

/**
 * R141-r8 lazy O(n) + O(log n) same-line `@host` / dangling-bare-`@host` / fresh-scheme lookup.
 * Uses NO global quote-parity tracking: whether a dangling `@host` lies inside a genuine JSON
 * string is checked directly via `jsonParser.findValidJsonStringClose(i) >= 0` (RFC 8259
 * validated), preventing any stray password quote from flipping parity.
 */
function createRecoveryAtIndex(text: string, jsonParser: RecoveryJsonParser): RecoveryAtIndex {
  let initialized = false;
  const lineBreaks: number[] = [];
  const allAt: RecoveryAtCandidate[] = [];
  const danglingAt: number[] = [];
  const freshSchemes: number[] = [];
  const allQuotes: number[] = [];

  const lowerBoundNum = (arr: readonly number[], target: number): number => {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid]! < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  const ensureInit = (): void => {
    if (initialized) return;
    initialized = true;
    const n = text.length;
    let prevIsWs = true;
    for (let i = 0; i < n; i += 1) {
      const c = text.charCodeAt(i);
      if (c === 10 || c === 13) {
        lineBreaks.push(i);
        prevIsWs = true;
        continue;
      }
      if (c === 32 || c === 9) {
        prevIsWs = true;
        continue;
      }
      if (c === 34) allQuotes.push(i);
      if (prevIsWs && isAsciiAlphaCode(c)) {
        if (isRecoveryFreshUrlSchemeAt(text, i) || lineStartsFreshKnownScheme(text, i)) {
          freshSchemes.push(i);
        }
      }
      if (c === 64 && i + 1 < n && canStartRecoveryCredentialHostCode(text.charCodeAt(i + 1))) {
        const hostToken = readRecoveryCredentialHostToken(text, i + 1);
        if (hostToken !== null) {
          allAt.push({ at: i, hostToken, hostEnd: i + 1 + hostToken.length });
          if (
            (i === 0 || isRecoveryBareDanglingAtPrevCode(text.charCodeAt(i - 1))) &&
            jsonParser.findValidJsonStringSpan(i) === null
          ) {
            danglingAt.push(i);
          }
        }
      }
      prevIsWs = false;
    }
  };

  const rawLineEndFrom = (from: number): number => {
    const blo = lowerBoundNum(lineBreaks, from);
    return blo < lineBreaks.length ? lineBreaks[blo]! : text.length;
  };

  const lineLimitFrom = (from: number): number => {
    const lineEnd = rawLineEndFrom(from);
    const slo = lowerBoundNum(freshSchemes, from);
    const nextScheme = slo < freshSchemes.length ? freshSchemes[slo]! : text.length;
    return Math.min(lineEnd, nextScheme);
  };

  const nextAtOnSameLine = (from: number): RecoveryAtCandidate | null => {
    ensureInit();
    if (allAt.length === 0) return null;
    let lo = 0;
    let hi = allAt.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (allAt[mid]!.at < from) lo = mid + 1;
      else hi = mid;
    }
    if (lo >= allAt.length) return null;
    const cand = allAt[lo]!;
    return cand.at < lineLimitFrom(from) ? cand : null;
  };

  const hasMultipleAtOnSameLine = (from: number): boolean => {
    ensureInit();
    if (allAt.length < 2) return false;
    let lo = 0;
    let hi = allAt.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (allAt[mid]!.at < from) lo = mid + 1;
      else hi = mid;
    }
    if (lo + 1 >= allAt.length) return false;
    return allAt[lo + 1]!.at < lineLimitFrom(from);
  };

  const hasQuoteOnSameLine = (from: number): boolean => {
    ensureInit();
    if (allQuotes.length === 0) return false;
    const lo = lowerBoundNum(allQuotes, from);
    return lo < allQuotes.length && allQuotes[lo]! < rawLineEndFrom(from);
  };

  const rawLineEnd = (from: number): number => {
    ensureInit();
    return rawLineEndFrom(from);
  };

  const firstBareDanglingAtOnSameLine = (from: number): number => {
    ensureInit();
    if (danglingAt.length === 0) return -1;
    const lo = lowerBoundNum(danglingAt, from);
    if (lo >= danglingAt.length) return -1;
    const pos = danglingAt[lo]!;
    return pos < lineLimitFrom(from) ? pos : -1;
  };

  // R141-r8 Contract C: checks ONLY the SAME physical line after `from` (stops immediately at
  // LF/CRLF/EOF or before the next fresh URL scheme).
  const hasBarePasswordAtAfterOnLine = (from: number, parser: RecoveryJsonParser): boolean => {
    const n = text.length;
    let j = from;
    while (j < n && (text.charCodeAt(j) === 32 || text.charCodeAt(j) === 9)) j += 1;
    if (j >= n) return false;
    const c = text.charCodeAt(j);
    if (c === 10 || c === 13) return false;
    if (firstBareDanglingAtOnSameLine(j) >= 0) return true;
    if ((c === 123 || c === 91) && parser.isNonEmptyBlockAt(j)) return false;
    if (recoveryFreshSchemeBoundaryAt(text, j)) return false;
    const nextAt = nextAtOnSameLine(j);
    if (nextAt === null) return false;
    const prefix = text.slice(j, nextAt.at);
    if (!/^(?:[,;][ \t]*)?[A-Za-z0-9._%+-]+$/.test(prefix)) return true;
    if (!isRecoveryStrongHost(nextAt.hostToken)) return true;
    return recoveryTargetHasAssetPath(text, nextAt.hostEnd);
  };

  return {
    nextAtOnSameLine,
    firstBareDanglingAtOnSameLine,
    hasBarePasswordAtAfterOnLine,
    hasMultipleAtOnSameLine,
    hasQuoteOnSameLine,
    rawLineEnd,
  };
}

/**
 * R141-r6 Rule 4 (RES-3) + R141-r8 Contract C: in bare text (outside JSON/logfmt quoted shells),
 * a closing `}`/`]` after a completed candidate truncates when it closes a valid container with
 * no bare password continuation on the SAME physical line (a physical newline ends the window).
 */
function canBreakAtRecoveryContainerClose(
  text: string,
  end: number,
  closeCode: number,
  braceHasKey: boolean,
  jsonParser: RecoveryJsonParser,
  atIndex: RecoveryAtIndex,
): boolean {
  if (!isRecoveryStructuralCloseAt(text, end)) return false;
  if (closeCode === 125 && !braceHasKey) return false;
  return !atIndex.hasBarePasswordAtAfterOnLine(end + 1, jsonParser);
}

interface RecoveryLogfmtValidator {
  findValidLogfmtClose(pos: number): number;
}

/**
 * R141-r8 Contract B (RES-R7-1 + FIX-R7-1) + R141-r9 statement-ending `;`: strict single-line
 * logfmt validator with O(n) path-compressed memoization. Completely replaces global quote-parity
 * checks.
 *   - Requires `scheme://` directly adjacent to `<ident>="`.
 *   - Validates every remaining token on the physical line as strictly `<ident>="<escaped>"` or
 *     `<ident>=<non-empty-no-raw-dquote>` separated by `[ \t]+`, with zero stray quotes and zero
 *     keyless bare tokens.
 *   - A `;` followed by whitespace/EOL/EOF may terminate the logfmt statement IFF no same-line
 *     bare password `@host` continuation follows `;` (preserves real log suffixes such as `; zz`
 *     while rejecting `; CANARYTAIL @github.com` / `; SECRET@host` / stray quotes before `;`).
 *   - If the opening quote's first close fails strict tail validation because of an unescaped quote
 *     inside the password before any `@`, checks at most one single-span continuation (no `=`
 *     between first and second quote, `@` present, and strict valid logfmt tail after the second
 *     quote) to preserve frozen `msg="https://user:CANARY" SECRET@host" next=bob@example.com`.
 */
function createRecoveryLogfmtValidator(
  text: string,
  jsonParser: RecoveryJsonParser,
  atIndex: RecoveryAtIndex,
): RecoveryLogfmtValidator {
  const n = text.length;
  const tailMemo = new Map<number, boolean>();
  const singleLineMemo = new Map<number, boolean>();
  const quoteCleanMemo = new Map<number, boolean>();

  const isLogfmtQuoteStart = (pos: number): boolean => {
    if (pos < 3 || text.charCodeAt(pos - 1) !== 34 || text.charCodeAt(pos - 2) !== 61) return false;
    const identEnd = pos - 2;
    let identStart = identEnd;
    while (identStart > 0 && isRecoveryLogfmtIdentContCode(text.charCodeAt(identStart - 1))) identStart -= 1;
    if (identStart >= identEnd) return false;
    if (!isRecoveryLogfmtIdentStartCode(text.charCodeAt(identStart))) return false;
    const beforeIdent = identStart > 0 ? text.charCodeAt(identStart - 1) : -1;
    return isRecoveryLogfmtIdentLeftBoundary(beforeIdent);
  };

  const isQuoteOpenLeftDelim = (c: number): boolean =>
    c < 0 || c === 32 || c === 9 || c === 61 || c === 58 || c === 44 || c === 59 || c === 40 || c === 91 || c === 123;

  const isQuoteCloseRightDelim = (c: number): boolean =>
    c < 0 || c === 32 || c === 9 || c === 10 || c === 13 || c === 44 || c === 59 || c === 41 || c === 93 || c === 125;

  const isSafeEmailFollowerAfterSemi = (idx: number): boolean => {
    if (idx >= n) return true;
    const c = text.charCodeAt(idx);
    if (c === 32 || c === 9 || c === 10 || c === 13) return true;
    if (c === 44 || c === 59 || c === 46 || c === 41 || c === 93 || c === 125 || c === 62 || c === 33 || c === 63) {
      return true;
    }
    return c > 0x7f && (isFullwidthPunctuation(text[idx]) || /\s/u.test(text[idx]!));
  };

  // R141-r10 FIX-R9-2: strict O(n) memoized double-quote integrity check on `[from, lineEnd)`.
  // Rejects any stray (`a=b"`, `bob@example.com"`), glued (`a="x"y`), or unclosed (`a="unclosed`)
  // quote before EOL/EOF. Uses an O(log n) fast path when the physical line has zero quotes.
  const isQuoteCleanToLineEnd = (from: number): boolean => {
    if (!atIndex.hasQuoteOnSameLine(from)) return true;
    const cached = quoteCleanMemo.get(from);
    if (cached !== undefined) return cached;
    const lineEnd = atIndex.rawLineEnd(from);
    const visited: number[] = [from];
    let i = from;
    let ok = true;
    while (i < lineEnd) {
      const c = text.charCodeAt(i);
      if (c === 59) {
        const afterSemi = i + 1 < lineEnd ? text.charCodeAt(i + 1) : -1;
        if (afterSemi < 0 || afterSemi === 32 || afterSemi === 9) {
          const nextStart = i + 1;
          const hit = quoteCleanMemo.get(nextStart);
          if (hit !== undefined) {
            ok = hit;
            break;
          }
          visited.push(nextStart);
        }
        i += 1;
        continue;
      }
      if (c === 34) {
        const prevC = i > from ? text.charCodeAt(i - 1) : -1;
        if (!isQuoteOpenLeftDelim(prevC)) { ok = false; break; }
        let q = i + 1;
        let closed = false;
        while (q < lineEnd) {
          const qc = text.charCodeAt(q);
          if (qc === 92) {
            if (q + 1 >= lineEnd) break;
            q += 2;
            continue;
          }
          if (qc === 34) {
            closed = true;
            break;
          }
          q += 1;
        }
        if (!closed) { ok = false; break; }
        const nextC = q + 1 < lineEnd ? text.charCodeAt(q + 1) : -1;
        if (!isQuoteCloseRightDelim(nextC)) { ok = false; break; }
        i = q + 1;
        continue;
      }
      i += 1;
    }
    for (let v = 0; v < visited.length; v += 1) {
      quoteCleanMemo.set(visited[v]!, ok);
    }
    return ok;
  };

  // R141-r10 FIX-R9-1: shared next-line guard after a physical newline (or `;\n` / `; \r\n`).
  // Calls `validateFieldsFrom(ls, false)` so recursion depth is strictly bounded <= 2 (no stack
  // overflow even on 64KB of `;\n` lines).
  const isNextLineSafeAfterBreak = (breakPos: number): boolean => {
    let nl = breakPos + 1;
    if (text.charCodeAt(breakPos) === 13 && nl < n && text.charCodeAt(nl) === 10) nl += 1;
    let ls = nl;
    while (ls < n && (text.charCodeAt(ls) === 32 || text.charCodeAt(ls) === 9)) ls += 1;
    if (ls >= n) return true;
    const lc = text.charCodeAt(ls);
    if (lc === 10 || lc === 13) return true;
    if (validateFieldsFrom(ls, false)) return true;
    return !atIndex.hasBarePasswordAtAfterOnLine(ls, jsonParser);
  };

  // R141-r9 + R141-r10 (FIX-R9-1 & FIX-R9-2): `;` followed by whitespace/EOL/EOF terminates a
  // logfmt statement iff:
  //   - if only horizontal whitespace precedes `\r`/`\n`, the next-line guard passes (FIX-R9-1);
  //   - otherwise `[semiPos + 1, lineEnd)` has zero stray/unclosed quotes, no bare password `@host`,
  //     at most one `@host` on the same physical line, and a safe post-email boundary (FIX-R9-2).
  const isStmtTerminatorAt = (semiPos: number, checkNextLine: boolean): boolean => {
    if (semiPos >= n || text.charCodeAt(semiPos) !== 59) return false;
    const afterSemi = semiPos + 1 < n ? text.charCodeAt(semiPos + 1) : -1;
    if (afterSemi >= 0 && afterSemi !== 32 && afterSemi !== 9 && afterSemi !== 10 && afterSemi !== 13) return false;
    let j = semiPos + 1;
    while (j < n && (text.charCodeAt(j) === 32 || text.charCodeAt(j) === 9)) j += 1;
    if (j >= n) return true;
    const jc = text.charCodeAt(j);
    if (jc === 10 || jc === 13) {
      return checkNextLine ? isNextLineSafeAfterBreak(j) : true;
    }
    if (!isQuoteCleanToLineEnd(semiPos + 1)) return false;
    if (atIndex.hasBarePasswordAtAfterOnLine(semiPos + 1, jsonParser)) return false;
    if (atIndex.hasMultipleAtOnSameLine(j)) return false;
    const firstAt = atIndex.nextAtOnSameLine(j);
    if (firstAt !== null && !isSafeEmailFollowerAfterSemi(firstAt.hostEnd)) return false;
    return true;
  };

  // Strictly validate a sequence of logfmt fields from `start` (first non-SP/TAB byte) to EOL/EOF
  // or a safe statement-ending `;`.
  const validateFieldsFrom = (start: number, checkNextLine: boolean): boolean => {
    const memo = checkNextLine ? tailMemo : singleLineMemo;
    const cached = memo.get(start);
    if (cached !== undefined) return cached;
    const visited: number[] = [];
    let cur = start;
    let ok = false;
    while (true) {
      const hit = memo.get(cur);
      if (hit !== undefined) {
        ok = hit;
        break;
      }
      visited.push(cur);
      if (cur >= n) { ok = true; break; }
      const c = text.charCodeAt(cur);
      if (c === 10 || c === 13) { ok = true; break; }
      if (c === 59) { ok = isStmtTerminatorAt(cur, checkNextLine); break; }
      if (!isRecoveryLogfmtIdentStartCode(c)) { ok = false; break; }
      let eq = cur + 1;
      while (eq < n && isRecoveryLogfmtIdentContCode(text.charCodeAt(eq))) eq += 1;
      if (eq >= n || text.charCodeAt(eq) !== 61) { ok = false; break; }
      if (eq + 1 < n && text.charCodeAt(eq + 1) === 61) { ok = false; break; }
      const valStart = eq + 1;
      if (valStart >= n) { ok = false; break; }
      const vc = text.charCodeAt(valStart);
      if (vc === 32 || vc === 9 || vc === 10 || vc === 13) { ok = false; break; }
      let afterVal = valStart;
      if (vc === 34) {
        let q = valStart + 1;
        let closed = false;
        while (q < n) {
          const qc = text.charCodeAt(q);
          if (qc === 10 || qc === 13) break;
          if (qc === 92) {
            if (q + 1 >= n) break;
            const esc = text.charCodeAt(q + 1);
            if (esc === 10 || esc === 13) break;
            q += 2;
            continue;
          }
          if (qc === 34) {
            closed = true;
            afterVal = q + 1;
            break;
          }
          q += 1;
        }
        if (!closed) { ok = false; break; }
        if (afterVal < n) {
          const ac = text.charCodeAt(afterVal);
          if (ac === 59) { ok = isStmtTerminatorAt(afterVal, checkNextLine); break; }
          if (ac !== 32 && ac !== 9 && ac !== 10 && ac !== 13) { ok = false; break; }
        }
      } else {
        let u = valStart;
        let badQuote = false;
        let hitStmtSemi = false;
        while (u < n) {
          const uc = text.charCodeAt(u);
          if (uc === 32 || uc === 9 || uc === 10 || uc === 13) break;
          if (uc === 59) {
            const nextC = u + 1 < n ? text.charCodeAt(u + 1) : -1;
            if (nextC < 0 || nextC === 32 || nextC === 9 || nextC === 10 || nextC === 13) {
              hitStmtSemi = true;
              break;
            }
          }
          if (uc === 34) { badQuote = true; break; }
          u += 1;
        }
        if (badQuote || u === valStart) { ok = false; break; }
        if (hitStmtSemi) { ok = isStmtTerminatorAt(u, checkNextLine); break; }
        afterVal = u;
      }
      let next = afterVal;
      while (next < n && (text.charCodeAt(next) === 32 || text.charCodeAt(next) === 9)) next += 1;
      cur = next;
    }
    for (let v = 0; v < visited.length; v += 1) {
      memo.set(visited[v]!, ok);
    }
    return ok;
  };

  const isTailValidAfterClose = (from: number): boolean => {
    if (from >= n) return true;
    if (text.charCodeAt(from) === 59) return isStmtTerminatorAt(from, true);
    let i = from;
    while (i < n && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i += 1;
    if (i >= n) return true;
    const c = text.charCodeAt(i);
    if (c === 59) return isStmtTerminatorAt(i, true);
    if (c === 10 || c === 13) return isNextLineSafeAfterBreak(i);
    if (i === from) return false; // requires `[ \t]+` before the next logfmt field
    return validateFieldsFrom(i, true);
  };

  const findValidLogfmtClose = (pos: number): number => {
    if (!isLogfmtQuoteStart(pos)) return -1;
    let i = pos;
    let q1 = -1;
    let seenAtBeforeQ1 = false;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 10 || c === 13) return -1;
      if (c === 92) {
        if (i + 1 >= n) return -1;
        const esc = text.charCodeAt(i + 1);
        if (esc === 10 || esc === 13) return -1;
        i += 2;
        continue;
      }
      if (c === 64) seenAtBeforeQ1 = true;
      if (c === 34) { q1 = i; break; }
      i += 1;
    }
    if (q1 < 0) return -1;
    if (isTailValidAfterClose(q1 + 1)) return q1;
    // Frozen compatibility (`msg="https://user:CANARY" SECRET@host" next=bob@example.com`):
    // if `q1` was a raw password quote before any `@`, permit a single quote-containing URL value
    // ONLY when no `=` appears before the next unescaped `"` (no new field started), an `@`
    // appears inside, and the remainder of the line after `q2` is strictly valid single-line logfmt.
    if (!seenAtBeforeQ1) {
      let j = q1 + 1;
      let seenAt = false;
      while (j < n) {
        const c = text.charCodeAt(j);
        if (c === 10 || c === 13 || c === 61) return -1;
        if (c === 92) {
          if (j + 1 >= n) return -1;
          const esc = text.charCodeAt(j + 1);
          if (esc === 10 || esc === 13) return -1;
          j += 2;
          continue;
        }
        if (c === 64) seenAt = true;
        if (c === 34) {
          if (seenAt && isTailValidAfterClose(j + 1)) return j;
          return -1;
        }
        j += 1;
      }
    }
    return -1;
  };

  return { findValidLogfmtClose };
}

/**
 * R142 v11 Rule 1 (structural, no token/host shape guessing): a `scheme://` whose authority runs to
 * the END of its physical line (trailing space/TAB allowed) and whose NEXT physical line (leading
 * space/TAB allowed) begins with `@` is a line-end bare authority followed by an independent
 * mention/e-mail/host line. The authority content is masked to ONE credentialPlaceholder while the
 * trailing whitespace, the physical newline and the ENTIRE next line are preserved byte-for-byte —
 * the two lines are NEVER merged. The hostname itself is masked too; that is the deliberate
 * zero-leak readability cost adjudicated for R142 (review must-fix-3 "宁遮勿漏", must-fix-4 "不合并").
 *
 * Hit set = the whitespace-free structural rule UNION b378's original cross-line credential hits:
 *   - structural rule: content carries no `/ \ ? # @` and no internal whitespace;
 *   - b378 union: content carries a credential structure (`:` username:password — possibly with raw
 *     spaces in the password, e.g. `user:pa ss` — or a raw `@` userinfo fragment). b378's
 *     special/disruptive scanners would have merged these into the next line's `@host`; v11 keeps
 *     them claimed (only expands, never shrinks) but masks WITHOUT merging.
 * A line-end URL that already carries a path/query/fragment (`https://host/org\n@alice`) is NOT a
 * bare authority and is left untouched, exactly as b378. Same-line behaviour is unchanged.
 */
function isLineEndBareAuthorityCore(content: string, hadTrailingWhitespace: boolean): boolean {
  // R142 v11 规则一: zero-width / invisible format characters (U+200B/U+180E/U+200C/U+200D/U+2060/
  // U+FEFF) are ignored for the authority grammar, so `host:443​` is still a numeric-port bare
  // authority (masked, never merged with the next-line @), not a credential.
  content = content.replace(/[​᠎‌‍⁠﻿]/g, "");
  let hasInternalWhitespace = false;
  let hasAt = false;
  let lastColon = -1;
  for (let i = 0; i < content.length; i += 1) {
    const c = content.charCodeAt(i);
    // Path/query/fragment and raw quote/bracket/structural separators are never a bare authority.
    if (c === 47 || c === 92 || c === 63 || c === 35) return false;
    if (c === 34 || c === 39 || c === 60 || c === 62 || c === 123 || c === 125 || c === 44 || c === 59 || c === 96) return false;
    if (c === 58) { lastColon = i; continue; }
    if (c === 64) { hasAt = true; continue; }
    if (c === 32 || c === 9) { hasInternalWhitespace = true; continue; }
    if (c <= 0x20 || c === 0x7f) return false; // other control bytes
    if (c > 0x7f && /\s/u.test(content[i]!)) return false; // non-ASCII whitespace
  }
  // A same-line `@` already closes the userinfo (e.g. `ssh://git@github.com`); that is a complete
  // URL handled by the same-line rules, not a line-end bare authority.
  if (hasAt) return false;
  // A bracketed authority `[...]` is a host literal (IPv6, or an invalid bracket the fail-closed
  // rules still mask); its interior colons are IPv6 separators, never a username:password colon.
  if (content.charCodeAt(0) === 91) return !hasInternalWhitespace;
  // Credential grammar (deterministic, NOT shape guessing): a username:password colon is one whose
  // tail is not a pure numeric port. `first.last:443` / `intranet:8080` are host:port (bare authority);
  // `alice:CANARYP` is a credential and keeps b378's whole-userinfo cross-line claim (vectors).
  const isCredential = lastColon >= 0 && !/^[0-9]+$/.test(content.slice(lastColon + 1));
  const bareAuthority = !hasInternalWhitespace && !isCredential;
  // Rule 1 new rule masks a whitespace-free bare authority/token/host:port. The union also masks a
  // credential whose password is followed by trailing space/TAB before the break (dispatch example
  // `alice:CANARY \n@host`); a credential with NO trailing whitespace keeps b378's merge.
  return bareAuthority || (isCredential && hadTrailingWhitespace);
}

function redactLineEndBareAuthority(text: string, credentialPlaceholder: string): string {
  if (text.indexOf("@") < 0 || text.indexOf(":") < 0) return text;
  const n = text.length;
  let result = "";
  let last = 0;
  let pos = 0;
  while (pos < n) {
    const code = text.charCodeAt(pos);
    if (!isAsciiAlphaCode(code)) { pos += 1; continue; }
    const prevCode = pos > 0 ? text.charCodeAt(pos - 1) : -1;
    if (prevCode >= 0 && !isWhatwgIgnoredByteCode(prevCode) && isUrlSchemeCode(prevCode, false)) { pos += 1; continue; }
    const schemeRead = readRecoverySchemeCandidate(text, pos);
    const rawScheme = schemeRead.rawScheme;
    const k = schemeRead.k;
    const colon = schemeRead.colon;
    if (text.charCodeAt(colon) !== 58) { pos = Math.max(k, pos + 1); continue; }
    const lowerScheme = rawScheme.toLowerCase();
    const isSpecial = WHATWG_SPECIAL_URL_SCHEMES.has(lowerScheme);
    const isTransport = RECOVERY_TRANSPORT_URL_SCHEMES.has(lowerScheme);
    if (!isSpecial && !isTransport) { pos = colon + 1; continue; }
    // Skip the scheme separators exactly as the recovery scanners do.
    let authorityStart = colon + 1;
    if (isSpecial) {
      while (authorityStart < n) {
        const c = text.charCodeAt(authorityStart);
        if (isWhatwgIgnoredByteCode(c) || c === 47 || c === 92) { authorityStart += 1; continue; }
        break;
      }
    } else {
      while (authorityStart < n && isWhatwgIgnoredByteCode(text.charCodeAt(authorityStart))) authorityStart += 1;
      if (text.charCodeAt(authorityStart) !== 47) { pos = colon + 1; continue; }
      authorityStart += 1;
      while (authorityStart < n && isWhatwgIgnoredByteCode(text.charCodeAt(authorityStart))) authorityStart += 1;
      if (text.charCodeAt(authorityStart) !== 47) { pos = colon + 1; continue; }
      authorityStart += 1;
      while (authorityStart < n && isWhatwgIgnoredByteCode(text.charCodeAt(authorityStart))) authorityStart += 1;
    }
    // End of the CURRENT physical line (LF/CR). No newline => no cross-line pattern here.
    let lineEnd = authorityStart;
    while (lineEnd < n && text.charCodeAt(lineEnd) !== 10 && text.charCodeAt(lineEnd) !== 13) lineEnd += 1;
    if (lineEnd >= n) { pos = Math.max(lineEnd, colon + 1); continue; }
    // Strip trailing space/TAB to obtain the authority core; they are preserved in the output.
    let contentEnd = lineEnd;
    while (contentEnd > authorityStart && (text.charCodeAt(contentEnd - 1) === 32 || text.charCodeAt(contentEnd - 1) === 9)) contentEnd -= 1;
    // Next physical line: skip the newline run (LF/CR/CRLF) then leading space/TAB.
    let next = lineEnd;
    while (next < n && (text.charCodeAt(next) === 10 || text.charCodeAt(next) === 13)) next += 1;
    while (next < n && (text.charCodeAt(next) === 32 || text.charCodeAt(next) === 9)) next += 1;
    if (next < n && text.charCodeAt(next) === 64 && contentEnd > authorityStart &&
      isLineEndBareAuthorityCore(text.slice(authorityStart, contentEnd), lineEnd > contentEnd)) {
      result += text.slice(last, authorityStart) + credentialPlaceholder;
      last = contentEnd;
      pos = contentEnd;
      continue;
    }
    pos = Math.max(lineEnd, colon + 1);
  }
  return last === 0 ? text : result + text.slice(last);
}

/**
 * R142 v11 Rule 1 union (transport cross-line username:password): when the username runs to the end
 * of its physical line, the password colon may OPEN the next physical line (`ssh://USER\n:PASS@host`).
 * Returns the index of that next-line password colon, or -1. A pure-digit `:80@...` is a port, not a
 * password, so it never continues. Structural grammar only — no username/host shape guessing.
 */
function disruptiveNextLinePasswordColonAt(text: string, breakPos: number): number {
  const n = text.length;
  let i = breakPos;
  while (i < n && (text.charCodeAt(i) === 10 || text.charCodeAt(i) === 13)) i += 1;
  while (i < n && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i += 1;
  if (i >= n || text.charCodeAt(i) !== 58) return -1;
  let j = i + 1;
  while (j < n) {
    const c = text.charCodeAt(j);
    if (c === 64 || c <= 0x20 || c === 0x7f || c === 47 || c === 63 || c === 35) break;
    j += 1;
  }
  const tok = text.slice(i + 1, j);
  if (!/^[0-9]+$/.test(tok)) return i;
  // R142 v11 返工#1 必修-2: a pure-numeric next-line token is an ordinary port-mention UNLESS the
  // `@host` carries URL path structure (`:12345@github.com/org`); then it is a numeric password
  // continuation and must be claimed fail-closed (no `12345` echo), matching b378 whole-span masking.
  let h = j + 1;
  while (h < n) {
    const hc = text.charCodeAt(h);
    if (hc === 47) return i;
    if (hc === 63 || hc === 35 || hc <= 0x20 || hc === 0x7f || hc === 34 || hc === 39 || hc === 60 || hc === 62) break;
    h += 1;
  }
  return -1;
}

function redactDisruptiveUrlUserinfo(text: string, credentialPlaceholder: string, atSeparator: string): string {
  if (text.indexOf(":") < 0 || text.indexOf("@") < 0) return text;
  const n = text.length;
  const getEnclosingContainer = createRecoveryEnclosingLookup(text);
  const jsonParser = createRecoveryJsonParser(text);
  const atIndex = createRecoveryAtIndex(text, jsonParser);
  const logfmtValidator = createRecoveryLogfmtValidator(text, jsonParser, atIndex);
  let result = "";
  let last = 0;
  let pos = 0;
  while (pos < n) {
    const code = text.charCodeAt(pos);
    if (!isAsciiAlphaCode(code)) {
      pos += 1;
      continue;
    }
    const prevCode = pos > 0 ? text.charCodeAt(pos - 1) : -1;
    if (prevCode >= 0 && !isWhatwgIgnoredByteCode(prevCode) && isUrlSchemeCode(prevCode, false)) {
      pos += 1;
      continue;
    }
    const schemeRead = readRecoverySchemeCandidate(text, pos);
    const rawScheme = schemeRead.rawScheme;
    const k = schemeRead.k;
    const colon = schemeRead.colon;
    if (text.charCodeAt(colon) !== 58) {
      pos = Math.max(k, pos + 1);
      continue;
    }
    const lowerScheme = rawScheme.toLowerCase();
    const isSpecial = RECOVERY_SPECIAL_URL_SCHEMES.has(lowerScheme);
    const isTransport = RECOVERY_TRANSPORT_URL_SCHEMES.has(lowerScheme);
    if (!isSpecial && !isTransport) {
      pos = colon + 1;
      continue;
    }
    let authorityStart = colon + 1;
    if (isSpecial) {
      while (authorityStart < n) {
        const c = text.charCodeAt(authorityStart);
        if (isWhatwgIgnoredByteCode(c) || c === 47 || c === 92) {
          authorityStart += 1;
          continue;
        }
        break;
      }
    } else {
      while (authorityStart < n && isWhatwgIgnoredByteCode(text.charCodeAt(authorityStart))) authorityStart += 1;
      if (text.charCodeAt(authorityStart) !== 47) {
        pos = colon + 1;
        continue;
      }
      authorityStart += 1;
      while (authorityStart < n && isWhatwgIgnoredByteCode(text.charCodeAt(authorityStart))) authorityStart += 1;
      if (text.charCodeAt(authorityStart) !== 47) {
        pos = colon + 1;
        continue;
      }
      authorityStart += 1;
      while (authorityStart < n && isWhatwgIgnoredByteCode(text.charCodeAt(authorityStart))) authorityStart += 1;
    }
    if (authorityStart >= n) {
      pos = Math.max(authorityStart, colon + 1);
      continue;
    }
    // Already-rendered canonical mask (e.g. legacy helper second pass): never re-consume a later
    // literal `@` from surrounding prose as if it belonged to this URL.
    if (text.startsWith(credentialPlaceholder + atSeparator, authorityStart)) {
      pos = authorityStart + credentialPlaceholder.length + atSeparator.length;
      continue;
    }
    // A bracketed IPv6 host literal at the authority start is a host, never `user:password`
    // userinfo (normal `https://[fd00::1]:8080/path` must stay an ordinary host:port URL).
    if (text.charCodeAt(authorityStart) === 91) {
      const limit = Math.min(n, authorityStart + 1 + 256);
      let close = authorityStart + 1;
      let body = "";
      let closed = false;
      while (close < limit) {
        const c = text.charCodeAt(close);
        if (isWhatwgIgnoredByteCode(c)) {
          close += 1;
          continue;
        }
        if (c === 93) {
          closed = true;
          break;
        }
        body += text[close]!;
        close += 1;
      }
      if (closed && isValidIpv6LiteralBody(body.replace(/(?:%25|%)[A-Za-z0-9._-]+$/, ""))) {
        pos = colon + 1;
        continue;
      }
    }
    // Explicit username scan up to the first userinfo colon on the same line (TAB ignorable).
    let usernameEnd = authorityStart;
    let usernameFailed = false;
    while (usernameEnd < n) {
      const c = text.charCodeAt(usernameEnd);
      if (c === 9) {
        usernameEnd += 1;
        continue;
      }
      if (c === 58) break;
      // R142 v11: the password colon may open the next physical line (cross-line username:password).
      if (c === 10 || c === 13) {
        const nextColon = disruptiveNextLinePasswordColonAt(text, usernameEnd);
        if (nextColon >= 0) { usernameEnd = nextColon; break; }
        usernameFailed = true;
        break;
      }
      if (
        // R142 v11 返工#1 必修-2: apostrophe is RFC 3986 userinfo-legal (e.g. `o'neil`), so it is NOT a
        // username terminator; the whole `o'neil:CANARYP'SS` userinfo must be claimed fail-closed.
        c === 64 || c === 47 || c === 63 || c === 35 || c === 92 || c === 34 || c === 60 || c === 62 ||
        c <= 0x20 || c === 0x7f || (c > 0x7f && /\s/u.test(text[usernameEnd]!))
      ) {
        usernameFailed = true;
        break;
      }
      usernameEnd += 1;
    }
    if (usernameFailed || usernameEnd >= n || text.charCodeAt(usernameEnd) !== 58) {
      pos = Math.max(usernameEnd, colon + 1);
      continue;
    }
    const usernameText = text.slice(authorityStart, usernameEnd).replace(/\t/g, "");
    if (usernameText.length === 0) {
      pos = Math.max(usernameEnd + 1, colon + 1);
      continue;
    }
    const colonPos = usernameEnd;
    // R141-r2 I1: a closed ordinary host:port URL is never reclassified as userinfo. A pure
    // numeric port followed by a boundary (whitespace/end/path/query/fragment/quote/punctuation)
    // wins; only digits directly attached to `@` (no boundary char between) can be a password.
    const portStart = colonPos + 1;
    let digitsEnd = portStart;
    while (digitsEnd < n && isAsciiDigitCode(text.charCodeAt(digitsEnd))) digitsEnd += 1;
    if (digitsEnd > portStart && isRecoveryHostLikeToken(usernameText) && isRecoveryValidWhatwgPort(text.slice(portStart, digitsEnd))) {
      const afterPortCode = digitsEnd < n ? text.charCodeAt(digitsEnd) : -1;
      let portBoundary = afterPortCode === 64 ? false : (
        afterPortCode < 0 || afterPortCode <= 0x20 || afterPortCode === 0x7f || afterPortCode === 47 || afterPortCode === 63 || afterPortCode === 35 ||
        afterPortCode === 92 || afterPortCode === 34 || afterPortCode === 39 || afterPortCode === 60 || afterPortCode === 62 ||
        afterPortCode === 44 || afterPortCode === 59 || afterPortCode === 41 || afterPortCode === 93 || afterPortCode === 125 ||
        afterPortCode === 0x2026
      );
      if (!portBoundary && afterPortCode > 0x7f && /\s/u.test(text[digitsEnd]!)) portBoundary = true;
      if (portBoundary) {
        pos = colon + 1;
        continue;
      }
    }
    const enclosing = getEnclosingContainer(pos);
    const containerMode = enclosing.mode;
    // R141-r8 authoritative lexical shell classification (Contracts A / B / C):
    //   Contract A (Rule 1): `jsonStringClosePos >= 0` iff `pos` sits inside a JSON string belonging
    //     to a complete, balanced, valid RFC 8259 outer JSON object/array or standalone root string.
    //     Always terminates at `jsonStringClosePos` (even at `candidates.length === 0`).
    //   Contract B (Rule 2): `logfmtClosePos >= 0` iff `scheme://` is adjacent to `<ident>="` and
    //     the remainder of the physical line parses strictly as valid single-line logfmt. Terminates
    //     at `logfmtClosePos` whenever `candidates.length > 0` OR the URL has a `/` path or dotted
    //     host (non-credential URL never swallows neighbor fields; bare single-label `user:CANARY`
    //     continues fail-closed).
    //   Contract C (Rules 3 & 4): in bare text (neither Contract A nor B) with `candidates.length > 0`,
    //     a complete valid non-empty RFC 8259 JSON block or bare container close breaks iff no bare
    //     `@host` password continuation follows on the SAME physical line (LF/CRLF ends the window).
    const jsonStringSpan = jsonParser.findValidJsonStringSpan(pos);
    const jsonStringClosePos = jsonStringSpan !== null ? jsonStringSpan.closeQuote : -1;
    const insideJsonString = jsonStringSpan !== null;
    const logfmtClosePos = insideJsonString ? -1 : logfmtValidator.findValidLogfmtClose(pos);
    const insideLogfmtQuote = logfmtClosePos >= 0;
    const insideQuotedShell = insideJsonString || insideLogfmtQuote;
    const usernameHasDot = usernameText.includes(".");
    // R141-r3 unified linear region scan (root fix for R1 / R2b / I1). Every lookup is memoized
    // or monotonic so adversarial floods stay strict O(n).
    const regionStart = colonPos + 1;
    const candidates: RecoveryAtCandidate[] = [];
    let end = regionStart;
    let seenSlashSinceColon = false;
    while (end < n) {
      if (insideJsonString && end === jsonStringClosePos) {
        // Contract A: always end at the closing quote of a valid outer JSON string (even at
        // candidates.length === 0 for FIX-R7-1), UNLESS candidates.length === 0 and the outer JSON
        // block itself is immediately followed on the same line by a bare password `@host`
        // continuation (preserving frozen `see ["https://user:CANARY"] SECRET@host`).
        if (candidates.length > 0 || !atIndex.hasBarePasswordAtAfterOnLine(jsonStringSpan!.blockEnd, jsonParser)) {
          break;
        }
      }
      if (insideLogfmtQuote && end === logfmtClosePos) {
        if (candidates.length > 0 || usernameHasDot || seenSlashSinceColon) break;
      }
      const c = text.charCodeAt(end);
      if (c === 92) {
        let runEnd = end + 1;
        while (runEnd < n && text.charCodeAt(runEnd) === 92) runEnd += 1;
        end = runEnd;
        continue;
      }
      if (c === 47) seenSlashSinceColon = true;
      if (c === 32 || c === 9 || c === 13 || c === 10) {
        // R141-r4 P1: test the fresh-scheme boundary ONCE per contiguous whitespace run, then jump
        // the whole run so every byte is visited a constant number of times -> strict O(n).
        if (recoveryFreshSchemeBoundaryAt(text, end)) break;
        end += 1;
        while (end < n) {
          const rc = text.charCodeAt(end);
          if (rc === 32 || rc === 9 || rc === 13 || rc === 10) end += 1;
          else break;
        }
        continue;
      }
      if (!insideQuotedShell && candidates.length > 0) {
        // Rule 4 (RES-3 + Contract C): bare container close when no same-line bare password tail follows.
        if (
          (((containerMode & 1) !== 0 && c === 125) || ((containerMode & 2) !== 0 && c === 93)) &&
          canBreakAtRecoveryContainerClose(text, end, c, enclosing.braceHasKey, jsonParser, atIndex)
        ) {
          break;
        }
        // Rule 3 (RES-2 + NEW-2 + NEW-3 + NEW-B + Contract C): complete valid non-empty RFC 8259
        // JSON block when no same-line bare password `@host` continuation follows the block.
        if (c === 123 || c === 91) {
          const blk = jsonParser.parseBlock(end);
          if (
            blk !== null &&
            blk.nonEmpty &&
            isRecoveryJsonBlockFollower(text, blk.end) &&
            !atIndex.hasBarePasswordAtAfterOnLine(blk.end, jsonParser)
          ) {
            break;
          }
        }
      }
      if (c === 64 && end + 1 < n && canStartRecoveryCredentialHostCode(text.charCodeAt(end + 1))) {
        const hostToken = readRecoveryCredentialHostToken(text, end + 1);
        if (hostToken !== null) candidates.push({ at: end, hostToken, hostEnd: end + 1 + hostToken.length });
      }
      end += 1;
    }
    let accepted = false;
    if (candidates.length > 0) {
      // R3/I2 unified merge: advance to the farthest legal `@host` unless the next candidate is a
      // standalone independent e-mail, in which case the credential URL ended at the current one.
      let chosen = candidates[0]!;
      for (let ci = 1; ci < candidates.length; ci += 1) {
        const next = candidates[ci]!;
        if (isRecoveryIndependentEmailBoundary(chosen, next, text)) break;
        chosen = next;
      }
      const passwordRaw = text.slice(colonPos + 1, chosen.at);
      const userinfoRaw = text.slice(authorityStart, chosen.at);
      if (
        // R141-r11 (security): a PURE control-whitespace password (`user:\t@host`, `user:\r\n@host`)
        // is still a credential-bearing userinfo. The special-scheme WHATWG scanner already drops
        // TAB/LF/CR and masks `https://user:\t@host`; the recovery scanner must apply the same rule
        // to every transport / DB / MQ scheme instead of stripping the password to nothing and
        // leaving the username exposed. Empty passwords (`user:@host`) keep their existing path.
        passwordRaw.length > 0 &&
        !isRecoveryHostPortProseFalsePositive(userinfoRaw, chosen.hostToken, text.slice(chosen.hostEnd, chosen.hostEnd + 32))
      ) {
        result += text.slice(last, pos) + rawScheme + "://" + credentialPlaceholder + atSeparator;
        last = chosen.at + 1;
        accepted = true;
      }
    }
    pos = accepted ? last : Math.max(end, colon + 1);
  }
  return last === 0 ? text : result + text.slice(last);
}
/**
 * R142 v11 Rule 1 (structural line boundary for the special-scheme authority scan): at a physical
 * LF/CR, the scan may continue ONLY for a genuine unclosed-credential continuation. It must STOP
 * for a complete host, an already-masked authority, a port-mention, or an independent next-line
 * mention/e-mail — so the next line is never folded into userinfo. No token/host shape guessing:
 * the decision uses the next line's leading `@`/`:digit`/`:password` grammar and whether the
 * authority so far already carries an unclosed `@` or username:password colon.
 */
function specialLineContinuesCredential(text: string, authorityStart: number, breakPos: number): boolean {
  const n = text.length;
  let i = breakPos;
  while (i < n && (text.charCodeAt(i) === 10 || text.charCodeAt(i) === 13)) i += 1;
  while (i < n && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i += 1;
  if (i >= n) return false;
  const first = text.charCodeAt(i);
  // Next line beginning with '@' is an independent mention/e-mail/host line (Rule 1 claims the
  // bare-authority case upstream); never fold it into this URL's userinfo.
  if (first === 64) return false;
  const content = text.slice(authorityStart, breakPos);
  if (first === 58) {
    // `:password@host` continuation only when a NON-numeric token runs to '@'; `:80@...` is a port.
    let j = i + 1;
    while (j < n) {
      const c = text.charCodeAt(j);
      if (c === 64 || c <= 0x20 || c === 0x7f || c === 47 || c === 63 || c === 35) break;
      j += 1;
    }
    const tok = text.slice(i + 1, j);
    return j < n && text.charCodeAt(j) === 64 && tok.length > 0 && !/^[0-9]+$/.test(tok);
  }
  // Otherwise continue only if the authority so far is an unclosed userinfo: a raw '@', or a
  // username:password colon whose tail is not a pure numeric port (empty tail = password continues).
  if (content.includes("@")) return true;
  const lastColon = content.lastIndexOf(":");
  if (lastColon >= 0) {
    const afterColon = content.slice(lastColon + 1).replace(/\t/g, "");
    if (afterColon.length === 0 || !/^[0-9]+$/.test(afterColon)) return true;
  }
  // Credential continuation across the break: the next line carries `@host` WITH URL structure
  // (a bracketed host literal, or a path/port/query/fragment after the host), e.g. the ignored-byte
  // split username `TOK\rENUSER@[fd00::1]/a`. An independent next-line e-mail (`user@example.com`,
  // no URL structure after the host) does NOT continue, so a complete line-end host is never folded
  // into the next line. This is URL grammar (structural), not token/host shape guessing.
  let j = i;
  while (j < n) {
    const c = text.charCodeAt(j);
    if (c === 10 || c === 13) return false;
    if (c === 64) {
      const afterAt = j + 1;
      if (afterAt < n && text.charCodeAt(afterAt) === 91) return true; // bracketed host literal
      let k = afterAt;
      while (k < n) {
        const hc = text.charCodeAt(k);
        if (hc === 47 || hc === 58 || hc === 63 || hc === 35 || hc === 92) return true;
        if (hc === 10 || hc === 13 || hc <= 0x20 || hc === 0x7f) break;
        if (hc === 34 || hc === 39 || hc === 60 || hc === 62 || hc === 44 || hc === 59 || hc === 96) break;
        k += 1;
      }
      return false;
    }
    if (c <= 0x20 || c === 0x7f) return false;
    if (c === 47 || c === 63 || c === 35 || c === 92) return false;
    if (c === 34 || c === 39 || c === 60 || c === 62 || c === 44 || c === 59 || c === 96) return false;
    j += 1;
  }
  return false;
}

function redactSpecialUrlUserinfo(text: string, credentialPlaceholder: string, atSeparator: string, colonToken: string = ":", preserveLegacyBracket: boolean = true): string {
  const n = text.length;
  let result = "";
  let last = 0;
  let pos = 0;
  while (pos < n) {
    const code = text.charCodeAt(pos);
    if (!isAsciiAlphaCode(code)) {
      pos += 1;
      continue;
    }
    // A special scheme starts at a token boundary, not in the middle of a longer scheme/word.
    const prevCode = pos > 0 ? text.charCodeAt(pos - 1) : -1;
    if (prevCode >= 0 && !isWhatwgIgnoredByteCode(prevCode) && isUrlSchemeCode(prevCode, false)) {
      pos += 1;
      continue;
    }
    // Read the scheme with TAB ignored inside the token and CR/LF handled by the R2 line-boundary
    // helper: a fresh known scheme on the next line is never swallowed by a previous log word.
    const schemeRead = readRecoverySchemeCandidate(text, pos);
    const rawScheme = schemeRead.rawScheme;
    const k = schemeRead.k;
    const colon = schemeRead.colon;
    if (text.charCodeAt(colon) !== 58) {
      pos = Math.max(k, pos + 1);
      continue;
    }
    const lowerScheme = rawScheme.toLowerCase();
    if (!WHATWG_SPECIAL_URL_SCHEMES.has(lowerScheme)) {
      pos = colon + 1;
      continue;
    }
    // Special-scheme separators after ':': zero or more '/', '\' interleaved with ignored bytes.
    let authorityStart = colon + 1;
    let separatorCount = 0;
    let separatorHasIgnored = false;
    while (authorityStart < n) {
      const c = text.charCodeAt(authorityStart);
      if (isWhatwgIgnoredByteCode(c)) {
        separatorHasIgnored = true;
        authorityStart += 1;
        continue;
      }
      if (c === 47 || c === 92) {
        separatorCount += 1;
        authorityStart += 1;
        continue;
      }
      break;
    }
    // Authority: up to '/', '\', '?', '#', unignored whitespace/control. Ignored bytes inside
    // userinfo are skipped but remain inside the replaced span. The LAST '@' delimits userinfo.
    let scan = authorityStart;
    let lastAt = -1;
    while (scan < n) {
      const c = text.charCodeAt(scan);
      // R142 v11: TAB stays a WHATWG-ignored byte WITHIN the physical line (same-line behaviour is
      // unchanged from b378). LF/CR are physical line boundaries: continue only for a genuine
      // unclosed-credential continuation, otherwise stop so the next line is never merged.
      if (c === 9) { scan += 1; continue; }
      if (c === 10 || c === 13) {
        if (specialLineContinuesCredential(text, authorityStart, scan)) { scan += 1; continue; }
        break;
      }
      if (c === 47 || c === 92 || c === 63 || c === 35) break;
      if (c <= 0x20 || c === 0x7f) break;
      // R141-r2 I1: raw quotes / brackets / structural separators are never valid URL authority
      // bytes; stopping here keeps a closed ordinary URL inside JSON from swallowing the next
      // field's `@host` as if it were a credential userinfo.
      if (c === 34 || c === 39 || c === 60 || c === 62 || c === 123 || c === 125 || c === 44 || c === 59 || c === 96) break;
      if (c === 64) lastAt = scan;
      else if (c > 0x7f && /\s/u.test(text[scan]!)) break;
      scan += 1;
    }
    if (lastAt < 0) {
      pos = Math.max(scan, colon + 1);
      continue;
    }
    let hasVisibleUserinfo = false;
    let hasColonInUserinfo = false;
    let hasIgnoredInUserinfo = false;
    for (let p = authorityStart; p < lastAt; p += 1) {
      const c = text.charCodeAt(p);
      if (isWhatwgIgnoredByteCode(c)) {
        hasIgnoredInUserinfo = true;
        continue;
      }
      hasVisibleUserinfo = true;
      if (c === 58) hasColonInUserinfo = true;
    }
    if (!hasVisibleUserinfo) {
      pos = lastAt + 1;
      continue;
    }
    // R98-r3 R2-02/R2-03: inspect the host after the LAST '@', skipping WHATWG ignored bytes.
    const bracketHost = bracketedHostAfterAt(text, lastAt);
    const alreadyRenderedCredential = text.slice(authorityStart, lastAt) === credentialPlaceholder;
    // R98-r4 R3-01: legacy no-ignored compatibility requires scheme, separators, userinfo AND
    // bracket host to contain zero WHATWG ignored bytes (rawScheme equality also proves the
    // scheme-to-colon region had none).
    const legacyCompatibilityIgnoredFree = text.slice(pos, colon) === rawScheme && !separatorHasIgnored &&
      !hasIgnoredInUserinfo && !bracketHost.hasIgnored;
    // Already-rendered canonical mask `scheme://<credentialPlaceholder>@host` (non-file, no
    // ignored bytes): leave it for the literal `://` rule at the structured stage AFTER paths.
    // Keeping the literal '@' during the path stage preserves the configured network authority
    // placeholder exemption (`https://[REDACTED]@<INTERNAL_HOST>/x`) across convergence passes.
    // This ONLY skips the already-rendered placeholder; every raw userinfo (including ordinary
    // canonical `https://u:p@host` and multi-'@' forms) is handled uniformly below by last '@'.
    if (
      lowerScheme !== "file" && separatorCount === 2 && authorityStart === colon + 3 &&
      text.charCodeAt(colon + 1) === 47 && text.charCodeAt(colon + 2) === 47 &&
      text.slice(pos, colon) === rawScheme && !hasIgnoredInUserinfo &&
      alreadyRenderedCredential
    ) {
      pos = lastAt + 1;
      continue;
    }
    // Legacy compatibility shape ONLY for a no-ignored, non-password userinfo followed by an
    // unclosed/invalid bracketed token (`file:///foo@[bar]`, `https:\\user@[secret-...`).
    // R98-r4 R3-01: ANY ignored byte in scheme/separators/userinfo/host defeats the skip and
    // fails closed below; legacy `redactCredentialText` is strict for every non-file special
    // scheme even without ignored bytes. Valid IPv6 never reaches this compatibility branch.
    if (
      bracketHost.bracketed && !bracketHost.validIpv6 && !hasColonInUserinfo &&
      legacyCompatibilityIgnoredFree && !alreadyRenderedCredential && (preserveLegacyBracket || lowerScheme === "file")
    ) {
      pos = lastAt + 1;
      continue;
    }
    // WHATWG file URLs with 3+ separators are path-style (`file:///path`), not authority userinfo.
    // Preserve that legacy whole-path masking (e.g. `file:///foo@example.com` old contracts),
    // unless an explicit user:password colon proves credentials are present or the host is a
    // valid bracketed IPv6 literal carrying a token-shaped userinfo.
    if (lowerScheme === "file" && separatorCount >= 3 && !hasColonInUserinfo && !bracketHost.validIpv6 && legacyCompatibilityIgnoredFree && !alreadyRenderedCredential) {
      pos = lastAt + 1;
      continue;
    }
    result += text.slice(last, pos) + rawScheme + (lowerScheme === "file" ? colonToken : ":") + "//" + credentialPlaceholder + atSeparator;
    last = lastAt + 1;
    pos = last;
  }
  return last === 0 ? text : result + text.slice(last);
}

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

/**
 * R141-r13 FIX-R12-2 / R141-r14 FIX-1: opening-quote boundary dedicated to quoted "@..."
 * mentions. Deliberately NOT `isEmailLeftBreak`: that e-mail boundary includes closing
 * delimiters `) ] > "` which are unsafe here. Glued identifier characters (alice'"@...,
 * alice{"@..., user(1)"@...) never qualify.
 *
 * R141-r14 root cause: `{` and `'` are CONTEXT WRAPPERS — ANY consecutive run of them is
 * transparent (`x='{"@scope/pkg"}'`, `const s = '{"@alice"}'`, `{{"@alice"}}`, `{{{{{...`).
 * The boundary is decided by the first non-wrapper character to the left, precomputed once
 * in O(n) as `nonWrapperLeftPos` by redactEmailsByBoundary, so every query is strict O(1)
 * and a wrapper flood can never cause quadratic backtracking. When the whole prefix back
 * to the context start consists of wrappers only (j < minStart), the boundary is clean.
 */
const QUOTED_MENTION_ASCII_OPENERS: ReadonlySet<string> = new Set([",", ";", ":", "(", "[", "<", "="]);

function isQuotedMentionLeftBoundary(
  text: string,
  qStart: number,
  minStart: number,
  nonWrapperLeftPos: Int32Array,
): boolean {
  if (qStart < minStart) return false;
  if (qStart === minStart) return true;
  // O(1): skip the whole wrapper run via the precomputed table. For a non-wrapper left
  // neighbour j === qStart-1, so this is exactly the direct whitespace/opener/CJK check;
  // for `{`/`'` runs it lands on the first non-wrapper (or -1 before the text start).
  const j = nonWrapperLeftPos[qStart - 1]!;
  if (j < minStart) return true;
  const left = text[j]!;
  return EMAIL_WHITESPACE_RE.test(left) || QUOTED_MENTION_ASCII_OPENERS.has(left) || EMAIL_CJK_STOPS.has(left);
}

/**
 * R141-r14 REQ-1/REQ-2: strict fail-closed whitelist for the character immediately RIGHT
 * of a closing quote (both non-JSON `"` and JSON escaped `\"`, fully symmetric). Allowed:
 * physical line breaks / whitespace, structural closers/separators `,;:)]}>.?`, Chinese
 * stop punctuation. EVERY other character — all RFC-5322 atext and glue symbols
 * `! # $ % & * + - / = _ \ { | ~`, letters, digits, `"`, `\`, backtick, ... — taints the
 * parity context. The JSON escaped side additionally allows the unescaped outer JSON
 * string closing delimiter `"` directly after a clean escaped close.
 *
 * R141-r15 FIX-R14-1: `@` is NOT a blanket right edge. A closing quote glued to `@` is
 * the quoted local part of an e-mail (`"alice smith"@example.com`) ONLY when that `@` is
 * genuinely consumed as a valid right end by the main "@" scanner (real domain run,
 * `[...]` domain literal, bare IPv6 — including the JSON-channel clamp and the
 * odd-backslash pullback that can shrink the span to an EMPTY domain). A bare `@`
 * (followed by whitespace/`,`/`:`/TAB/EOF/`[` at line end, or an escaped `\"` empty
 * domain) is never consumed, so it must taint fail-closed; otherwise a later quoted
 * local part on the same line leaks. The consumption test below mirrors the @-loop end
 * computation exactly (isEmailRightEndConsumed). The `'` wrapper branch deliberately
 * does NOT inherit any `@` allowance: `'"a"'@ alice "@example.com"` taints.
 *
 * Wrapper-closer symmetry (FIX-1 companion): `'` is the single-quote context WRAPPER.
 * A closing quote followed by `'` stays clean only when that `'` actually closes the
 * wrapper context cleanly — i.e. the character after the `'` is itself a clean right
 * edge (or end of text, or the outer JSON delimiter on the escaped side). This keeps the
 * frozen wrapped mentions `root='"@alice"'` / `'"@alice"'` / `{"note":"x='\"@alice\"'"}`
 * intact while `"a"'alice "@example.com"` (apostrophe glued into a word) still taints.
 * Strict O(1): at most two characters are inspected, never a backtracking scan.
 */
const QUOTE_CLOSE_RIGHT_STRUCTURAL: ReadonlySet<string> = new Set([",", ";", ":", ")", "]", "}", ">", ".", "?"]);

function isCleanQuoteRightEdge(ch: string): boolean {
  return EMAIL_WHITESPACE_RE.test(ch) || QUOTE_CLOSE_RIGHT_STRUCTURAL.has(ch) || EMAIL_CJK_STOPS.has(ch);
}

/**
 * R141-r15 FIX-R14-1: whether the main "@" scanner genuinely consumes a right end at
 * `at` (i.e. computes `end > at + 1`). Mirrors the @-loop end computation EXACTLY:
 * ordinary domain right-run, `[...]` domain literal through the next UNESCAPED `]`
 * (physical line end / JSON closing delimiter when unclosed), bare IPv6 via the bounded
 * findBareIpv6End, and the JSON-channel clamp plus odd-backslash-run pullback that can
 * shrink the span to an empty domain. The @-loop's placeholder-prefix sub-branch is
 * provably irrelevant to this boolean: it only fires when a glued non-delimiter tail
 * follows the placeholder, and then end >= afterPlaceholder > at+1 always — it can
 * never flip consumed/unconsumed. Bounded O(1) per query (findBareIpv6End inspects at
 * most 45 characters; the run/bracket/line arrays are precomputed in O(n)).
 */
function isEmailRightEndConsumed(
  text: string,
  at: number,
  rightRunEnd: Int32Array,
  nextCloseBracket: Int32Array,
  lineEndAt: Int32Array,
  jsonSpan: RecoveryJsonStringSpan | null,
): boolean {
  const n = text.length;
  if (at + 1 >= n) return false;
  const next = text[at + 1]!;
  let end = -1;
  if (next === "[") {
    if (jsonSpan !== null) {
      const jsonCloseLimit = jsonSpan.closeQuote;
      const firstClose = nextCloseBracket[at + 1]!;
      end = firstClose >= 0 && firstClose < jsonCloseLimit ? firstClose + 1 : jsonCloseLimit;
    } else {
      const firstClose = nextCloseBracket[at + 1]!;
      end = firstClose >= 0 ? firstClose + 1 : lineEndAt[at + 1]!;
    }
  } else {
    const bareIpv6End = findBareIpv6End(text, at + 1);
    if (bareIpv6End > at + 1) {
      end = bareIpv6End >= n ? n : Math.max(bareIpv6End, rightRunEnd[bareIpv6End]!);
    } else if (!isEmailRightBreak(next)) {
      end = rightRunEnd[at + 1]!;
    }
  }
  if (jsonSpan !== null && end > at + 1) {
    if (end > jsonSpan.closeQuote) end = jsonSpan.closeQuote;
    if (end < jsonSpan.closeQuote && text.charCodeAt(end) === 34) {
      let runStart = end - 1;
      while (runStart >= at + 1 && text.charCodeAt(runStart) === 92) runStart -= 1;
      if ((end - 1 - runStart) % 2 === 1) end = runStart + 1;
    }
  }
  return end > at + 1;
}

function isCleanQuoteCloseRight(
  text: string,
  pos: number,
  escaped: boolean,
  rightRunEnd: Int32Array,
  nextCloseBracket: Int32Array,
  lineEndAt: Int32Array,
  jsonParser: RecoveryJsonParser,
): boolean {
  const n = text.length;
  if (pos + 1 >= n) return true;
  const right = text[pos + 1]!;
  if (isCleanQuoteRightEdge(right)) return true;
  if (escaped && right === "\"") return true;
  if (right === "@") {
    // Clean ONLY when this @ is a real consumed e-mail right end; bare @ taints.
    return isEmailRightEndConsumed(
      text, pos + 1, rightRunEnd, nextCloseBracket, lineEndAt,
      jsonParser.findValidJsonStringSpan(pos + 1),
    );
  }
  if (right === "'") {
    if (pos + 2 >= n) return true;
    const after = text[pos + 2]!;
    return isCleanQuoteRightEdge(after) || (escaped && after === "\"");
  }
  return false;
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

function isHexDigitCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

/** Count colon-separated IPv6 groups in one side of a "::" split, or -1 when malformed. */
function countIpv6Groups(part: string, allowIpv4Tail: boolean): number {
  if (part === "") return 0;
  const pieces = part.split(":");
  let groups = 0;
  for (let i = 0; i < pieces.length; i += 1) {
    const piece = pieces[i]!;
    if (piece === "") return -1;
    if (i === pieces.length - 1 && allowIpv4Tail && piece.includes(".")) {
      if (!isValidIpv4(piece)) return -1;
      groups += 2;
      continue;
    }
    if (!/^[0-9A-Fa-f]{1,4}$/.test(piece)) return -1;
    groups += 1;
  }
  return groups;
}

/**
 * Strict unbracketed IPv6 grammar used only to extend an e-mail's right span. Accepts the full
 * 8-group form, any single "::" compression (including `::1`), and a dotted IPv4 tail.
 * Rejects ordinary host:port text and partial colon runs such as 12:30:45.
 */
function isValidBareIpv6(raw: string): boolean {
  if (raw.length === 0 || raw.length > 45) return false;
  const halves = raw.split("::");
  if (halves.length > 2) return false;
  if (halves.length === 2) {
    const left = countIpv6Groups(halves[0]!, false);
    const right = countIpv6Groups(halves[1]!, true);
    if (left < 0 || right < 0) return false;
    return left + right < 8;
  }
  return countIpv6Groups(raw, true) === 8;
}

function isBareIpv6LiteralCode(code: number): boolean {
  return isHexDigitCode(code) || code === 58 || code === 46; // hex, ':', '.'
}

/**
 * End (exclusive) of a valid bare IPv6 literal starting at `start`, or -1. A valid textual
 * IPv6 address is at most 45 characters, so only a bounded window is inspected; longest valid
 * prefix wins, which also lets a trailing sentence period or glued prose fall through to the
 * ordinary right-run extension. O(1) bounded work per "@", linear overall.
 */
function findBareIpv6End(text: string, start: number): number {
  const n = text.length;
  if (start >= n) return -1;
  const first = text.charCodeAt(start);
  if (!(isHexDigitCode(first) || first === 58)) return -1;
  const limit = Math.min(n, start + 45);
  let runEnd = start;
  while (runEnd < limit && isBareIpv6LiteralCode(text.charCodeAt(runEnd))) runEnd += 1;
  for (let end = runEnd; end > start; end -= 1) {
    if (isValidBareIpv6(text.slice(start, end))) return end;
  }
  return -1;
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

  // Parity of the backslash run immediately before each position. In a domain literal a "]"
  // preceded by an odd number of backslashes is escaped quoted-pair content, never the close.
  const backslashParityBefore = new Uint8Array(n);
  let backslashParity = 0;
  for (let pos = 0; pos < n; pos += 1) {
    backslashParityBefore[pos] = backslashParity;
    if (text.charCodeAt(pos) === 92) backslashParity ^= 1;
    else backslashParity = 0;
  }

  // R141-r14 FIX-1: first non-wrapper index at/left of each position, skipping any
  // consecutive run of the context wrappers `{` and `'`. Single O(n) pass; every later
  // quoted-mention left-boundary query is strict O(1) (nested-wrapper flood DoS immune).
  const nonWrapperLeftPos = new Int32Array(n);
  for (let pos = 0; pos < n; pos += 1) {
    const ch = text[pos]!;
    if (ch === "{" || ch === "'") nonWrapperLeftPos[pos] = pos > 0 ? nonWrapperLeftPos[pos - 1]! : -1;
    else nonWrapperLeftPos[pos] = pos;
  }

  // next UNESCAPED "]" at/after pos on the same physical line, or -1.
  const nextCloseBracket = new Int32Array(n);
  nextCloseBracket.fill(-1);
  let closeBracket = -1;
  for (let pos = n - 1; pos >= 0; pos -= 1) {
    const code = text.charCodeAt(pos);
    if (isPhysicalLineBreakCode(code)) closeBracket = -1;
    else if (code === 93 && backslashParityBefore[pos] === 0) closeBracket = pos;
    nextCloseBracket[pos] = closeBracket;
  }

  // Pair unescaped double quotes. quoteOpenFor[closingQuote] = paired opening quote, or -1.
  const quoteOpenFor = new Int32Array(n);
  quoteOpenFor.fill(-1);
  // R141-r13 FIX-R12-1 / R141-r14 REQ-1/REQ-2/REQ-3: a quote pair is trustworthy only when
  // untainted. Two independent parity contexts are tracked in this single pass:
  //   - non-JSON: `nonJsonParityTainted`, forward-only on the physical line, reset at newline;
  //   - JSON escaped content: `escapedParityTainted`, forward-only inside one raw JSON string
  //     (reset at every unescaped `"` delimiter or physical line break).
  // Taint sources (fail-closed, no blacklist):
  //   - pushing an opening quote outside the dedicated quoted-mention boundary;
  //   - an EMPTY pair (`""` non-JSON / `\"\"` escaped, zero content bytes) — always, and such
  //     a pair is never recorded as a clean matched opener;
  //   - a closing quote whose right neighbour is outside the strict whitelist
  //     (isCleanQuoteCloseRight; the escaped side also allows the outer unescaped `"`);
  //   - any escaped quote in a backslash run >= 3 (escaped side);
  //   - REQ-3: any odd-backslash escaped quote OUTSIDE a valid JSON string (non-JSON side).
  // ONLY an untainted opening quote that later closes cleanly is recorded as a clean matched
  // opener: `matchedCleanOpenQuote` (non-JSON, indexed by opener) and
  // `matchedCleanOpenEscapedQuote` (JSON escaped content, contains opener positions). The
  // closing->opening map for JSON quoted local parts likewise records clean pairs only.
  // R141-r14 REQ-3: the SAME O(n) memoized recovery JSON parser instance is created before
  // the pairing loop and reused by the "@" loop below — zero repeated parsing overhead.
  const jsonParser = createRecoveryJsonParser(text);
  const matchedCleanOpenQuote = new Uint8Array(n);
  const matchedCleanOpenEscapedQuote = new Set<number>();
  const escapedQuoteOpeningFor = new Map<number, number>();
  const escapedQuoteBackslashRun = new Uint8Array(n);
  const escapedQuoteStack: number[] = [];
  const openQuotes: number[] = [];
  let nonJsonParityTainted = false;
  let escapedParityTainted = false;
  let escapedStringContentStart = 0;
  let backslashRun = 0;
  for (let pos = 0; pos < n; pos += 1) {
    const code = text.charCodeAt(pos);
    // Quoted local parts never span physical lines; an opening quote on a previous line is not
    // a valid pair closing here (the unmatched case masks to THIS line's start). Both parity
    // contexts restart at a physical line break.
    if (isPhysicalLineBreakCode(code)) {
      openQuotes.length = 0;
      escapedQuoteStack.length = 0;
      nonJsonParityTainted = false;
      escapedParityTainted = false;
      escapedStringContentStart = pos + 1;
      backslashRun = 0;
      continue;
    }
    if (code === 92) {
      backslashRun += 1;
      continue;
    }
    if (code === 34) {
      if (backslashRun % 2 === 0) {
        // An unescaped quote is a raw JSON string delimiter boundary (also a normal non-JSON
        // quote): both the escaped-parity stack and its taint belong to the string just ended.
        escapedQuoteStack.length = 0;
        escapedParityTainted = false;
        escapedStringContentStart = pos + 1;
        if (openQuotes.length > 0) {
          const opened = openQuotes.pop()!;
          quoteOpenFor[pos] = opened;
          // R141-r14 REQ-1(a): an empty pair `""` has zero content and can never be a
          // trustworthy mention delimiter — taint unconditionally, never record it clean.
          if (opened + 1 === pos) nonJsonParityTainted = true;
          // R141-r14 REQ-1(b): strict right whitelist (fail-closed) replaces the former
          // alnum/`"` blacklist; forward taint protects later quotes on this line.
          // R141-r15 FIX-R14-1: right `@` is clean only when genuinely consumed.
          if (!isCleanQuoteCloseRight(text, pos, false, rightRunEnd, nextCloseBracket, lineEndAt, jsonParser)) nonJsonParityTainted = true;
          if (!nonJsonParityTainted) matchedCleanOpenQuote[opened] = 1;
        } else {
          if (!isQuotedMentionLeftBoundary(text, pos, lineStartAt[pos]!, nonWrapperLeftPos)) nonJsonParityTainted = true;
          openQuotes.push(pos);
        }
      } else {
        // Odd backslash run: JSON string content's escaped quote token. Runs >= 3 are ambiguous
        // raw parity pollution for the rest of this string; store only the distinction we need.
        escapedQuoteBackslashRun[pos] = backslashRun === 1 ? 1 : 3;
        if (backslashRun >= 3) escapedParityTainted = true;
        // R141-r14 REQ-3: an escaped quote token OUTSIDE any valid JSON string is mixed
        // escape pollution on the non-JSON line — taint it (naturally reset at newline).
        // Inside a valid JSON string it stays on the escaped-parity channel only, so legal
        // mentions later on the same line outside JSON are never collateral-damaged.
        if (jsonParser.findValidJsonStringSpan(pos) === null) nonJsonParityTainted = true;
        if (escapedQuoteStack.length > 0) {
          const opened = escapedQuoteStack.pop()!;
          // R141-r14 REQ-2(a): an empty escaped pair `\"\"` (zero content bytes) always
          // taints and is never recorded as a clean matched opener.
          if (opened + 2 === pos) escapedParityTainted = true;
          // R141-r14 REQ-2(b): the SAME strict right whitelist as the non-JSON side; the
          // unescaped outer JSON string closing delimiter `"` may directly follow.
          // R141-r15 FIX-R14-1: right `@` is clean only when genuinely consumed.
          if (!isCleanQuoteCloseRight(text, pos, true, rightRunEnd, nextCloseBracket, lineEndAt, jsonParser)) escapedParityTainted = true;
          if (!escapedParityTainted) {
            matchedCleanOpenEscapedQuote.add(opened);
            escapedQuoteOpeningFor.set(pos, opened);
          }
        } else {
          // The escaped token logically starts at its backslash; a run >= 3 already tainted.
          if (!isQuotedMentionLeftBoundary(text, pos - 1, escapedStringContentStart, nonWrapperLeftPos)) escapedParityTainted = true;
          escapedQuoteStack.push(pos);
        }
      }
    }
    backslashRun = 0;
  }

  // R141-r11: valid complete JSON strings are authoritative lexical shells. Only queried info is
  // used to keep every replacement strictly INSIDE a string's content (never across its `"`
  // delimiters) and to respect JSON backslash escapes at the span edges.
  // R141-r14: jsonParser was created before the quote-pairing loop (REQ-3) and is reused here.
  const diff = new Int32Array(n + 1);
  const allowedOriginal: Array<{ start: number; end: number }> = [];
  let at = text.indexOf("@");
  while (at >= 0) {
    const jsonSpan = jsonParser.findValidJsonStringSpan(at);
    let start = -1;
    if (at > 0) {
      const prev = text[at - 1]!;
      if (prev === "\"") {
        const paired = quoteOpenFor[at - 1]!;
        if (jsonSpan !== null) {
          if (at - 1 === jsonSpan.openQuote) {
            // `"@...` : the quote is this JSON string's opening delimiter, so the "@" has no
            // local part at all. Never walk back to the physical line start across JSON fields.
            start = -1;
          } else if (escapedQuoteOpeningFor.has(at - 1)) {
            // R141-r13: at-1 is a CLOSING escaped content quote of an UNTAINTED clean pair in
            // this same raw JSON string; absorb from its paired opening backslash through the
            // domain so no orphan backslash can corrupt the JSON string (quoted-local form).
            start = escapedQuoteOpeningFor.get(at - 1)! - 1;
          } else {
            // R141-r13 FIX-R12-1 JSON side: at-1 is an opening or single escaped content quote.
            // Only an escaped token that is exactly the first content byte (`\"` with one
            // backslash), or a CLEAN matched escaped opener at a dedicated left boundary, is a
            // real mention delimiter. Everything else fails closed from the first content byte:
            // zero leak and the outer JSON string delimiters stay intact / strictly valid.
            const openingAtContentStart = at - 2 === jsonSpan.openQuote + 1 && escapedQuoteBackslashRun[at - 1] === 1;
            const openingCleanlyPaired = matchedCleanOpenEscapedQuote.has(at - 1);
            start = openingAtContentStart || openingCleanlyPaired ? -1 : jsonSpan.openQuote + 1;
          }
        } else if (paired >= 0 && matchedCleanOpenQuote[paired] === 1) {
          // A closing quote masks its quoted local part only when the opener was itself clean and
          // the pair closed cleanly; tainted parity falls through to the fail-closed line start.
          start = paired;
        } else if (matchedCleanOpenQuote[at - 1] === 1) {
          // R141-r13 FIX-R12-2: outside JSON an UNTAINTED opening quote that closed cleanly is
          // a real mention delimiter only if it passed the dedicated boundary when pushed
          // (start of line, whitespace, opening/separator, Chinese punctuation, or contextual
          // `{`/`'` wrapper runs of any depth, R141-r14 FIX-1). This never includes ASCII
          // `) ] > " \` or a glued identifier.
          start = -1;
        } else {
          // Including tainted pairs: fail closed to the physical line start.
          start = lineStartAt[at]!;
        }
      } else if (!isEmailLeftBreak(prev)) {
        start = leftRunStart[at - 1]!;
      }
    }
    let end = -1;
    if (at + 1 < n) {
      const next = text[at + 1]!;
      if (next === "[") {
        // R3-修复引入-1 (solution 2): the old startsWith(placeholder) SKIP is DELETED. A raw source
        // "alice@[邮箱已隐藏]" / "alice@[MAIL]" is byte-identical to a rendered placeholder, so any
        // skip leaked the local part. Every "@[...]" is therefore masked fail-closed as a domain
        // literal through its next UNESCAPED "]" (or the physical line end when unclosed). The ONLY
        // remaining placeholder awareness: a real literal may merely START with the configured
        // placeholder text and carry a glued NON-delimiter tail before its true close; in that case
        // close at the next unescaped "]" AFTER the prefix so the glued tail cannot leak either.
        if (jsonSpan !== null) {
          // Inside a valid JSON string an unclosed domain literal stops at the string's closing
          // delimiter instead of the physical line end, so the JSON shell stays intact.
          const jsonCloseLimit = jsonSpan.closeQuote;
          const firstClose = nextCloseBracket[at + 1]!;
          end = firstClose >= 0 && firstClose < jsonCloseLimit ? firstClose + 1 : jsonCloseLimit;
          if (text.startsWith(placeholder, at + 1)) {
            const afterPlaceholder = at + 1 + placeholder.length;
            const after = afterPlaceholder < n ? text[afterPlaceholder] : undefined;
            if (after !== undefined && !isEmailRightBreak(after)) {
              const close = afterPlaceholder < n ? nextCloseBracket[afterPlaceholder]! : -1;
              end = close >= 0 && close < jsonCloseLimit ? close + 1 : jsonCloseLimit;
            }
          }
        } else {
          const firstClose = nextCloseBracket[at + 1]!;
          end = firstClose >= 0 ? firstClose + 1 : lineEndAt[at + 1]!;
          if (text.startsWith(placeholder, at + 1)) {
            const afterPlaceholder = at + 1 + placeholder.length;
            const after = afterPlaceholder < n ? text[afterPlaceholder] : undefined;
            if (after !== undefined && !isEmailRightBreak(after)) {
              const close = afterPlaceholder < n ? nextCloseBracket[afterPlaceholder]! : -1;
              end = close >= 0 ? close + 1 : lineEndAt[at + 1]!;
            }
          }
        }
      } else {
        const bareIpv6End = findBareIpv6End(text, at + 1);
        if (bareIpv6End > at + 1) {
          // Claim the whole unbracketed IPv6 literal plus any ordinary right-run tail glued to
          // it (e.g. trailing `}`), but never stop at its first colon and leak `:3456:...`.
          end = bareIpv6End >= n ? n : Math.max(bareIpv6End, rightRunEnd[bareIpv6End]!);
        } else if (!isEmailRightBreak(next)) {
          end = rightRunEnd[at + 1]!;
        }
      }
    }
    if (jsonSpan !== null && end > at + 1) {
      if (end > jsonSpan.closeQuote) end = jsonSpan.closeQuote;
      // A right run may have swallowed the backslash of a following JSON escape `\"` (content
      // quote). Leave the whole backslash run outside the replaced span; otherwise the orphaned
      // `"` would terminate the JSON string early and break the document.
      if (end < jsonSpan.closeQuote && text.charCodeAt(end) === 34) {
        let runStart = end - 1;
        while (runStart >= at + 1 && text.charCodeAt(runStart) === 92) runStart -= 1;
        if ((end - 1 - runStart) % 2 === 1) end = runStart + 1;
      }
    }
    if (start >= 0 && end > at + 1) {
      // The allowlist applies to the whole candidate span, never to a sub-token. An allowed
      // P2 coordinate is parked behind an opaque marker so later network/long-run heuristics
      // cannot rewrite it; it is restored only after every recognizer has finished.
      // R98-C5: reject oversized candidates by length BEFORE slicing; the allowlist only accepts
      // spans <= 256, so repeated "@" in a huge break-free run never materialises O(n) strings.
      if (end - start <= 256 && isAllowedPackageCoordinate(text.slice(start, end))) {
        allowedOriginal.push({ start, end });
      } else {
        // Solution 2: a residual "@" immediately left of the masked span (x@"a"@example.com masks
        // the quoted local part from its opening quote, leaving "x@") is absorbed together with its
        // whole left non-delimiter run (leftRunStart crosses any further chained "@"), so no half
        // "x@" survives and the first pass already emits a fixed point.
        if (start > 0 && text[start - 1] === "@") {
          start = leftRunStart[start - 1]!;
        }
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
  // R98-C5: `masked` is already sorted/disjoint from the difference-array sweep, and
  // `allowedOriginal` arrives in nondecreasing start order with the "@" cursor. A single
  // two-pointer pass therefore replaces the former per-allowed `masked.some(...)` rescan
  // (O(allowed × masked)) plus comparison sort; output order/contents are unchanged.
  const allowed: Array<{ start: number; end: number }> = [];
  let maskedCursor = 0;
  for (const candidate of allowedOriginal) {
    while (maskedCursor < masked.length && masked[maskedCursor]!.end <= candidate.start) maskedCursor += 1;
    const blocker = maskedCursor < masked.length ? masked[maskedCursor]! : null;
    if (blocker !== null && candidate.start < blocker.end && candidate.end > blocker.start) continue;
    allowed.push(candidate);
  }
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

/** R98-C5: O(1) equivalent of `/^\.\d/` on the tail after a match, without slicing the tail. */
function isDotDigitAt(text: string, pos: number): boolean {
  const dot = text.charCodeAt(pos);
  const digit = text.charCodeAt(pos + 1);
  return dot === 46 && digit >= 48 && digit <= 57;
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
  // Keep version-like dotted numbers: v1.2.3.4 / @1.2.3.4 / version 10.0.0.7 / 1.2.3.4.5.
  if (/[vV@]$/.test(before)) return false;
  if (/(?:version|ver|release|build|v)\s*$/i.test(before)) return false;
  if (/\d\.$/.test(before) || isDotDigitAt(full, offset + match.length)) return false;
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
  const markerEndCharacters = new Set<string>();
  for (const marker of markers.values()) {
    const last = marker[marker.length - 1];
    if (last !== undefined) markerEndCharacters.add(last);
  }
  let out = text;
  if (policy.internalHosts) {
    out = out.replace(NETWORK_INTERNAL_HOST_RE, () => emit(policy.internalHostPlaceholder));
  }
  if (policy.ipv6 === "private") {
    out = out.replace(NETWORK_IPV6_RE, (match: string, offset: number, full: string) => {
      // A fresh or already-rendered opaque placeholder is a word-like barrier for IPv6
      // adjacency, exactly as its original IPv4/host token was. Without this check the
      // punctuation tail of "<IP>" would let "::1" match only on the second pass, turning
      // "10.0.0.7::1" into "<IP>::1" first and "<IP><IP>" second.
      if (offset > 0 && markerEndCharacters.has(full[offset - 1]!)) return match;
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
        if (/[vV@]$/.test(before)) return match;
        if (/(?:version|ver|release|build|v)\s*$/i.test(before)) return match;
        if (/\d\.$/.test(before) || isDotDigitAt(full, offset + match.length)) return match;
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

function regexMatches(re: RegExp, value: string): boolean {
  re.lastIndex = 0;
  const matched = re.test(value);
  re.lastIndex = 0;
  return matched;
}

function containsIpv4Candidate(value: string): boolean {
  const re = NETWORK_IPV4_CANDIDATE_RE;
  re.lastIndex = 0;
  let found = false;
  let match: RegExpExecArray | null;
  while ((match = re.exec(value)) !== null) {
    if (isValidIpv4(match[0])) {
      found = true;
      break;
    }
  }
  re.lastIndex = 0;
  return found;
}

/**
 * A configured replacement string is inert only when no recognizer would rewrite it again:
 * no whitespace/@/control characters, not a path, not a PEM/structured/Chinese credential
 * shape, not a token prefix/JWT/>=32-char long-secret run, not an internal DNS name / IPv6 /
 * IPv4 candidate, and not itself a sensitive key name. Examples rejected (fall back to the
 * safe default): `ip.local`, `db.corp.internal`, any valid dotted IPv4, `::1`, a 32-char
 * all-uppercase run, `ghp_...`, `token`. Examples accepted: `<IP>`, `<INTERNAL_HOST>`,
 * `[ip-redacted]`, `<ip>`, `<MAIL>`, `[REDACTED]`, `[路径已隐藏]`, `~`, and short safe lexical
 * placeholders such as `ip`.
 */
function isInertPlaceholderValue(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false;
  if (/[\s@\u0000-\u001f\u007f]/u.test(value)) return false;
  if (redactPaths(value) !== value) return false;
  if (redactPemPrivateKeyBlocks(value, DEFAULT_CREDENTIAL_PLACEHOLDER) !== value) return false;
  if (redactStructuredBeforeEmail(value, DEFAULT_CREDENTIAL_PLACEHOLDER, "@") !== value) return false;
  if (redactResidualCredentialHeuristics(value, DEFAULT_CREDENTIAL_PLACEHOLDER) !== value) return false;
  if (regexMatches(LONG_SECRET_RUN_RE, value)) return false; // any >=32-char long-token run shape
  if (regexMatches(NETWORK_INTERNAL_HOST_RE, value)) return false;
  if (regexMatches(NETWORK_IPV6_RE, value)) return false;
  if (containsIpv4Candidate(value)) return false;
  // A self-delimiting placeholder such as `<TOKEN>` is never parsed as a key by the assignment
  // rule; only run-edge/lexical placeholders could be confused with a sensitive key name.
  if (!isOpaqueNetworkPlaceholder(value) && isSensitiveKeyName(value)) return false;
  return true;
}

function inertPlaceholder(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  return isInertPlaceholderValue(value) ? value : fallback;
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

/**
 * Park already-rendered, VALIDATED self-delimiting network placeholders behind their own
 * private-use markers. This runs ONLY at the network stage, after PEM/path/structured/Chinese/
 * email recognizers have seen the untouched source, and only for placeholders whose first and
 * last characters are both outside the long-run class (see isOpaqueNetworkPlaceholder). Because
 * those edges already break token runs, substituting the whole placeholder cannot trim or merge
 * a raw credential/long-token run; no adjacency guess on "=", "/", "-", etc. is needed.
 * All-run / mixed-edge placeholders are never passed here; they stay literal and are emitted
 * literally when fresh. Linear.
 */
function shieldExistingOpaquePlaceholders(text: string, placeholders: ReadonlyMap<string, string>): string {
  let out = text;
  for (const [placeholder, marker] of placeholders) {
    if (out.indexOf(placeholder) >= 0) out = out.split(placeholder).join(marker);
  }
  return out;
}

const AUTH_SCHEME_TOKEN_RE =
  /\b(Bearer|Basic)(\s+)([^\s,;:<>()[\]"`，。；：、！？（）【】「」『』《》“”‘’…]+)/gi;

/**
 * Credential forms that must run BEFORE the e-mail stage so an address in a credential value
 * is consumed whole and URL userinfo keeps its legacy render shape. `atSeparator` is a private
 * guard in the full funnel and a literal "@" for the legacy credentials-only helper.
 */
function redactStructuredBeforeEmail(text: string, credentialPlaceholder: string, atSeparator: string, preserveLegacyBracket: boolean = true, recoverExtendedUrlUserinfo: boolean = false): string {
  let out = text;
  // R141: disruptive credential userinfo (raw space / TAB / ? / # / / / \ / quote) and transport
  // schemes (ssh/git/git+ssh/ssh+git) must be claimed whole before any query/e-mail rule can
  // truncate it. The full funnel runs this once on the raw pass input at stage 1b; the legacy
  // credentials-only helper opts in here.
  if (recoverExtendedUrlUserinfo) out = redactDisruptiveUrlUserinfo(out, credentialPlaceholder, atSeparator);
  // 1. URL userinfo: special schemes per WHATWG preprocessing (ignored tab/LF/CR bytes, any
  //    number of '/' or '\' separators, complete userinfo) plus the established literal ://
  //    form for arbitrary schemes.
  out = redactSpecialUrlUserinfo(out, credentialPlaceholder, atSeparator, ":", preserveLegacyBracket);
  out = redactLiteralUrlUserinfo(out, credentialPlaceholder, atSeparator);
  // 2. URL query strings: scheme://host/path?query[#frag] -> ...?<cred>[#frag]
  out = redactUrlQueriesLinear(out, credentialPlaceholder);
  // 3. Authorization: consume the ENTIRE following non-delimiter token, including any "@"
  //    or long address-like local part (email stage never sees a half-masked fragment).
  out = out.replace(AUTH_SCHEME_TOKEN_RE, (_match, scheme: string, spacing: string) => `${scheme}${spacing}${credentialPlaceholder}`);
  // 4. Key/value assignments, escaped JSON, --flag value, CLI options.
  out = redactKeyValuePairs(out, credentialPlaceholder);
  // 5. Chinese credential labels (密码 / 口令 / 密钥 / 令牌).
  out = redactChineseLabelPairs(out, credentialPlaceholder);
  return out;
}

/** Numeric fast path for the LONG_SECRET_RUN_RE class (ASCII only). */
function isLongSecretRunCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) ||
    code === 43 || code === 47 || code === 95 || code === 61 || code === 45
  );
}

/**
 * R141-r11: manual single forward scan equivalent to the global LONG_SECRET_RUN_RE replace
 * (`[A-Za-z0-9+/_=-]{32,}`): only complete runs of >=32 class bytes are classified by the
 * unchanged `shouldMaskLongSecretRun`; shorter runs and every other byte are copied verbatim.
 * Avoids running the regex engine over hundreds of KB of already-masked short-URL JSON twice.
 */
function redactLongSecretRuns(text: string, credentialPlaceholder: string): string {
  const n = text.length;
  let i = 0;
  let out = "";
  let last = 0;
  while (i < n) {
    if (!isLongSecretRunCode(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < n && isLongSecretRunCode(text.charCodeAt(j))) j += 1;
    if (j - i >= 32 && shouldMaskLongSecretRun(text.slice(i, j))) {
      out += text.slice(last, i) + credentialPlaceholder;
      last = j;
    }
    i = j;
  }
  return last === 0 ? text : out + text.slice(last);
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
  // R142 v11 Rule 1: claim line-end bare authority + next-line `@` before the userinfo scanners.
  out = redactLineEndBareAuthority(out, credentialPlaceholder);
  // R98-r4 R3-01: credentials-only helper is fail-closed for invalid bracketed hosts on every
  // non-file special scheme, including shapes the full funnel preserves for legacy e-mail output.
  out = redactStructuredBeforeEmail(out, credentialPlaceholder, "@", false, true);
  return redactResidualCredentialHeuristics(out, credentialPlaceholder);
}

interface ResolvedCoreConfig {
  pathPlaceholder: string;
  homePlaceholder: string;
  credentialPlaceholder: string;
  emailPlaceholder: string;
  pathMode: RedactPathsMode;
  homeDirs: readonly string[] | undefined;
  networkPolicy: NormalizedNetworkPolicy | null;
  atomicPlaceholders: readonly string[];
  authorityPlaceholders: readonly string[];
}

function resolveCoreConfig(safeOptions: RedactPrivateTextOptions): ResolvedCoreConfig {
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
  const atomicSet = new Set<string>();
  for (const p of [pathPlaceholder, homePlaceholder, credentialPlaceholder, emailPlaceholder]) {
    if (p.length >= 1) atomicSet.add(p);
  }
  const authoritySet = new Set<string>();
  if (networkPolicy !== null) {
    if (networkPolicy.internalHosts) {
      atomicSet.add(networkPolicy.internalHostPlaceholder);
      authoritySet.add(networkPolicy.internalHostPlaceholder);
    }
    if (networkPolicy.ipv4 !== "off") {
      atomicSet.add(networkPolicy.ipv4Placeholder);
      authoritySet.add(networkPolicy.ipv4Placeholder);
    }
    if (networkPolicy.ipv6 !== "off") {
      atomicSet.add(networkPolicy.ipv6Placeholder);
      authoritySet.add(networkPolicy.ipv6Placeholder);
    }
  }
  return {
    pathPlaceholder,
    homePlaceholder,
    credentialPlaceholder,
    emailPlaceholder,
    pathMode,
    homeDirs: safeOptions.homeDirs,
    networkPolicy,
    atomicPlaceholders: [...atomicSet].sort((a, b) => b.length - a.length),
    authorityPlaceholders: [...authoritySet].sort((a, b) => b.length - a.length),
  };
}

/**
 * ONE untruncated redaction pass (stages 1-7). No maxLength is read or applied here. The
 * exported funnel calls this at most twice: once, and only if the text changed, one more time
 * to converge lexical boundaries exposed by the first pass (for example a token mask exposing
 * `~/...` for the home-path rule). Both calls are O(n).
 */
function redactCore(text: string, coreOpts: RedactPrivateTextOptions): string {
  const safeOptions = coreOpts && typeof coreOpts === "object" ? coreOpts : {};
  const config = resolveCoreConfig(safeOptions);
  let out = text;
  if (out.length === 0) return out;
  const {
    pathPlaceholder,
    homePlaceholder,
    credentialPlaceholder,
    emailPlaceholder,
    pathMode,
    homeDirs,
    networkPolicy,
    authorityPlaceholders,
  } = config;

  // Guards are chosen once from the untouched pass input and every configured placeholder.
  // The URL "@" and protected P2 tokens are restored only after every recognizer has run.
  const guardHaystack = out + "\u0000" + pathPlaceholder + "\u0000" + homePlaceholder + "\u0000" +
    credentialPlaceholder + "\u0000" + emailPlaceholder + "\u0000" + JSON.stringify(networkPolicy);
  const atGuard = chooseAtGuard(guardHaystack);
  const protectedMarker = chooseAtGuard(guardHaystack + atGuard);
  // R98-r2 D3: guards the `:` of a canonical `file://[REDACTED]@host` mask so the path stage does
  // not mistake the already-desensitized URL for a filesystem path; restored to ":" at the end.
  const schemeGuard = chooseAtGuard(guardHaystack + atGuard + protectedMarker);

  // Network placeholders use one opaque private-use marker per VALIDATED self-delimiting
  // placeholder (both edges outside the long-run class). Existing occurrences are parked only
  // at stage 5, after PEM/path/structured/Chinese/email recognizers have inspected the untouched
  // source. All-run / mixed-edge placeholders (e.g. `ip`) get no marker, are emitted literally,
  // and are never substituted into raw source.
  let shieldReserved = guardHaystack + atGuard + protectedMarker + schemeGuard;
  const networkMarkers = new Map<string, string>();
  if (networkPolicy !== null) {
    const placeholders = new Set<string>();
    if (networkPolicy.internalHosts) placeholders.add(networkPolicy.internalHostPlaceholder);
    if (networkPolicy.ipv4 !== "off") placeholders.add(networkPolicy.ipv4Placeholder);
    if (networkPolicy.ipv6 !== "off") placeholders.add(networkPolicy.ipv6Placeholder);
    for (const placeholder of [...placeholders].sort((a, b) => b.length - a.length)) {
      if (!isOpaqueNetworkPlaceholder(placeholder)) continue;
      const marker = chooseAtGuard(shieldReserved);
      shieldReserved += marker;
      networkMarkers.set(placeholder, marker);
    }
  }

  // 1. PEM private-key blocks: multiline, any inner bytes; must be claimed before everything.
  out = redactPemPrivateKeyBlocks(out, credentialPlaceholder);
  // 1-rule1. R142 v11 Rule 1: line-end bare authority + next-line `@` is masked in place WITHOUT
  //     merging the next line. Runs before the userinfo scanners so they never absorb the next
  //     line's independent mention/e-mail/host. Structural only — no token/host shape guessing.
  out = redactLineEndBareAuthority(out, credentialPlaceholder);
  // 1a. R141 (SH-242A4-01): whole-userinfo recovery for URL credentials whose password carries
  //     raw spaces/TABS/`?`/`#`/slash/quote delimiters, plus ssh/git/git+ssh/ssh+git transports.
  //     Runs once on the raw pass input before paths/query/e-mail stages can split the prefix.
  out = redactDisruptiveUrlUserinfo(out, credentialPlaceholder, atGuard);
  // 1b. R98-r2 D3: special-scheme URL userinfo (WHATWG ignored bytes + arbitrary '/', '\'
  //     separators) must be claimed before paths so `file:///user:pass@host` renders the same
  //     safe `scheme://[REDACTED]@host` shape as every other special scheme, and before e-mail so
  //     a username token is never left behind as a non-e-mail fragment.
  out = redactSpecialUrlUserinfo(out, credentialPlaceholder, atGuard, schemeGuard);

  // 2. Absolute paths (default all; explicit legacy home only when caller asks). Only active,
  //    validated network placeholders are offered for the strict URL-authority exemption.
  const pathOptions: RedactPathsOptions = {
    mode: pathMode,
    homeDirs,
    placeholder: pathPlaceholder,
    homePlaceholder,
    // E-mail masking is unconditional in this funnel (legacy redactEmails:false is ignored), so the
    // e-mail stage WILL consume every legal "<local>@[...]" whole. Protect those literal interiors from
    // every path kind here (and in the stage-7 re-run). Standalone redactPaths forces this false.
    preserveEmailDomainLiterals: true,
  };
  out = redactPathsWithAuthorityPlaceholders(out, pathOptions, authorityPlaceholders);

  // 3. Structured credential forms before e-mail.
  out = redactStructuredBeforeEmail(out, credentialPlaceholder, atGuard);

  // 4. Fail-closed e-mail / "@" span mask. `redactEmails:false` is intentionally ignored.
  //    Allowed P2 package coordinates are parked behind an opaque marker and restored only
  //    after every heuristic has finished.
  const emailStage = redactEmailsByBoundary(out, emailPlaceholder, protectedMarker);
  out = emailStage.text;

  // 5. Optional network identifiers. Default OFF; only repos that declare `network` opt in.
  //    Validated self-delimiting existing placeholders are parked now (never before stage 1)
  //    and fresh ones are emitted as the same opaque markers; other placeholders stay literal.
  if (networkPolicy !== null && networkMarkers.size > 0) {
    out = shieldExistingOpaquePlaceholders(out, networkMarkers);
  }
  out = redactNetworkIdentifiers(out, networkPolicy, networkMarkers);

  // 6. Remaining credential heuristics (token prefixes, JWT, broad long runs). Opaque network
  //    markers are private-use characters: no token prefix/JWT/long-run regex matches inside.
  out = redactResidualCredentialHeuristics(out, credentialPlaceholder);

  // 7. Restore parked P2 coordinates, the URL "@" and network placeholders.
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
  if (out.indexOf(schemeGuard) >= 0) out = out.split(schemeGuard).join(":");
  for (const [placeholder, marker] of networkMarkers) {
    if (out.indexOf(marker) >= 0) out = out.split(marker).join(placeholder);
  }
  if (networkPolicy !== null) {
    // Restored fresh placeholders can create a new path predecessor at their boundary
    // (10.0.0.7/etc -> <IP>/etc). Re-run the idempotent path pass on the restored text so one
    // core pass already reaches the boundary state. Only active configured placeholders in URL
    // authority position are exempt; ordinary `>/absolute/path` text is always masked.
    out = redactPathsWithAuthorityPlaceholders(out, pathOptions, authorityPlaceholders);
  }
  return out;
}

interface AtomicInterval {
  start: number;
  end: number;
}

/** Spans of preserved P2 package coordinates in final output (same boundary rules as e-mail). */
function collectAllowedPackageIntervals(text: string): AtomicInterval[] {
  const n = text.length;
  if (n === 0 || text.indexOf("@") < 0) return [];
  // R98-C5: precompute left/right contiguous-run boundaries ONCE in O(n), exactly the same
  // break sets the e-mail stage uses. Each "@" then reads its [start,end) candidate in O(1);
  // no per-"@" rescan to either side (the old left while could cross every earlier "a@`" unit,
  // making `a@\``.repeat(n) quadratic at every truncation).
  const leftRunStart = new Int32Array(n);
  let leftStart = 0;
  for (let pos = 0; pos < n; pos += 1) {
    if (isEmailLeftBreak(text[pos]!)) leftStart = pos + 1;
    leftRunStart[pos] = leftStart;
  }
  const rightRunEnd = new Int32Array(n);
  let rightEnd = n;
  for (let pos = n - 1; pos >= 0; pos -= 1) {
    if (isEmailRightBreak(text[pos]!)) rightEnd = pos;
    rightRunEnd[pos] = rightEnd;
  }
  const intervals: AtomicInterval[] = [];
  // Valid P2 candidates arrive in nondecreasing left-boundary order as "@" moves forward.
  // Unite overlapping/duplicate candidates (e.g. scoped `@scope/name@1.2.3` produces the same
  // span from both "@"), keeping touching intervals separate exactly like the final merge.
  let current: AtomicInterval | null = null;
  let at = text.indexOf("@");
  while (at >= 0) {
    let start = -1;
    if (at > 0 && !isEmailLeftBreak(text[at - 1]!)) {
      start = leftRunStart[at - 1]!;
    }
    let end = -1;
    if (at + 1 < text.length && !isEmailRightBreak(text[at + 1]!)) {
      end = rightRunEnd[at + 1]!;
    }
    // isAllowedPackageCoordinate rejects spans longer than 256; check the length BEFORE
    // slicing so a huge break-free run never materialises a large candidate string per "@".
    if (start >= 0 && end > at + 1 && end - start <= 256 && isAllowedPackageCoordinate(text.slice(start, end))) {
      if (current !== null && start < current.end) {
        if (end > current.end) current.end = end;
      } else {
        if (current !== null) intervals.push(current);
        current = { start, end };
      }
    }
    at = text.indexOf("@", at + 1);
  }
  if (current !== null) intervals.push(current);
  return intervals;
}

/**
 * R98-C5: linear merge of the atomic intervals collected above. Every source emits O(n) spans
 * with integer starts in [0,n]; bucket them by start in one O(n+k) pass (no comparison sort),
 * then sweep in ascending start order with the established strict-overlap rule (touching
 * intervals stay separate so a cut exactly at one complete placeholder/interval end keeps it).
 * The union result is identical to the former sort-by-(start,end)+sweep, independent of the
 * order of equal-start entries.
 */
function mergeAtomicIntervalsLinear(intervals: AtomicInterval[], textLength: number): AtomicInterval[] {
  const count = intervals.length;
  if (count <= 1) return intervals;
  const head = new Int32Array(textLength + 1);
  head.fill(-1);
  const next = new Int32Array(count);
  for (let i = 0; i < count; i += 1) {
    const start = intervals[i]!.start;
    next[i] = head[start]!;
    head[start] = i;
  }
  const merged: AtomicInterval[] = [];
  for (let start = 0; start <= textLength; start += 1) {
    let idx = head[start]!;
    while (idx !== -1) {
      const interval = intervals[idx]!;
      const previous = merged[merged.length - 1];
      if (previous !== undefined && interval.start < previous.end) {
        if (interval.end > previous.end) previous.end = interval.end;
      } else {
        merged.push({ start: interval.start, end: interval.end });
      }
      idx = next[idx]!;
    }
  }
  return merged;
}

/**
 * Hard left boundary for atomic placeholder backoff. Whitespace and container punctuation end the
 * raw-key prefix; URL/path/shell structural separators are also boundaries so `https://[REDACTED]`
 * or `?[REDACTED]` never glue URL syntax to the interval. Sensitive assignment key syntax
 * (`PGPASSWORD=`, `token=`, `--password=`, `api_key:`) contains none of these characters.
 */
function isAtomicLeftBoundary(ch: string): boolean {
  return isWhitespace(ch) || /\s/u.test(ch) || "'\"`()[]{};,<>/\\?@&#|".includes(ch);
}

/** R98 R6: characters that can make up a rendered sensitive key / long option token. */
function isCredentialUnitKeyChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 || // _
    code === 45 || // -
    code === 46 // .
  );
}

/**
 * R98 R6: recognize the complete rendered sensitive key/option token that produced the credential
 * placeholder occurrence at `idx` in the converged output. The redactor emits
 *   rawKey keyTail [ws1] sep [ws2] valuePrefix <credentialPlaceholder> valueSuffix
 * so the atomic unit runs from the start of the sensitive key/option name through the complete
 * placeholder (and its matching value quotes when present):
 *   - CLI long options may use horizontal whitespace as the separator (`--password [REDACTED]`,
 *     `--api-key [REDACTED]`, `--token "[REDACTED]"`);
 *   - assignments use `:` / `=` / fullwidth `：` / `＝` with optional surrounding blanks
 *     (`PGPASSWORD=[REDACTED]`, `--api-key="[REDACTED]"`, `token: [REDACTED]`);
 *   - plain or rendered-escaped matched value quotes are included (`"[REDACTED]"`, `\"[REDACTED]\"`);
 *   - a JSON key's own quotes are included when present.
 * The right edge never passes the closing quote (marker/tail after the value stays truncatable).
 * Returns null for placeholders that are not in a sensitive assignment position (caller falls
 * back to the established left-run absorption for non-credential placeholders).
 */
function credentialUnitIntervalAt(text: string, idx: number, placeholderLength: number): AtomicInterval | null {
  const end = idx + placeholderLength;
  // Matching value quotes around the placeholder (plain or rendered escaped form).
  let prefixLen = 0;
  let suffixLen = 0;
  const before = text[idx - 1];
  if (before === '"' || before === "'") {
    const q = before;
    const escapedBefore = idx >= 2 && text[idx - 2] === "\\";
    if (escapedBefore) {
      if (text[end] === "\\" && text[end + 1] === q) {
        prefixLen = 2;
        suffixLen = 2;
      }
    } else if (text[end] === q) {
      prefixLen = 1;
      suffixLen = 1;
    }
  }
  const unitEnd = end + suffixLen;
  const valueStart = idx - prefixLen;
  let keyLast = valueStart - 1;
  while (keyLast >= 0 && (text[keyLast] === " " || text[keyLast] === "\t")) keyLast -= 1;
  if (keyLast < 0) return null;

  const sepChar = text[keyLast]!;
  if (sepChar === ":" || sepChar === "=" || sepChar === "：" || sepChar === "＝") {
    let keyEndPos = keyLast - 1;
    while (keyEndPos >= 0 && (text[keyEndPos] === " " || text[keyEndPos] === "\t")) keyEndPos -= 1;
    let keyTailLen = 0;
    if (keyEndPos >= 0 && (text[keyEndPos] === '"' || text[keyEndPos] === "'")) {
      keyTailLen = keyEndPos >= 1 && text[keyEndPos - 1] === "\\" ? 2 : 1;
    }
    const keyEnd = keyEndPos - keyTailLen + 1;
    if (keyEnd <= 0) return null;
    let keyStart = keyEnd;
    while (keyStart > 0 && isCredentialUnitKeyChar(text.charCodeAt(keyStart - 1))) keyStart -= 1;
    if (keyStart === keyEnd) return null;
    const rawKey = text.slice(keyStart, keyEnd);
    if (!isSensitiveKeyName(rawKey)) return null;
    let unitStart = keyStart;
    // Include the key's own opening quote(s) when the rendered key was quoted (JSON form).
    if (keyTailLen === 1) {
      const q = text[keyEnd];
      if (keyStart > 0 && text[keyStart - 1] === q) unitStart = keyStart - 1;
    } else if (keyTailLen === 2) {
      const q = text[keyEnd + 1];
      if (keyStart >= 2 && text[keyStart - 2] === "\\" && text[keyStart - 1] === q) unitStart = keyStart - 2;
    }
    return { start: unitStart, end: unitEnd };
  }

  // CLI whitespace-separated long option: `--option<blank>value`. Requires at least one blank
  // between the key token and the value syntax and the key token to start with `--`.
  if (!(keyLast < valueStart - 1)) return null;
  const keyEnd = keyLast + 1;
  let keyStart = keyEnd;
  while (keyStart > 0 && isCredentialUnitKeyChar(text.charCodeAt(keyStart - 1))) keyStart -= 1;
  if (keyStart === keyEnd) return null;
  const rawKey = text.slice(keyStart, keyEnd);
  if (!rawKey.startsWith("--") || !isSensitiveKeyName(rawKey)) return null;
  return { start: keyStart, end: unitEnd };
}

/**
 * Single pass over the converged output collecting indivisible spans:
 *   1. rendered placeholders (path/home/credential/email and active network placeholders),
 *   2. preserved P2 package coordinates (not replaced by placeholders),
 *   3. preserved long tokens (UUID / ordinary-word-affixed UUID / uppercase error codes).
 * Overlapping intervals are united (touching intervals stay separate so a cut exactly at the
 * end of one complete placeholder keeps it).
 */
function collectAtomicIntervals(text: string, placeholders: readonly string[], credentialPlaceholder: string = ""): AtomicInterval[] {
  const intervals: AtomicInterval[] = [];
  // Run starts under isAtomicLeftBoundary, built lazily once in O(n) on the first placeholder hit.
  // Every occurrence then gets its left-absorption start in O(1); scanning left independently per
  // occurrence could be quadratic for custom all-run placeholders (e.g. `ip`) in a long run.
  let atomicRunStart: Int32Array | null = null;
  const runStartAt = (pos: number): number => {
    if (atomicRunStart === null) {
      const starts = new Int32Array(text.length);
      let current = 0;
      for (let p = 0; p < text.length; p += 1) {
        if (p > 0 && isAtomicLeftBoundary(text[p - 1]!)) current = p;
        starts[p] = current;
      }
      atomicRunStart = starts;
    }
    return atomicRunStart[pos]!;
  };
  for (const placeholder of placeholders) {
    if (placeholder.length === 0) continue;
    const isCredential = credentialPlaceholder.length > 0 && placeholder === credentialPlaceholder;
    let idx = text.indexOf(placeholder);
    while (idx >= 0) {
      // The right edge stays strictly at the rendered placeholder end: a placeholder is complete
      // once the cut reaches it, and it must never swallow the tail after it (20KB anti-collapse).
      // The left edge absorbs the adjacent non-boundary run glued to the placeholder (sensitive
      // assignment syntax such as `PGPASSWORD=`, `token=`, `--password=`, `api_key:`), up to the
      // nearest isAtomicLeftBoundary character. A cut inside that prefix or the placeholder
      // therefore backs off the whole raw-key token, while a cut at the placeholder end keeps the
      // complete key=[placeholder] form.
      // R98 R6: a credential placeholder rendered from a sensitive option/assignment is instead
      // one token from the sensitive key/option name through the complete placeholder (and its
      // matched value quotes). Whitespace is no longer a left boundary for that token.
      const credentialUnit = isCredential ? credentialUnitIntervalAt(text, idx, placeholder.length) : null;
      intervals.push(credentialUnit ?? { start: runStartAt(idx), end: idx + placeholder.length });
      idx = text.indexOf(placeholder, idx + placeholder.length);
    }
  }
  for (const span of collectAllowedPackageIntervals(text)) intervals.push(span);
  LONG_SECRET_RUN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LONG_SECRET_RUN_RE.exec(text)) !== null) {
    const run = match[0];
    if (!shouldMaskLongSecretRun(run)) intervals.push({ start: match.index, end: match.index + run.length });
  }
  LONG_SECRET_RUN_RE.lastIndex = 0;
  if (intervals.length <= 1) return intervals;
  return mergeAtomicIntervalsLinear(intervals, text.length);
}

/** One-step fallback: start of the single whitespace-delimited token at/ending at `cut`. */
function backOffSingleToken(out: string, cut: number): number {
  let pos = cut;
  if (pos <= 0) return 0;
  if (!/\s/u.test(out[pos - 1]!)) {
    while (pos > 0 && !/\s/u.test(out[pos - 1]!)) pos -= 1;
    return pos;
  }
  while (pos > 0 && /\s/u.test(out[pos - 1]!)) pos -= 1;
  while (pos > 0 && !/\s/u.test(out[pos - 1]!)) pos -= 1;
  return pos;
}

/**
 * Full private-text funnel (the ONE authority for repo log/error/display exits).
 * Stage order and invariants are documented at the top of this file.
 */
export function redactPrivateText(text: string, options: RedactPrivateTextOptions = {}): string {
  const source = typeof text === "string" ? text : String(text ?? "");
  if (source.length === 0) return source;
  const safeOptions = options && typeof options === "object" ? options : {};
  const coreOptions: RedactPrivateTextOptions = { ...safeOptions, maxLength: undefined };

  // Base redaction converges before any budget is applied: one O(n) pass, and only when that
  // pass changed the text, at most ONE more O(n) pass. Thus short outputs under a generous or
  // absent maxLength are already fixed points (no hidden second-pass change can escape).
  let out = redactCore(source, coreOptions);
  if (out !== source) out = redactCore(out, coreOptions);

  const maxLength = safeOptions.maxLength;
  if (maxLength !== undefined && Number.isFinite(maxLength)) {
    const limit = Math.max(0, Math.floor(maxLength));
    if (out.length > limit) {
      const marker = safeOptions.truncationMarker ?? DEFAULT_TRUNCATION_MARKER;
      if (limit === 0) return "";
      if (marker.length >= limit) return marker.slice(0, limit);
      let cut = limit - marker.length;

      // One-shot O(n) atomic-interval backoff. A cut strictly inside a rendered placeholder,
      // P2 coordinate, or preserved long token backs off to that interval's start. A cut exactly
      // at an interval's end keeps it complete (e.g. token=[REDACTED]… at maxLength 17).
      const config = resolveCoreConfig(safeOptions);
      const intervals = collectAtomicIntervals(out, config.atomicPlaceholders, config.credentialPlaceholder);
      for (const interval of intervals) {
        if (interval.start >= cut) break;
        if (cut < interval.end) {
          cut = interval.start;
          break;
        }
      }

      // Lightweight verification against ONE core pass. If a rare boundary change remains,
      // retry exactly once after dropping the single token at the cut; never loop or re-scan
      // the whole text repeatedly. A second failure falls back to the always-stable empty text.
      const verifyOptions: RedactPrivateTextOptions = { ...safeOptions, maxLength: undefined };
      let candidate = out.slice(0, cut) + marker;
      if (redactCore(candidate, verifyOptions) !== candidate) {
        cut = backOffSingleToken(out, cut);
        candidate = out.slice(0, cut) + marker;
        if (redactCore(candidate, verifyOptions) !== candidate) return "";
      }
      return candidate;
    }
  }
  return out;
}
