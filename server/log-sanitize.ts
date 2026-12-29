// Dispatch 51-B (G2-3 / G2-6): single log hygiene helper shared by the orchestrator's error/warn
// sites. Dispatch 144-A (DSH01/05): path, credential and email redaction has ONE authority,
// shared/private-text-redaction.ts; the local path/credential regexes were removed. Known dynamic
// supplier secrets are still exact-replaced in redactSecretFromError before delegating. Redaction
// always happens BEFORE any length cap; first + every 10th failure throttle is unchanged.

import { homedir } from "node:os";
import { redactPaths, redactPrivateText, type RedactPrivateTextOptions } from "../shared/private-text-redaction.ts";

const LOG_OPTIONS: RedactPrivateTextOptions = {
  mode: "all",
  redactEmails: true,
  credentialPlaceholder: "[REDACTED]",
};

/** Redacts absolute paths (mode all), credentials/URLs/key-values, emails and long secret-like runs. */
export function redactLogSecrets(text: unknown): string {
  return redactPrivateText(String(text ?? ""), { ...LOG_OPTIONS, homeDirs: [homedir()] });
}

// R138 D1 (242-DO, mandatory security): diagnostic-code preservation used to re-extract ANY
// `ERR_[A-Z0-9_]+` token from the raw, unredacted input and append it back after redaction. That
// turned the helper into a credential-recovery oracle: an API key / Bearer value / high-entropy
// key shaped like `ERR_SK_SECRET_TOKEN_...` was masked by the redactor and then copied verbatim
// from raw text into logs and RPC errors. The ONLY authority is now this explicit allowlist of
// standard diagnostic codes. Nothing is inferred from raw free-text shape: unknown `ERR_*` tokens
// (including vendor/future codes) are never restored, and no path/credential/email text is ever
// recovered. A structured Error object's own `.code` may additionally be honored, but only when
// it is an exact member of the same allowlist.
//
// Standard errno codes (libuv / OS error names that Node reports on errno-style failures).
const STANDARD_ERRNO_CODES: readonly string[] = [
  "EACCES", "EADDRINUSE", "EADDRNOTAVAIL", "EAFNOSUPPORT", "EAGAIN", "EALREADY", "EBADF", "EBADMSG",
  "EBUSY", "ECANCELED", "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EDESTADDRREQ", "EEXIST", "EFAULT",
  "EFBIG", "EHOSTDOWN", "EHOSTUNREACH", "EINPROGRESS", "EINTR", "EINVAL", "EIO", "EISCONN", "EISDIR",
  "ELOOP", "EMFILE", "EMSGSIZE", "ENAMETOOLONG", "ENETDOWN", "ENETRESET", "ENETUNREACH", "ENFILE",
  "ENOBUFS", "ENODATA", "ENODEV", "ENOENT", "ENOEXEC", "ENOLCK", "ENOMEM", "ENOSPC", "ENOSYS", "ENOTCONN",
  "ENOTDIR", "ENOTEMPTY", "ENOTSOCK", "ENOTSUP", "ENOTTY", "ENXIO", "EOPNOTSUPP", "EOVERFLOW", "EOWNERDEAD",
  "EPERM", "EPIPE", "EPROTO", "EPROTONOSUPPORT", "EPROTOTYPE", "ERANGE", "EROFS", "ESHUTDOWN", "ESOCKTNOSUPPORT",
  "ESPIPE", "ESRCH", "ESTALE", "ETIME", "ETIMEDOUT", "ETXTBSY", "EWOULDBLOCK", "EXDEV", "EAI_AGAIN",
  "EAI_BADFLAGS", "EAI_FAIL", "EAI_FAMILY", "EAI_MEMORY", "EAI_NODATA", "EAI_NONAME", "EAI_OVERFLOW",
  "EAI_SERVICE", "EAI_SOCKTYPE", "ENOTRECOVERABLE", "ENOTFOUND",
];

