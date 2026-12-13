import { exchangeAccessCodeForAuthTokens, exchangeRefreshTokenForAuthTokens, type AuthTokensResponse } from "psn-api";
import { PsnError } from "./errors.js";
import type { FetchLike } from "./http.js";

const AUTHORIZE_URL = "https://ca.account.sony.com/api/authz/v3/oauth/authorize";
/** Same public PlayStation App client parameters psn-api uses. */
const AUTHORIZE_PARAMS = {
  access_type: "offline",
  client_id: "09515159-7237-4370-9b40-3806e67c0891",
  redirect_uri: "com.scee.psxandroid.scecompcall://redirect",
  response_type: "code",
  scope: "psn:mobile.v2.core psn:clientapp",
};

/**
 * npsso -> authorization code. Done here instead of psn-api so we get a timeout
 * and can tell WHY Sony refused: an expired npsso and "this account must accept
 * new Terms of Service" need different fixes (a new npsso alone won't fix the latter).
 */
export async function npssoToCode(npsso: string, timeoutMs: number, fetchImpl: FetchLike = fetch): Promise<string> {
  let res: Response;
  try {
    res = await fetchImpl(`${AUTHORIZE_URL}?${new URLSearchParams(AUTHORIZE_PARAMS)}`, {
      headers: { Cookie: `npsso=${npsso}` },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new PsnError("transient", "Network error during npsso exchange", { cause: e });
  }
  await res.body?.cancel().catch(() => undefined);
  if (res.status >= 500) throw new PsnError("transient", `Sony auth returned HTTP ${res.status}`, { status: res.status });

  const location = res.headers.get("location") ?? "";
  const query = new URLSearchParams(location.includes("?") ? location.slice(location.indexOf("?") + 1) : "");
  const code = query.get("code");
  if (code) return code;

  const errCode = query.get("error_code");
  const desc = `${query.get("error") ?? ""} ${query.get("error_description") ?? ""}`.trim();
  if (errCode === "103" || /tosua|terms/i.test(desc))
    throw new PsnError(
      "npsso_invalid",
      "Sony requires this service account to accept updated Terms of Service: sign in at https://my.account.sony.com with it, accept, then paste a fresh npsso",
      { psnCode: 103 },
    );
  throw new PsnError(
    "npsso_invalid",
    `npsso rejected by Sony (${desc || `HTTP ${res.status}, no code`}): expired, revoked or wrong value`,
    { status: res.status, psnCode: errCode ? Number(errCode) : undefined },
  );
}

export interface PsnTokens {
  accessToken: string;
  /** seconds */
  expiresIn: number;
  refreshToken: string;
  /** seconds */
  refreshTokenExpiresIn: number;
}

/** Swappable so tests (and a future official Sony OAuth) can plug in. */
export interface PsnAuthProvider {
  fromNpsso(npsso: string): Promise<PsnTokens>;
  fromRefreshToken(refreshToken: string): Promise<PsnTokens>;
}

// Real values are 64 alphanumerics; stay a little lenient so a Sony format tweak doesn't lock us out.
const NPSSO_RE = /^[A-Za-z0-9._~-]{32,128}$/;

export function assertNpssoShape(npsso: string) {
  if (!NPSSO_RE.test(npsso))
    throw new PsnError("npsso_invalid", "npsso must be the 64-character value from ca.account.sony.com/api/v1/ssocookie");
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.finally(() => t !== undefined && clearTimeout(t)),
    new Promise<never>((_, rej) => {
      t = setTimeout(() => rej(new PsnError("transient", `${what} timed out`)), ms);
    }),
  ]);
}

function validate(t: AuthTokensResponse | undefined, what: string): PsnTokens {
  // psn-api maps fields blindly: a rejected exchange yields undefined tokens rather than an error.
  if (!t?.accessToken || !t.refreshToken || !(t.expiresIn > 0))
    throw new PsnError("auth", `${what} was rejected by PSN`);
  return {
    accessToken: t.accessToken,
    expiresIn: t.expiresIn,
    refreshToken: t.refreshToken,
    refreshTokenExpiresIn: t.refreshTokenExpiresIn > 0 ? t.refreshTokenExpiresIn : 60 * 86400,
  };
}

const isNetwork = (e: unknown) =>
  e instanceof TypeError || /fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|network/i.test(String((e as Error)?.message));

/** Authorize step is ours (diagnostics + timeout); token exchange/refresh use psn-api (tracks Sony changes). */
export function createPsnApiAuthProvider(timeoutMs: number, fetchImpl: FetchLike = fetch): PsnAuthProvider {
  return {
    async fromNpsso(npsso) {
      assertNpssoShape(npsso);
      const code = await npssoToCode(npsso, timeoutMs, fetchImpl);
      try {
        return validate(await withTimeout(exchangeAccessCodeForAuthTokens(code), timeoutMs, "token exchange"), "Access code");
      } catch (e) {
        if (e instanceof PsnError) throw e;
        throw new PsnError("transient", "Token exchange failed", { cause: e });
      }
    },

    async fromRefreshToken(refreshToken) {
      try {
        return validate(
          await withTimeout(exchangeRefreshTokenForAuthTokens(refreshToken), timeoutMs, "token refresh"),
          "Refresh token",
        );
      } catch (e) {
        if (e instanceof PsnError) throw e;
        if (isNetwork(e)) throw new PsnError("transient", "Network error during token refresh", { cause: e });
        throw new PsnError("auth", "Refresh token rejected", { cause: e });
      }
    },
  };
}
