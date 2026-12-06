import {
  getDefaultSessionManager,
  type AuthSessionManager,
} from "../auth/session";
import { loadWebEnv, resolveApiUrl } from "../config/env";
import type {
  ApiErrorCode,
  ApiErrorEnvelope,
  RefreshSessionResponse,
} from "../types/api";

const DEFAULT_TIMEOUT_MS = 12_000;
const IDEMPOTENCY_KEY_RE = /^[a-zA-Z0-9._:-]{8,128}$/;

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: ApiErrorCode;
  public readonly details?: Record<string, unknown>;
  public readonly requestId?: string;
  public readonly isNetworkError: boolean;
  public readonly isTimeout: boolean;

  constructor(params: {
    status: number;
    code: ApiErrorCode;
    message: string;
    details?: Record<string, unknown>;
    requestId?: string;
    isNetworkError?: boolean;
    isTimeout?: boolean;
  }) {
    super(params.message);
    this.name = "ApiClientError";
    this.status = params.status;
    this.code = params.code;
    this.details = params.details;
    this.requestId = params.requestId;
    this.isNetworkError = Boolean(params.isNetworkError);
    this.isTimeout = Boolean(params.isTimeout);
  }
}

export interface ApiRequestOptions {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  authRequired?: boolean;
  idempotencyKey?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface WebApiClient {
  request<T>(options: ApiRequestOptions): Promise<T>;
  get<T>(
    path: string,
    query?: Record<string, string | number | boolean | undefined | null>,
    options?: Pick<ApiRequestOptions, "authRequired" | "timeoutMs" | "signal">
  ): Promise<T>;
  post<T>(
    path: string,
    body?: unknown,
    options?: Pick<ApiRequestOptions, "authRequired" | "idempotencyKey" | "timeoutMs" | "signal">
  ): Promise<T>;
  patch<T>(
    path: string,
    body?: unknown,
    options?: Pick<ApiRequestOptions, "authRequired" | "idempotencyKey" | "timeoutMs" | "signal">
  ): Promise<T>;
  delete<T>(
    path: string,
    options?: Pick<ApiRequestOptions, "authRequired" | "idempotencyKey" | "timeoutMs" | "signal">
  ): Promise<T>;
}

function buildUrlWithQuery(
  baseUrl: string,
  path: string,
  query?: Record<string, string | number | boolean | undefined | null>
): string {
  const full = resolveApiUrl(baseUrl, path);
  if (!query) return full;

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${full}?${qs}` : full;
}

function mapStatusToErrorCode(status: number): ApiErrorCode {
  if (status === 400) return "BAD_REQUEST";
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status === 413) return "PAYLOAD_TOO_LARGE";
  if (status === 415) return "UNSUPPORTED_MEDIA_TYPE";
  if (status === 429) return "TOO_MANY_REQUESTS";
  return "INTERNAL_ERROR";
}

async function parseErrorResponse(response: Response): Promise<ApiClientError> {
  const fallbackCode = mapStatusToErrorCode(response.status);
  try {
    const data = (await response.json()) as Partial<ApiErrorEnvelope>;
    if (data && data.error && typeof data.error.message === "string") {
      return new ApiClientError({
        status: response.status,
        code: data.error.code ?? fallbackCode,
        message: data.error.message,
        ...(data.error.details ? { details: data.error.details } : {}),
        ...(data.error.requestId ? { requestId: data.error.requestId } : {}),
      });
    }
  } catch {
    // Non-JSON error response body
  }

  return new ApiClientError({
    status: response.status,
    code: fallbackCode,
    message: `Request failed with status ${response.status}`,
  });
}

async function executeFetchWithTimeout(params: {
  fetchImpl: typeof fetch;
  url: string;
  init: RequestInit;
  timeoutMs: number;
  externalSignal?: AbortSignal;
}): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (params.externalSignal) {
    if (params.externalSignal.aborted) {
      controller.abort();
    } else {
      params.externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, params.timeoutMs);

  try {
    return await params.fetchImpl(params.url, {
      ...params.init,
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new ApiClientError({
        status: 0,
        code: "TIMEOUT",
        message: "Request timed out. Check your network connection and retry.",
        isNetworkError: true,
        isTimeout: true,
      });
    }
    throw new ApiClientError({
      status: 0,
      code: "NETWORK_ERROR",
      message: err instanceof Error && err.message ? "Unable to reach server." : "Network request failed.",
      isNetworkError: true,
    });
  } finally {
    clearTimeout(timer);
    if (params.externalSignal) {
      params.externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export function createWebApiClient(options?: {
  apiBaseUrl?: string;
  sessionManager?: AuthSessionManager;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): WebApiClient {
  const resolveBaseUrl = () =>
    options?.apiBaseUrl ? options.apiBaseUrl.replace(/\/+$/, "") : loadWebEnv().apiBaseUrl;
  const sessionManager = options?.sessionManager ?? getDefaultSessionManager();
  const fetchImpl =
    options?.fetchImpl ??
    ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const defaultTimeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  // Bind single-flight token refresh handler directly without passing through 401 retry loop.
  sessionManager.setRefreshHandler(async (refreshToken: string) => {
    const response = await executeFetchWithTimeout({
      fetchImpl,
      url: resolveApiUrl(resolveBaseUrl(), "/auth/refresh"),
      init: {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ refreshToken }),
        cache: "no-store",
      },
      timeoutMs: defaultTimeoutMs,
    });

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    return (await response.json()) as RefreshSessionResponse;
  });

  async function request<T>(opts: ApiRequestOptions): Promise<T> {
    const authRequired = opts.authRequired ?? true;
    const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs;
    const url = buildUrlWithQuery(resolveBaseUrl(), opts.path, opts.query);

    if (opts.idempotencyKey !== undefined) {
      const trimmedKey = opts.idempotencyKey.trim();
      if (!IDEMPOTENCY_KEY_RE.test(trimmedKey)) {
        throw new ApiClientError({
          status: 400,
          code: "BAD_REQUEST",
          message: "Invalid Idempotency-Key format",
        });
      }
    }

    const sendOnce = async (token: string | null): Promise<Response> => {
      const headers: Record<string, string> = {
        Accept: "application/json",
      };
      if (opts.body !== undefined) {
        headers["Content-Type"] = "application/json";
      }
      if (token) {
        headers["Authorization"] = `Bearer ${token}`;
      }
      if (opts.idempotencyKey !== undefined) {
        headers["Idempotency-Key"] = opts.idempotencyKey.trim();
      }

      return executeFetchWithTimeout({
        fetchImpl,
        url,
        init: {
          method: opts.method,
          headers,
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
          cache: "no-store",
        },
        timeoutMs,
        externalSignal: opts.signal,
      });
    };

    let activeToken: string | null = null;
    if (authRequired) {
      activeToken = await sessionManager.getValidAccessToken();
      if (!activeToken) {
        throw new ApiClientError({
          status: 401,
          code: "UNAUTHORIZED",
          message: "Authentication required",
        });
      }
    }

    let response = await sendOnce(activeToken);

    // On 401 for protected routes: allow at most ONE single-flight refresh + ONE retry.
    if (response.status === 401 && authRequired && activeToken) {
      let rotatedToken: string;
      try {
        rotatedToken = await sessionManager.refreshAfterUnauthorized(activeToken);
      } catch (err) {
        if (err instanceof ApiClientError) {
          throw err;
        }
        throw new ApiClientError({
          status: 401,
          code: "UNAUTHORIZED",
          message: "Session expired. Please sign in again.",
        });
      }

      response = await sendOnce(rotatedToken);
      if (response.status === 401) {
        sessionManager.clearSession("unauthorized");
        throw await parseErrorResponse(response);
      }
    }

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const rawText = await response.text();
    if (!rawText) {
      return undefined as T;
    }
    return JSON.parse(rawText) as T;
  }

  return {
    request,
    get<T>(
      path: string,
      query?: Record<string, string | number | boolean | undefined | null>,
      reqOpts?: Pick<ApiRequestOptions, "authRequired" | "timeoutMs" | "signal">
    ) {
      return request<T>({ method: "GET", path, query, ...reqOpts });
    },
    post<T>(
      path: string,
      body?: unknown,
      reqOpts?: Pick<ApiRequestOptions, "authRequired" | "idempotencyKey" | "timeoutMs" | "signal">
    ) {
      return request<T>({ method: "POST", path, body, ...reqOpts });
    },
    patch<T>(
      path: string,
      body?: unknown,
      reqOpts?: Pick<ApiRequestOptions, "authRequired" | "idempotencyKey" | "timeoutMs" | "signal">
    ) {
      return request<T>({ method: "PATCH", path, body, ...reqOpts });
    },
    delete<T>(
      path: string,
      reqOpts?: Pick<ApiRequestOptions, "authRequired" | "idempotencyKey" | "timeoutMs" | "signal">
    ) {
      return request<T>({ method: "DELETE", path, ...reqOpts });
    },
  };
}

let defaultApiClient: WebApiClient | undefined;

export function getDefaultApiClient(): WebApiClient {
  if (!defaultApiClient) {
    defaultApiClient = createWebApiClient();
  }
  return defaultApiClient;
}
