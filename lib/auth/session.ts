import type {
  AuthoritativeUserProfile,
  LoginUserSnapshot,
  OtpVerifyResponse,
  RefreshSessionResponse,
} from "../types/api";

export const AUTH_SESSION_STORAGE_KEY = "docappt.auth.session.v1";
const REFRESH_SKEW_MS = 60_000;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface StoredAuthSession {
  accessToken: string;
  idToken: string;
  refreshToken: string;
  expiresAtMs: number;
  userHint: LoginUserSnapshot;
}

export type SessionEndReason = "manual" | "expired" | "unauthorized";

export interface SessionListenerEvent {
  session: StoredAuthSession | null;
  profile: AuthoritativeUserProfile | null;
  tokensRefreshed?: boolean;
  endReason?: SessionEndReason;
}

export type RefreshTokenHandler = (refreshToken: string) => Promise<RefreshSessionResponse>;

function getDefaultBrowserStorage(): StorageLike | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === "string" && val.trim().length > 0;
}

function parseStoredSession(raw: string | null): StoredAuthSession | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredAuthSession>;
    if (
      !parsed ||
      !isNonEmptyString(parsed.accessToken) ||
      !isNonEmptyString(parsed.idToken) ||
      !isNonEmptyString(parsed.refreshToken) ||
      typeof parsed.expiresAtMs !== "number" ||
      !Number.isFinite(parsed.expiresAtMs) ||
      !parsed.userHint ||
      !isNonEmptyString(parsed.userHint.userId) ||
      !isNonEmptyString(parsed.userHint.email) ||
      !isNonEmptyString(parsed.userHint.name) ||
      !isNonEmptyString(parsed.userHint.role)
    ) {
      return null;
    }

    return {
      accessToken: parsed.accessToken,
      idToken: parsed.idToken,
      refreshToken: parsed.refreshToken,
      expiresAtMs: parsed.expiresAtMs,
      userHint: {
        userId: parsed.userHint.userId,
        email: parsed.userHint.email,
        name: parsed.userHint.name,
        role: parsed.userHint.role,
        ...(isNonEmptyString(parsed.userHint.doctorId)
          ? { doctorId: parsed.userHint.doctorId }
          : {}),
      },
    };
  } catch {
    return null;
  }
}

export class AuthSessionManager {
  private storage: StorageLike | null;
  private readonly nowMs: () => number;
  private refreshHandler: RefreshTokenHandler | null = null;
  private session: StoredAuthSession | null = null;
  private authoritativeProfile: AuthoritativeUserProfile | null = null;
  private sessionGeneration = 0;
  private inFlightRefresh: Promise<string> | null = null;
  private readonly listeners = new Set<(event: SessionListenerEvent) => void>();

  constructor(options?: {
    storage?: StorageLike | null;
    nowMs?: () => number;
  }) {
    this.storage = options && "storage" in options ? options.storage ?? null : getDefaultBrowserStorage();
    this.nowMs = options?.nowMs ?? (() => Date.now());
    this.hydrateFromStorage();
  }

  setRefreshHandler(handler: RefreshTokenHandler): void {
    this.refreshHandler = handler;
  }

