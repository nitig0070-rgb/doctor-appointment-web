"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  getDefaultSessionManager,
  type SessionEndReason,
} from "../../../lib/auth/session";
import type {
  AccountRestrictionInfo,
  AuthoritativeUserProfile,
  ConfirmRegistrationRequest,
  ConfirmRegistrationResponse,
  DoctorRegisterRequest,
  OtpRequestPayload,
  OtpRequestResponse,
  OtpVerifyPayload,
  RegisterRequest,
  RegisterResponse,
  ResendRegistrationRequest,
  ResendRegistrationResponse,
} from "../../../lib/types/api";
import { parseAccountRestriction } from "../../../lib/validation/clinic";
import { createAuthApi } from "../services/authApi";

export type AuthStatus = "loading" | "authenticated" | "unauthenticated";

export interface AuthContextValue {
  status: AuthStatus;
  profile: AuthoritativeUserProfile | null;
  sessionEndReason: SessionEndReason | null;
  accountRestriction: AccountRestrictionInfo | null;
  register: (input: RegisterRequest) => Promise<RegisterResponse>;
  registerDoctor: (input: DoctorRegisterRequest) => Promise<RegisterResponse>;
  confirmRegistration: (
    input: ConfirmRegistrationRequest
  ) => Promise<ConfirmRegistrationResponse>;
  resendRegistrationCode: (
    input: ResendRegistrationRequest
  ) => Promise<ResendRegistrationResponse>;
  requestLoginOtp: (input: OtpRequestPayload) => Promise<OtpRequestResponse>;
  verifyLoginOtp: (input: OtpVerifyPayload) => Promise<AuthoritativeUserProfile>;
  refreshProfile: () => Promise<AuthoritativeUserProfile | null>;
  clearAccountRestriction: () => void;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const sessionManager = useMemo(() => getDefaultSessionManager(), []);
  const authApi = useMemo(() => createAuthApi({ sessionManager }), [sessionManager]);

  const [status, setStatus] = useState<AuthStatus>("loading");
  const [profile, setProfile] = useState<AuthoritativeUserProfile | null>(null);
  const [sessionEndReason, setSessionEndReason] = useState<SessionEndReason | null>(null);
  const [accountRestriction, setAccountRestriction] =
    useState<AccountRestrictionInfo | null>(null);
  const lastSyncedTokenRef = useRef<string | null>(null);
  const inFlightRefreshSyncRef = useRef<Promise<AuthoritativeUserProfile | null> | null>(
    null
  );

  const hydrateAuthoritativeProfile = useCallback(async () => {
    if (!sessionManager.hasStoredSession()) {
      return null;
    }
    try {
      const me = await authApi.getMe();
      lastSyncedTokenRef.current = sessionManager.getAccessToken();
      setAccountRestriction(null);
      return me;
    } catch (err) {
      lastSyncedTokenRef.current = null;
      const restriction = parseAccountRestriction(err);
      if (restriction) {
        setAccountRestriction(restriction);
        sessionManager.clearSession("unauthorized");
        return null;
      }
      sessionManager.clearSession("expired");
      return null;
    }
  }, [authApi, sessionManager]);

  const syncAfterSilentRefresh = useCallback(
    async (accessToken: string): Promise<AuthoritativeUserProfile | null> => {
      if (lastSyncedTokenRef.current === accessToken) {
        return sessionManager.getAuthoritativeProfile();
      }
      if (inFlightRefreshSyncRef.current) {
        return inFlightRefreshSyncRef.current;
      }
      const syncPromise = (async () => {
        const updated = await hydrateAuthoritativeProfile();
        if (updated) {
          setProfile(updated);
          setStatus("authenticated");
          setSessionEndReason(null);
        } else {
          setProfile(null);
          setStatus("unauthenticated");
        }
        return updated;
      })().finally(() => {
        inFlightRefreshSyncRef.current = null;
      });
      inFlightRefreshSyncRef.current = syncPromise;
      return syncPromise;
    },
    [hydrateAuthoritativeProfile, sessionManager]
  );

  useEffect(() => {
    let mounted = true;
    const unsubscribe = sessionManager.subscribe((event) => {
      if (!mounted) return;
      if (!event.session) {
        lastSyncedTokenRef.current = null;
        setProfile(null);
        setStatus("unauthenticated");
        if (event.endReason) {
          setSessionEndReason(event.endReason);
        }
      } else if (event.tokensRefreshed) {
        void syncAfterSilentRefresh(event.session.accessToken);
      } else if (event.profile) {
        lastSyncedTokenRef.current = event.session.accessToken;
        setProfile(event.profile);
        setStatus("authenticated");
        setSessionEndReason(null);
        setAccountRestriction(null);
      }
    });

    void (async () => {
      const hydrated = await hydrateAuthoritativeProfile();
      if (!mounted) return;
      if (hydrated) {
        setProfile(hydrated);
        setStatus("authenticated");
        setSessionEndReason(null);
      } else {
        setProfile(null);
        setStatus("unauthenticated");
      }
    })();

    return () => {
      mounted = false;
      unsubscribe();
    };
  }, [hydrateAuthoritativeProfile, sessionManager, syncAfterSilentRefresh]);

  const verifyLoginOtp = useCallback(
    async (input: OtpVerifyPayload): Promise<AuthoritativeUserProfile> => {
      setAccountRestriction(null);
      try {
        const res = await authApi.verifyLoginOtp(input);
        lastSyncedTokenRef.current = sessionManager.getAccessToken();
        setProfile(res.profile);
        setStatus("authenticated");
        setSessionEndReason(null);
        return res.profile;
      } catch (err) {
        const restriction = parseAccountRestriction(err);
        if (restriction) {
          setAccountRestriction(restriction);
          setProfile(null);
          setStatus("unauthenticated");
        }
        throw err;
      }
    },
    [authApi, sessionManager]
  );

  const refreshProfile = useCallback(async () => {
    const updated = await hydrateAuthoritativeProfile();
    if (updated) {
      setProfile(updated);
      setStatus("authenticated");
    } else {
      setProfile(null);
      setStatus("unauthenticated");
    }
    return updated;
  }, [hydrateAuthoritativeProfile]);

  const clearAccountRestriction = useCallback(() => {
    setAccountRestriction(null);
  }, []);

  const logout = useCallback(() => {
    setAccountRestriction(null);
    authApi.logout();
    setProfile(null);
    setStatus("unauthenticated");
    setSessionEndReason("manual");
  }, [authApi]);

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      profile,
      sessionEndReason,
      accountRestriction,
      register: authApi.register,
      registerDoctor: authApi.registerDoctor,
      confirmRegistration: authApi.confirmRegistration,
      resendRegistrationCode: authApi.resendRegistrationCode,
      requestLoginOtp: authApi.requestLoginOtp,
      verifyLoginOtp,
      refreshProfile,
      clearAccountRestriction,
      logout,
    }),
    [
      accountRestriction,
      authApi,
      clearAccountRestriction,
      logout,
      profile,
      refreshProfile,
      sessionEndReason,
      status,
      verifyLoginOtp,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside an AuthProvider");
  }
  return ctx;
}
