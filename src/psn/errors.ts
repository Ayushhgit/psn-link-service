export type PsnErrorKind =
  | "private" // the user's privacy settings hide this data (HTTP 403)
  | "not_found" // account / online ID does not exist (HTTP 404)
  | "auth" // our access token was rejected (HTTP 401)
  | "npsso_invalid" // a service account's npsso is expired/revoked: needs a human
  | "rate_limited" // HTTP 429 or our own window cap
  | "busy" // interactive call would wait too long for a free slot
  | "transient" // network error, timeout, 5xx: safe to retry
  | "schema" // PSN changed its response shape
  | "disabled" // kill switch on
  | "unavailable" // no usable service account
  | "bad_request" // HTTP 400 etc.
  | "unknown";

export class PsnError extends Error {
  constructor(
    public readonly kind: PsnErrorKind,
    message: string,
    public readonly details: { status?: number; psnCode?: number; retryAfterMs?: number; cause?: unknown } = {},
  ) {
    super(message);
    this.name = "PsnError";
  }

  /** Worth retrying later without changing anything. */
  get retryable() {
    return this.kind === "transient" || this.kind === "rate_limited" || this.kind === "busy" || this.kind === "unavailable" || this.kind === "auth";
  }
}

export const isPsnError = (e: unknown, ...kinds: PsnErrorKind[]): e is PsnError =>
  e instanceof PsnError && (kinds.length === 0 || kinds.includes(e.kind));

/** PSN error codes seen in the wild (body: {"error":{"code":..., "message":...}}). */
// Sources: psn-api/PSNAWP issue reports, Tustin/psn-php #171 (2281604 = bad account ID), #202 (2281486 = friends private)
// Verified live 13 Dec 2026: 2240525 = "Resource not found" (HTTP 404), e.g. a PS4 trophy list asked for without npServiceName.
const PRIVATE_CODES = new Set([2240526, 2281486]);
const NOT_FOUND_CODES = new Set([2105356, 2107649, 2240525, 2281602, 2281604]);

/** Map an HTTP status + PSN error body to a PsnError. */
export function errorFromResponse(
  status: number,
  body: unknown,
  retryAfterHeader?: string | null,
  /** PSN's own 429 hint: unix timestamp when the next request is allowed (andshrew APIv2 docs). */
  nextAvailableHeader?: string | null,
): PsnError {
  const err = (body as { error?: { code?: number; message?: string } } | null)?.error;
  const psnCode = typeof err?.code === "number" ? err.code : undefined;
  const msg = err?.message ?? `HTTP ${status}`;
  const d = { status, psnCode };

  if (psnCode && PRIVATE_CODES.has(psnCode)) return new PsnError("private", msg, d);
  if (psnCode && NOT_FOUND_CODES.has(psnCode)) return new PsnError("not_found", msg, d);

  if (status === 401) return new PsnError("auth", msg, d);
  if (status === 403) return new PsnError("private", msg, d);
  if (status === 404) return new PsnError("not_found", msg, d);
  if (status === 429)
    return new PsnError("rate_limited", msg, {
      ...d,
      retryAfterMs: parseNextAvailable(nextAvailableHeader) ?? parseRetryAfter(retryAfterHeader),
    });
  if (status >= 500) return new PsnError("transient", msg, d);
  if (status >= 400) return new PsnError("bad_request", msg, d);
  return new PsnError("unknown", msg, d);
}

export function parseRetryAfter(h?: string | null): number | undefined {
  if (!h) return undefined;
  const secs = Number(h);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(h);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

export function parseNextAvailable(h?: string | null, now = Date.now()): number | undefined {
  if (!h) return undefined;
  const n = Number(h);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const ms = n > 1e12 ? n : n * 1000; // seconds or milliseconds
  return Math.min(Math.max(0, ms - now), 6 * 3600_000);
}
