/**
 * Client-side fetch helper for the Shopify embedded app.
 * Attaches a Shopify App Bridge session token as Authorization: Bearer <token>.
 */

const AUTH_TIMEOUT_MS = 8_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 8_000;

export type AuthFetchOptions = RequestInit & {
  /**
   * Abort the request after this many ms. Defaults to 8000. Mutations that
   * are unsafe to repeat (e.g. billing subscribe) should pass a long timeout
   * and treat ShopifyRequestTimeoutError as "outcome unknown", not "failed".
   */
  timeoutMs?: number;
};

/**
 * Thrown only when authFetch's own timer aborted the request. The request may
 * still complete on the server, so callers must not offer a blind retry.
 * A caller-supplied signal aborting rethrows the original error instead.
 */
export class ShopifyRequestTimeoutError extends Error {
  readonly timedOut = true;

  constructor(readonly timeoutMs: number) {
    super("Shopify request timed out");
    this.name = "ShopifyRequestTimeoutError";
  }
}

export function isShopifyRequestTimeout(error: unknown): error is ShopifyRequestTimeoutError {
  return (
    error instanceof ShopifyRequestTimeoutError ||
    (typeof error === "object" && error !== null && (error as { timedOut?: unknown }).timedOut === true)
  );
}

type ShopifyIdTokenWindow = Window & {
  shopify?: {
    idToken?: () => Promise<string>;
  };
};

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      }
    );
  });
}

async function getSessionToken(): Promise<string> {
  if (typeof window === "undefined") {
    throw new Error("authFetch can only run in the browser");
  }

  const shopify = (window as ShopifyIdTokenWindow).shopify;
  if (!shopify?.idToken) {
    throw new Error(
      "window.shopify.idToken is unavailable. Open the app inside Shopify Admin so App Bridge can issue a session token."
    );
  }

  const token = await withTimeout(
    shopify.idToken(),
    AUTH_TIMEOUT_MS,
    "Shopify session token timed out"
  );
  if (!token || typeof token !== "string") {
    throw new Error("App Bridge returned an empty session token");
  }

  return token;
}

export async function authFetch(
  url: string | URL,
  { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, ...options }: AuthFetchOptions = {}
): Promise<Response> {
  const token = await getSessionToken();
  const headers = new Headers(options.headers);

  if (!headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }

  const controller = new AbortController();
  const abortFromCaller = () => controller.abort();
  options.signal?.addEventListener("abort", abortFromCaller);

  let timedOut = false;
  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, {
      ...options,
      headers,
      signal: controller.signal,
    });
  } catch (error) {
    if (timedOut) {
      throw new ShopifyRequestTimeoutError(timeoutMs);
    }
    throw error;
  } finally {
    window.clearTimeout(timer);
    options.signal?.removeEventListener("abort", abortFromCaller);
  }
}