  subscribe(listener: (event: SessionListenerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(endReason?: SessionEndReason, tokensRefreshed = false): void {
    const snapshot: SessionListenerEvent = {
      session: this.session ? { ...this.session } : null,
      profile: this.authoritativeProfile ? { ...this.authoritativeProfile } : null,
      ...(tokensRefreshed ? { tokensRefreshed: true } : {}),
      ...(endReason ? { endReason } : {}),
    };
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  private hydrateFromStorage(): void {
    if (!this.storage) return;
    const raw = this.storage.getItem(AUTH_SESSION_STORAGE_KEY);
    const parsed = parseStoredSession(raw);
    if (!parsed) {
      if (raw !== null) {
        try {
          this.storage.removeItem(AUTH_SESSION_STORAGE_KEY);
        } catch {
          // Ignore storage cleanup error
        }
      }
      this.session = null;
      return;
    }
    this.session = parsed;
  }

  private persistSession(session: StoredAuthSession | null): void {
    if (!this.storage) return;
    try {
      if (!session) {
        this.storage.removeItem(AUTH_SESSION_STORAGE_KEY);
      } else {
        // Store strictly token bundle + non-authoritative UI hint; never store OTP/passwords.
        this.storage.setItem(AUTH_SESSION_STORAGE_KEY, JSON.stringify(session));
      }
    } catch {
      // Fall back to in-memory session when sessionStorage quota/privacy blocks persistence.
    }
  }

  hasStoredSession(): boolean {
    return this.session !== null;
  }

  getAccessToken(): string | null {
    return this.session?.accessToken ?? null;
  }

  getAuthoritativeProfile(): AuthoritativeUserProfile | null {
    return this.authoritativeProfile ? { ...this.authoritativeProfile } : null;
  }

  setLoginSession(payload: OtpVerifyResponse): void {
    const expiresInMs = Math.max(payload.expiresIn, 60) * 1000;
    this.sessionGeneration += 1;
    this.inFlightRefresh = null;
    this.session = {
      accessToken: payload.accessToken,
      idToken: payload.idToken,
      refreshToken: payload.refreshToken,
      expiresAtMs: this.nowMs() + expiresInMs,
      userHint: { ...payload.user },
    };
    this.authoritativeProfile = null;
    this.persistSession(this.session);
    this.emit();
  }

  /**
   * Authoritative profile from GET /me overrides any client-cached user hint.
   */
  setAuthoritativeProfile(profile: AuthoritativeUserProfile): void {
    this.authoritativeProfile = { ...profile };
    if (this.session) {
      this.session = {
        ...this.session,
        userHint: {
          userId: profile.userId,
          email: profile.email,
          name: profile.name,
          role: profile.role,
          ...(profile.doctorId ? { doctorId: profile.doctorId } : {}),
        },
      };
      this.persistSession(this.session);
    }
    this.emit();
  }

  isAccessTokenExpiringSoon(): boolean {
    if (!this.session) return true;
    return this.nowMs() >= this.session.expiresAtMs - REFRESH_SKEW_MS;
  }

  async getValidAccessToken(): Promise<string | null> {
    if (!this.session) {
      return null;
    }
    if (!this.isAccessTokenExpiringSoon()) {
      return this.session.accessToken;
    }
    if (!this.refreshHandler) {
      this.clearSession("expired");
      return null;
    }
    try {
      return await this.refreshAccessToken();
    } catch {
      return null;
    }
  }

  async refreshAccessToken(): Promise<string> {
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    const activeSession = this.session;
    if (!activeSession || !this.refreshHandler) {
      this.clearSession("expired");
      throw new Error("Session unavailable for refresh");
    }

    const refreshFn = this.refreshHandler;
    const expectedGeneration = this.sessionGeneration;
    const refreshPromise = (async () => {
      try {
        const refreshed = await refreshFn(activeSession.refreshToken);
        if (this.sessionGeneration !== expectedGeneration || !this.session) {
          throw new Error("Session ended while token refresh was in flight");
        }
        if (
          !refreshed ||
          !isNonEmptyString(refreshed.accessToken) ||
          !isNonEmptyString(refreshed.idToken) ||
          typeof refreshed.expiresIn !== "number"
        ) {
          throw new Error("Invalid refresh response payload");
        }

        const updated: StoredAuthSession = {
          accessToken: refreshed.accessToken,
          idToken: refreshed.idToken,
          // Preserve existing refreshToken (backend REFRESH_TOKEN_AUTH does not rotate it)
          refreshToken: activeSession.refreshToken,
          expiresAtMs: this.nowMs() + Math.max(refreshed.expiresIn, 60) * 1000,
          userHint: this.session.userHint,
        };
        this.session = updated;
        this.persistSession(updated);
        this.emit(undefined, true);
        return updated.accessToken;
      } catch (err) {
        if (this.sessionGeneration === expectedGeneration) {
          this.clearSession("expired");
        }
        throw err;
      } finally {
        if (this.sessionGeneration === expectedGeneration) {
          this.inFlightRefresh = null;
        }
      }
    })();

    this.inFlightRefresh = refreshPromise;
    return refreshPromise;
  }

  async refreshAfterUnauthorized(failedAccessToken: string): Promise<string> {
    const latest = this.session;
    if (!latest) {
      throw new Error("Session has already ended");
    }
    // Another concurrent caller already rotated the token; avoid duplicate /auth/refresh.
    if (latest.accessToken !== failedAccessToken && !this.isAccessTokenExpiringSoon()) {
      return latest.accessToken;
    }
    return this.refreshAccessToken();
  }

  clearSession(reason: SessionEndReason = "manual"): void {
    this.sessionGeneration += 1;
    this.inFlightRefresh = null;
    this.session = null;
    this.authoritativeProfile = null;
    this.persistSession(null);
    this.emit(reason);
  }
}

let defaultSessionManager: AuthSessionManager | undefined;

export function getDefaultSessionManager(): AuthSessionManager {
  if (!defaultSessionManager) {
    defaultSessionManager = new AuthSessionManager();
  }
  return defaultSessionManager;
}
