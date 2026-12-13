import { errorFromResponse, PsnError } from "./errors.js";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface PsnRequest {
  url: string;
  accessToken: string;
  method?: "GET" | "POST";
  body?: unknown;
  timeoutMs: number;
}

/**
 * One HTTP call to PSN with everything psn-api's own `call()` lacks:
 * timeout, HTTP status handling, safe JSON parsing, error-body detection.
 */
export async function psnRequest<T = unknown>(req: PsnRequest, fetchImpl: FetchLike = fetch): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(req.url, {
      method: req.method ?? "GET",
      headers: {
        Authorization: `Bearer ${req.accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "Accept-Language": "en-US",
      },
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
      signal: AbortSignal.timeout(req.timeoutMs),
      // "manual" works in Node and Cloudflare Workers ("error" is rejected by workerd)
      redirect: "manual",
    });
  } catch (e) {
    const timeout = (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError";
    throw new PsnError("transient", timeout ? "PSN request timed out" : "PSN network error", { cause: e });
  }

  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => undefined);
    throw new PsnError("transient", `PSN answered with an unexpected redirect (HTTP ${res.status})`, { status: res.status });
  }

  let text: string;
  try {
    text = await res.text();
  } catch (e) {
    throw new PsnError("transient", "PSN response body interrupted", { status: res.status, cause: e });
  }

  let body: unknown = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      // Non-JSON (HTML error page, proxy page...). Status decides.
      if (res.ok) throw new PsnError("schema", "PSN returned non-JSON for a successful response", { status: res.status });
    }
  }

  if (!res.ok) throw errorFromResponse(res.status, body, res.headers.get("retry-after"), res.headers.get("x-ratelimit-next-available"));

  // Some PSN endpoints answer 200 with an error body.
  if (body && typeof body === "object" && "error" in body && (body as { error: unknown }).error)
    throw errorFromResponse(res.status === 200 ? 400 : res.status, body);

  return body as T;
}