// Snapshot of Node.js 24 built-in `ERR_*` diagnostic codes (the codes Node documents under
// "Node.js Error Codes"). Deliberately static: a new/unknown ERR_* token, vendor code or
// credential-shaped string never becomes preservable just because it appears in raw input.
const NODE_BUILTIN_ERROR_CODES: readonly string[] = [
  "ERR_ACCESS_DENIED", "ERR_AMBIGUOUS_ARGUMENT", "ERR_AMBIGUOUS_MODULE_SYNTAX", "ERR_ARG_NOT_ITERABLE",
  "ERR_ASSERTION", "ERR_ASYNC_CALLBACK", "ERR_ASYNC_LOADER_REQUEST_NEVER_SETTLED", "ERR_ASYNC_TYPE",
  "ERR_BROTLI_INVALID_PARAM", "ERR_BUFFER_OUT_OF_BOUNDS", "ERR_BUFFER_TOO_LARGE", "ERR_CANNOT_WATCH_SIGINT",
  "ERR_CHILD_CLOSED_BEFORE_REPLY", "ERR_CHILD_PROCESS_IPC_REQUIRED", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
  "ERR_CONSOLE_WRITABLE_STREAM", "ERR_CONSTRUCT_CALL_REQUIRED", "ERR_CONTEXT_NOT_INITIALIZED",
  "ERR_CRYPTO_ARGON2_NOT_SUPPORTED", "ERR_CRYPTO_CUSTOM_ENGINE_NOT_SUPPORTED", "ERR_CRYPTO_ECDH_INVALID_FORMAT",
  "ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY", "ERR_CRYPTO_ENGINE_UNKNOWN", "ERR_CRYPTO_FIPS_FORCED",
  "ERR_CRYPTO_FIPS_UNAVAILABLE", "ERR_CRYPTO_HASH_FINALIZED", "ERR_CRYPTO_HASH_UPDATE_FAILED",
  "ERR_CRYPTO_INCOMPATIBLE_KEY", "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS", "ERR_CRYPTO_INVALID_DIGEST",
  "ERR_CRYPTO_INVALID_JWK", "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE", "ERR_CRYPTO_INVALID_STATE",
  "ERR_CRYPTO_KEM_NOT_SUPPORTED", "ERR_CRYPTO_PBKDF2_ERROR", "ERR_CRYPTO_SCRYPT_NOT_SUPPORTED",
  "ERR_CRYPTO_SIGN_KEY_REQUIRED", "ERR_DEBUGGER_ERROR", "ERR_DEBUGGER_STARTUP_ERROR", "ERR_DIR_CLOSED",
  "ERR_DIR_CONCURRENT_OPERATION", "ERR_DNS_SET_SERVERS_FAILED", "ERR_DOMAIN_CALLBACK_NOT_AVAILABLE",
  "ERR_DOMAIN_CANNOT_SET_UNCAUGHT_EXCEPTION_CAPTURE", "ERR_DUPLICATE_STARTUP_SNAPSHOT_MAIN_FUNCTION",
  "ERR_ENCODING_INVALID_ENCODED_DATA", "ERR_ENCODING_NOT_SUPPORTED", "ERR_EVAL_ESM_CANNOT_PRINT",
  "ERR_EVENT_RECURSION", "ERR_FALSY_VALUE_REJECTION", "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
  "ERR_FS_CP_DIR_TO_NON_DIR", "ERR_FS_CP_EEXIST", "ERR_FS_CP_EINVAL", "ERR_FS_CP_FIFO_PIPE",
  "ERR_FS_CP_NON_DIR_TO_DIR", "ERR_FS_CP_SOCKET", "ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY", "ERR_FS_CP_UNKNOWN",
  "ERR_FS_EISDIR", "ERR_FS_FILE_TOO_LARGE", "ERR_FS_WATCH_QUEUE_OVERFLOW", "ERR_HTTP_BODY_NOT_ALLOWED",
  "ERR_HTTP_CONTENT_LENGTH_MISMATCH", "ERR_HTTP_HEADERS_SENT", "ERR_HTTP_INVALID_HEADER_VALUE",
  "ERR_HTTP_INVALID_STATUS_CODE", "ERR_HTTP_REQUEST_TIMEOUT", "ERR_HTTP_SOCKET_ASSIGNED", "ERR_HTTP_SOCKET_ENCODING",
  "ERR_HTTP_TRAILER_INVALID", "ERR_HTTP2_ALTSVC_INVALID_ORIGIN", "ERR_HTTP2_ALTSVC_LENGTH",
  "ERR_HTTP2_CONNECT_AUTHORITY", "ERR_HTTP2_CONNECT_PATH", "ERR_HTTP2_CONNECT_SCHEME", "ERR_HTTP2_ERROR",
  "ERR_HTTP2_GOAWAY_SESSION", "ERR_HTTP2_HEADER_SINGLE_VALUE", "ERR_HTTP2_HEADERS_AFTER_RESPOND",
  "ERR_HTTP2_HEADERS_SENT", "ERR_HTTP2_INFO_STATUS_NOT_ALLOWED", "ERR_HTTP2_INVALID_CONNECTION_HEADERS",
  "ERR_HTTP2_INVALID_HEADER_VALUE", "ERR_HTTP2_INVALID_INFO_STATUS", "ERR_HTTP2_INVALID_ORIGIN",
  "ERR_HTTP2_INVALID_PACKED_SETTINGS_LENGTH", "ERR_HTTP2_INVALID_PSEUDOHEADER", "ERR_HTTP2_INVALID_SESSION",
  "ERR_HTTP2_INVALID_SETTING_VALUE", "ERR_HTTP2_INVALID_STREAM", "ERR_HTTP2_MAX_PENDING_SETTINGS_ACK",
  "ERR_HTTP2_NESTED_PUSH", "ERR_HTTP2_NO_MEM", "ERR_HTTP2_NO_SOCKET_MANIPULATION", "ERR_HTTP2_ORIGIN_LENGTH",
  "ERR_HTTP2_OUT_OF_STREAMS", "ERR_HTTP2_PAYLOAD_FORBIDDEN", "ERR_HTTP2_PING_CANCEL", "ERR_HTTP2_PING_LENGTH",
  "ERR_HTTP2_PSEUDOHEADER_NOT_ALLOWED", "ERR_HTTP2_PUSH_DISABLED", "ERR_HTTP2_SEND_FILE",
  "ERR_HTTP2_SEND_FILE_NOSEEK", "ERR_HTTP2_SESSION_ERROR", "ERR_HTTP2_SETTINGS_CANCEL", "ERR_HTTP2_SOCKET_BOUND",
  "ERR_HTTP2_SOCKET_UNBOUND", "ERR_HTTP2_STATUS_101", "ERR_HTTP2_STATUS_INVALID", "ERR_HTTP2_STREAM_CANCEL",
  "ERR_HTTP2_STREAM_ERROR", "ERR_HTTP2_STREAM_SELF_DEPENDENCY", "ERR_HTTP2_TOO_MANY_CUSTOM_SETTINGS",
  "ERR_HTTP2_TOO_MANY_INVALID_FRAMES", "ERR_HTTP2_TOO_MANY_ORIGINS", "ERR_HTTP2_TRAILERS_ALREADY_SENT",
  "ERR_HTTP2_TRAILERS_NOT_READY", "ERR_HTTP2_UNSUPPORTED_PROTOCOL", "ERR_ILLEGAL_CONSTRUCTOR",
  "ERR_IMPORT_ATTRIBUTE_MISSING", "ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE", "ERR_IMPORT_ATTRIBUTE_UNSUPPORTED",
  "ERR_INCOMPATIBLE_OPTION_PAIR", "ERR_INPUT_TYPE_NOT_ALLOWED", "ERR_INSPECTOR_ALREADY_ACTIVATED",
  "ERR_INSPECTOR_ALREADY_CONNECTED", "ERR_INSPECTOR_CLOSED", "ERR_INSPECTOR_COMMAND", "ERR_INSPECTOR_NOT_ACTIVE",
  "ERR_INSPECTOR_NOT_AVAILABLE", "ERR_INSPECTOR_NOT_CONNECTED", "ERR_INSPECTOR_NOT_WORKER", "ERR_INTERNAL_ASSERTION",
  "ERR_INVALID_ADDRESS_FAMILY", "ERR_INVALID_ARG_TYPE", "ERR_INVALID_ARG_VALUE", "ERR_INVALID_ASYNC_ID",
  "ERR_INVALID_BUFFER_SIZE", "ERR_INVALID_CHAR", "ERR_INVALID_CURSOR_POS", "ERR_INVALID_FD", "ERR_INVALID_FD_TYPE",
  "ERR_INVALID_FILE_URL_HOST", "ERR_INVALID_FILE_URL_PATH", "ERR_INVALID_HANDLE_TYPE", "ERR_INVALID_HTTP_TOKEN",
  "ERR_INVALID_IP_ADDRESS", "ERR_INVALID_MIME_SYNTAX", "ERR_INVALID_MODULE", "ERR_INVALID_MODULE_SPECIFIER",
  "ERR_INVALID_PACKAGE_CONFIG", "ERR_INVALID_PACKAGE_TARGET", "ERR_INVALID_PROTOCOL", "ERR_INVALID_REPL_EVAL_CONFIG",
  "ERR_INVALID_REPL_INPUT", "ERR_INVALID_RETURN_PROPERTY", "ERR_INVALID_RETURN_PROPERTY_VALUE",
  "ERR_INVALID_RETURN_VALUE", "ERR_INVALID_STATE", "ERR_INVALID_SYNC_FORK_INPUT", "ERR_INVALID_THIS",
  "ERR_INVALID_TUPLE", "ERR_INVALID_TYPESCRIPT_SYNTAX", "ERR_INVALID_URI", "ERR_INVALID_URL",
  "ERR_INVALID_URL_SCHEME", "ERR_IP_BLOCKED", "ERR_IPC_CHANNEL_CLOSED", "ERR_IPC_DISCONNECTED", "ERR_IPC_ONE_PIPE",
  "ERR_IPC_SYNC_FORK", "ERR_LOADER_CHAIN_INCOMPLETE", "ERR_METHOD_NOT_IMPLEMENTED", "ERR_MISSING_ARGS",
  "ERR_MISSING_OPTION", "ERR_MODULE_LINK_MISMATCH", "ERR_MODULE_NOT_FOUND", "ERR_MULTIPLE_CALLBACK",
  "ERR_NAPI_CONS_FUNCTION", "ERR_NAPI_INVALID_DATAVIEW_ARGS", "ERR_NAPI_INVALID_TYPEDARRAY_ALIGNMENT",
  "ERR_NAPI_INVALID_TYPEDARRAY_LENGTH", "ERR_NO_CRYPTO", "ERR_NO_ICU", "ERR_NO_TYPESCRIPT",
  "ERR_NOT_BUILDING_SNAPSHOT", "ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION", "ERR_NOT_SUPPORTED_IN_SNAPSHOT",
  "ERR_OPERATION_FAILED", "ERR_OUT_OF_RANGE", "ERR_PACKAGE_IMPORT_NOT_DEFINED", "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_PARSE_ARGS_INVALID_OPTION_VALUE", "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL", "ERR_PARSE_ARGS_UNKNOWN_OPTION",
  "ERR_PERFORMANCE_INVALID_TIMESTAMP", "ERR_PERFORMANCE_MEASURE_INVALID_OPTIONS", "ERR_PROXY_INVALID_CONFIG",
  "ERR_PROXY_TUNNEL", "ERR_QUIC_APPLICATION_ERROR", "ERR_QUIC_CONNECTION_FAILED", "ERR_QUIC_ENDPOINT_CLOSED",
  "ERR_QUIC_OPEN_STREAM_FAILED", "ERR_QUIC_TRANSPORT_ERROR", "ERR_QUIC_VERSION_NEGOTIATION_ERROR",
  "ERR_REQUIRE_ASYNC_MODULE", "ERR_REQUIRE_CYCLE_MODULE", "ERR_REQUIRE_ESM", "ERR_REQUIRE_ESM_RACE_CONDITION",
  "ERR_SCRIPT_EXECUTION_INTERRUPTED", "ERR_SERVER_ALREADY_LISTEN", "ERR_SERVER_NOT_RUNNING",
  "ERR_SINGLE_EXECUTABLE_APPLICATION_ASSET_NOT_FOUND", "ERR_SOCKET_ALREADY_BOUND", "ERR_SOCKET_BAD_BUFFER_SIZE",
  "ERR_SOCKET_BAD_PORT", "ERR_SOCKET_BAD_TYPE", "ERR_SOCKET_BUFFER_SIZE", "ERR_SOCKET_CLOSED",
  "ERR_SOCKET_CLOSED_BEFORE_CONNECTION", "ERR_SOCKET_CONNECTION_TIMEOUT", "ERR_SOCKET_DGRAM_IS_CONNECTED",
  "ERR_SOCKET_DGRAM_NOT_CONNECTED", "ERR_SOCKET_DGRAM_NOT_RUNNING", "ERR_SOURCE_MAP_CORRUPT",
  "ERR_SOURCE_MAP_MISSING_SOURCE", "ERR_SRI_PARSE", "ERR_SSL_FUNCTION_SHOULD_NOT_HAVE_BEEN_CALLED",
  "ERR_STREAM_ALREADY_FINISHED", "ERR_STREAM_CANNOT_PIPE", "ERR_STREAM_DESTROYED", "ERR_STREAM_NULL_VALUES",
  "ERR_STREAM_PREMATURE_CLOSE", "ERR_STREAM_PUSH_AFTER_EOF", "ERR_STREAM_UNABLE_TO_PIPE",
  "ERR_STREAM_UNSHIFT_AFTER_END_EVENT", "ERR_STREAM_WRAP", "ERR_STREAM_WRITE_AFTER_END", "ERR_SYNTHETIC",
  "ERR_SYSTEM_ERROR", "ERR_TEST_FAILURE", "ERR_TLS_ALPN_CALLBACK_INVALID_RESULT",
  "ERR_TLS_ALPN_CALLBACK_WITH_PROTOCOLS", "ERR_TLS_CERT_ALTNAME_FORMAT", "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_TLS_DH_PARAM_SIZE", "ERR_TLS_HANDSHAKE_TIMEOUT", "ERR_TLS_INVALID_CONTEXT",
  "ERR_TLS_INVALID_PROTOCOL_VERSION", "ERR_TLS_INVALID_STATE", "ERR_TLS_PROTOCOL_VERSION_CONFLICT",
  "ERR_TLS_RENEGOTIATION_DISABLED", "ERR_TLS_RENEGOTIATION_UNSUPPORTED", "ERR_TLS_REQUIRED_SERVER_NAME",
  "ERR_TLS_SESSION_ATTACK", "ERR_TLS_SNI_FROM_SERVER", "ERR_TRACE_EVENTS_CATEGORY_REQUIRED",
  "ERR_TRACE_EVENTS_UNAVAILABLE", "ERR_TRAILING_JUNK_AFTER_STREAM_END", "ERR_TTY_INIT_FAILED",
  "ERR_UNAVAILABLE_DURING_EXIT", "ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET", "ERR_UNESCAPED_CHARACTERS",
  "ERR_UNHANDLED_ERROR", "ERR_UNHANDLED_REJECTION", "ERR_UNKNOWN_BUILTIN_MODULE", "ERR_UNKNOWN_CREDENTIAL",
  "ERR_UNKNOWN_ENCODING", "ERR_UNKNOWN_FILE_EXTENSION", "ERR_UNKNOWN_MODULE_FORMAT", "ERR_UNKNOWN_SIGNAL",
  "ERR_UNSUPPORTED_DIR_IMPORT", "ERR_UNSUPPORTED_ESM_URL_SCHEME", "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING",
  "ERR_UNSUPPORTED_RESOLVE_REQUEST", "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX", "ERR_USE_AFTER_CLOSE",
  "ERR_VALID_PERFORMANCE_ENTRY_TYPE", "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING",
  "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG", "ERR_VM_MODULE_ALREADY_LINKED",
  "ERR_VM_MODULE_CANNOT_CREATE_CACHED_DATA", "ERR_VM_MODULE_DIFFERENT_CONTEXT", "ERR_VM_MODULE_LINK_FAILURE",
  "ERR_VM_MODULE_NOT_MODULE", "ERR_VM_MODULE_STATUS", "ERR_WASI_ALREADY_STARTED", "ERR_WEBASSEMBLY_NOT_SUPPORTED",
  "ERR_WEBASSEMBLY_RESPONSE", "ERR_WORKER_INIT_FAILED", "ERR_WORKER_INVALID_EXEC_ARGV",
  "ERR_WORKER_MESSAGING_ERRORED", "ERR_WORKER_MESSAGING_FAILED", "ERR_WORKER_MESSAGING_SAME_THREAD",
  "ERR_WORKER_MESSAGING_TIMEOUT", "ERR_WORKER_NOT_RUNNING", "ERR_WORKER_OUT_OF_MEMORY", "ERR_WORKER_PATH",
  "ERR_WORKER_UNSERIALIZABLE_ERROR", "ERR_WORKER_UNSUPPORTED_OPERATION", "ERR_ZSTD_INVALID_PARAM",
];

