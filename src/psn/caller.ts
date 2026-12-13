/** Options for one PSN call. */
export interface CallOptions {
  /** User is waiting on this call: fail fast with "busy" instead of queueing long. */
  interactive?: boolean;
  maxAttempts?: number;
}

/**
 * Anything that can run a PSN request with a valid access token under rate limiting.
 * Node: ServiceAccountPool (Postgres-backed). Cloudflare: the PsnGateway Durable Object.
 */
export interface TokenCaller {
  call<T>(fn: (accessToken: string) => Promise<T>, o?: CallOptions): Promise<T>;
}
