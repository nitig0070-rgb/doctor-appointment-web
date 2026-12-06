export interface WebEnvConfig {
  apiBaseUrl: string;
  wsEndpoint?: string;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]";
}

export function normalizeApiBaseUrl(rawUrl: string | undefined): string {
  const trimmed = rawUrl?.trim() ?? "";
  if (!trimmed) {
    throw new Error(
      "Missing NEXT_PUBLIC_API_BASE_URL environment variable. Configure the backend API Gateway URL."
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid NEXT_PUBLIC_API_BASE_URL format.");
  }

  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
    throw new Error(
      "NEXT_PUBLIC_API_BASE_URL must use https:// (http:// is permitted only for localhost development)."
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error("NEXT_PUBLIC_API_BASE_URL must not contain embedded credentials.");
  }

  return parsed.toString().replace(/\/+$/, "");
}

export function normalizeWsEndpoint(rawUrl: string | undefined): string | undefined {
  const trimmed = rawUrl?.trim() ?? "";
  if (!trimmed) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid NEXT_PUBLIC_WS_ENDPOINT format.");
  }

  if (parsed.protocol !== "wss:" && !(parsed.protocol === "ws:" && isLoopbackHost(parsed.hostname))) {
    throw new Error(
      "NEXT_PUBLIC_WS_ENDPOINT must use wss:// (ws:// is permitted only for localhost development)."
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error("NEXT_PUBLIC_WS_ENDPOINT must not contain embedded credentials.");
  }

  return parsed.toString().replace(/\/+$/, "");
}

export function loadWebEnv(override?: {
  apiBaseUrl?: string;
  wsEndpoint?: string;
}): WebEnvConfig {
  // Literal process.env lookups are required so Next.js can inline NEXT_PUBLIC_* into client bundles.
  const apiBaseUrl = normalizeApiBaseUrl(
    override?.apiBaseUrl !== undefined
      ? override.apiBaseUrl
      : process.env.NEXT_PUBLIC_API_BASE_URL
  );
  const wsEndpoint = normalizeWsEndpoint(
    override?.wsEndpoint !== undefined
      ? override.wsEndpoint
      : process.env.NEXT_PUBLIC_WS_ENDPOINT
  );

  return {
    apiBaseUrl,
    ...(wsEndpoint ? { wsEndpoint } : {}),
  };
}

export function resolveApiUrl(baseUrl: string, path: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}