/** The complete closed set of diagnostic codes that may ever be restored after redaction. */
export const STANDARD_DIAGNOSTIC_CODES: ReadonlySet<string> = new Set([
  ...STANDARD_ERRNO_CODES,
  ...NODE_BUILTIN_ERROR_CODES,
]);

const DIAGNOSTIC_TOKEN_RE = /\b[A-Z][A-Z0-9_]{2,}\b/g;

// R138 r2 D1: a whitelisted code may only be restored when it appears as a standalone diagnostic
// token in a diagnostic/error-code context. It must never be recovered from inside a credential
// assignment value: `x-api-key: ERR_INVALID_ARG_TYPE`, `password=EACCES`, `token="ERR_INVALID_URL"`
// (or a credential beginning with a whitelisted constant followed by a delimiter/suffix such as
// `ERR_INVALID_ARG_TYPE:live_secret`) all belong to credentials, not to diagnostics. Restoring the
// public constant there would re-expose a prefix of the credential the redactor just masked.
const CREDENTIAL_ASSIGNMENT_KEY_RE =
  /(?:api[-_.]?key|apikey|access[-_.]?key|secret|password|passwd|pwd|passphrase|token|authorization|cookie|credential|private[-_.]?key|signing[-_.]?key|encryption[-_.]?key|signature|bearer|密钥|密码|口令|令牌|凭据|授权)/i;
