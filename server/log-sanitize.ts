// Dispatch 51-B (G2-3 / G2-6): single zero-dependency log hygiene helper shared by the
// orchestrator's error/warn sites. Redacts credential material BEFORE any length cap so a
// secret straddling the cap boundary can never leak a partial token, and provides a simple
// consecutive-failure throttle (first + every 10th, reset on success).

const LONG_SECRET_RUN = /\b[A-Za-z0-9+/=_-]{32,}\b/g;

/** Redacts Bearer tokens, URL userinfo/query, key=value secret pairs and long secret-like runs. */
export function redactLogSecrets(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1[REDACTED]@")
    .replace(/(https?:\/\/[^\s?]+)\?[^\s]*/gi, "$1?[REDACTED]")
    .replace(/\b(api[_-]?key|access[_-]?key|token|secret|password|authorization)\s*[=:]\s*(?!\[REDACTED\]|Bearer\b)\S+/gi, "$1=[REDACTED]")
    .replace(LONG_SECRET_RUN, "[REDACTED]");
}

/** Redact first, then cap to `cap` chars (default 200) with an ellipsis. */
export function sanitizeLogText(text: string, cap = 200): string {
  const clean = redactLogSecrets(text);
  return clean.length > cap ? `${clean.slice(0, cap)}…` : clean;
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