// R138 r3: wrappers (quotes + (), [], {}, <>) around a credential value do not end its value context.
const CREDENTIAL_VALUE_SKIP_RE = /[\s"'`\\()[\]{}<>]/;
const CREDENTIAL_KEY_CHAR_RE = /[A-Za-z0-9_.\-@\u4e00-\u9fff]/;
const AUTH_SCHEME_AT_END_RE = /\b(?:bearer|basic|digest|token|negotiate|apikey|api-key)\s*$/i;
// R138 r3: Cookie continuation pairs after `;` remain inside the Cookie credential value.
const COOKIE_HEADER_CONTINUATION_RE = /(?:^|[^A-Za-z0-9_-])(?:cookie|set[-_.]?cookie)\s*[:=][^\r\n]*;[ \t]*[^;\r\n]*$/i;
// R138 r3: any element of a JSON array assigned to a credential key (e.g. {"password":["ERR_..."]}).
const CREDENTIAL_JSON_ARRAY_PREFIX_RE = new RegExp(
  `["']?${CREDENTIAL_ASSIGNMENT_KEY_RE.source}["']?\\s*:\\s*\\[[^\\]]*$`,
  "i",
);
const DIAGNOSTIC_LEFT_DELIMITER_RE = /[\s[({<'"`\\,;:=：＝]/;
const DIAGNOSTIC_RIGHT_DELIMITER_RE = /[\s\])}>'"`\\,;!?。；，、]/;

function isDiagnosticBoundary(raw: string, start: number, end: number): boolean {
  if (start > 0 && !DIAGNOSTIC_LEFT_DELIMITER_RE.test(raw[start - 1]!)) return false;
  if (end >= raw.length) return true;
  const next = raw[end]!;
  if (DIAGNOSTIC_RIGHT_DELIMITER_RE.test(next)) return true;
  // Sentence punctuation `.` / `:` is allowed only as a delimiter (end/whitespace/other delimiter),
  // never when a credential-like suffix continues immediately (`ERR_X:secret`, `ERR_X.part2`).
  if (next === "." || next === ":" || next === "：" || next === "。") {
    const after = raw[end + 1];
    return after === undefined || /[\s\])}>'"`,;]/.test(after);
  }
  return false;
}

function isCredentialAssignmentValue(raw: string, tokenStart: number): boolean {
  const prefix = raw.slice(0, tokenStart);
  if (COOKIE_HEADER_CONTINUATION_RE.test(prefix) || CREDENTIAL_JSON_ARRAY_PREFIX_RE.test(prefix)) return true;
  let i = tokenStart - 1;
  while (i >= 0 && CREDENTIAL_VALUE_SKIP_RE.test(raw[i]!)) i -= 1;
  let authScheme = false;
  const schemeMatch = AUTH_SCHEME_AT_END_RE.exec(raw.slice(0, i + 1));
  if (schemeMatch) {
    authScheme = true;
    i = schemeMatch.index - 1;
    while (i >= 0 && CREDENTIAL_VALUE_SKIP_RE.test(raw[i]!)) i -= 1;
  }
  if (i < 0) return authScheme;
  const separator = raw[i]!;
  if (separator !== "=" && separator !== ":" && separator !== "：" && separator !== "＝") return authScheme;
  i -= 1;
  while (i >= 0 && CREDENTIAL_VALUE_SKIP_RE.test(raw[i]!)) i -= 1;
  const keyEnd = i;
  while (i >= 0 && CREDENTIAL_KEY_CHAR_RE.test(raw[i]!)) i -= 1;
  const key = raw.slice(i + 1, keyEnd + 1);
  if (key.length > 0 && CREDENTIAL_ASSIGNMENT_KEY_RE.test(key)) return true;
  // Nested credential containers: e.g. `Cookie: session=ERR_INVALID_ARG_TYPE` — the immediate
  // key (`session`) is not sensitive by itself, but its value is still inside the outer `Cookie:`
  // credential assignment. Recurse strictly backwards (tokenStart strictly decreases) to check.
  if (key.length > 0 && isCredentialAssignmentValue(raw, i + 1)) return true;
  return authScheme;
}

/**
 * 派单 144-A；R138 D1 根治：共享路径扫描器对无引号绝对路径后的普通词宁多遮不漏，可能一并吞掉
 * 尾部的 Node/errno 失败原因（如 spawn ~）。脱敏后仅从 raw 文本中识别“整词精确命中白名单”的
 * 标准诊断码并补回；绝不按 `ERR_*` 形状回捞任意原文，更不恢复任何路径、密钥或邮箱。
 * R138 r2：raw 自由文本还必须是独立诊断 token（严格边界）且不处于凭据赋值值段（api-key /
 * password / token / secret / authorization / cookie 等 =/: 后的值，含 Bearer/Basic 等 scheme），
 * 防止凭据借白名单回填前缀。r3：括号/方括号/花括号包裹的凭据值、Cookie `;` 续项及 JSON 数组
 * 凭据元素仍归入凭据值上下文排除。结构化 Error 的 `.code` 同样只接受白名单精确值。读取原始
 * 对象字段时失败关闭（不补回）。
 */
export function preserveDiagnosticCodes(original: unknown, redacted: string): string {
  let clean = redacted;
  const raw = original instanceof Error ? original.message : typeof original === "string" ? original : String(original ?? "");
  const candidates = new Set<string>();
  for (const match of raw.matchAll(DIAGNOSTIC_TOKEN_RE)) {
    const token = match[0];
    const start = match.index;
    if (!STANDARD_DIAGNOSTIC_CODES.has(token)) continue;
    if (!isDiagnosticBoundary(raw, start, start + token.length)) continue;
    if (isCredentialAssignmentValue(raw, start)) continue;
    candidates.add(token);
  }
  if (original !== null && typeof original === "object") {
    try {
      const structuredCode = (original as { code?: unknown }).code;
      if (typeof structuredCode === "string" && STANDARD_DIAGNOSTIC_CODES.has(structuredCode)) {
        candidates.add(structuredCode);
      }
    } catch {
      // Hostile/throwing `code` getters fail closed: nothing is restored from them.
    }
  }
  const missing = [...candidates].filter((code) => !clean.includes(code));
  if (missing.length > 0) clean += ` [${missing.join(" ")}]`;
  return clean;
}

/**
 * Redact first, then cap through the shared master (229-1). The legacy shape allowed `cap`
 * visible chars plus one ellipsis (total <= cap+1), so pass `maxLength: cap+1` with a counted
 * `…` marker. The master never cuts inside a P2 package coordinate or a rendered placeholder;
 * when the boundary lands inside one it backs off to a safe boundary (output may be shorter).
 */
export function sanitizeLogText(text: unknown, cap = 200): string {
  if (cap <= 0) return "";
  const clean = preserveDiagnosticCodes(text, redactLogSecrets(text));
  return redactPrivateText(clean, {
    ...LOG_OPTIONS,
    homeDirs: [homedir()],
    maxLength: cap + 1,
    truncationMarker: "…",
  });
}

// R224 S-A5: redactAndCapLog used to live in the shared local-daemon-connection template and
// was also consumed by the retired SDK logger injection. The connection module is gone; this
// public sanitizer (declared in package.json paseoGates.sanitizers) stays here with unchanged
// behavior: fold newlines, redact via the shared master (mode home, credentials `<REDACTED>`),
// count the `…[truncated]` marker within maxLen, default 800.
const TRUNCATION_MARKER = "…[truncated]";

export function redactAndCapLog(value: unknown, maxLen = 800, homeDir?: string): string {
  let text = value instanceof Error ? (value.stack ?? value.message) : String(value);
  text = text.replace(/\r\n/g, "\n").replace(/[\r\n]+/g, " ");
  return redactPrivateText(text, {
    mode: "home",
    homeDirs: [homeDir ?? homedir()],
    homePlaceholder: "~",
    credentialPlaceholder: "<REDACTED>",
    redactEmails: true,
    maxLength: maxLen,
    truncationMarker: TRUNCATION_MARKER,
  });
}

export interface FailureThrottle {
  /** Returns true when this failure should be logged (1st, then every 10th). */
  next(): boolean;
  /** Reset the streak after a success. */
  reset(): void;
  /** Current consecutive-failure count. */
  count(): number;
}

/** Consecutive-failure log throttle: first + every 10th; success resets. */
export function createFailureThrottle(): FailureThrottle {
  let n = 0;
  return {
    next() { n += 1; return n === 1 || n % 10 === 0; },
    reset() { n = 0; },
    count() { return n; },
  };
}

/** 日志级主目录脱敏：主目录类绝对路径整段归一 `~`，非主目录绝对路径保留排障（homeDir 可注入）。 */
export function redactHomePath(text: string, homeDir?: string): string {
  return redactPaths(String(text ?? ""), { mode: "home", homeDirs: [homeDir ?? homedir()] });
}

/** 显示级全路径脱敏：全部绝对路径整段遮罩（主目录类 `~`，其余 `[路径已隐藏]`）；幂等。 */
export function redactAbsolutePaths(text: string, homeDir?: string): string {
  return redactPaths(String(text ?? ""), { mode: "all", homeDirs: [homeDir ?? homedir()] });
}
