"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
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

  const hydrateAuthoritativeProfile = useCallback(async () => {
    if (!sessionManager.hasStoredSession()) {
      return null;
    }
    try {
      const me = await authApi.getMe();
      setAccountRestriction(null);
      return me;
    } catch (err) {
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

  useEffect(() => {
    let mounted = true;
    const unsubscribe = sessionManager.subscribe((event) => {
      if (!mounted) return;
      if (!event.session) {
        setProfile(null);
        setStatus("unauthenticated");
        if (event.endReason) {
          setSessionEndReason(event.endReason);
        }
      } else if (event.profile) {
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
  }, [hydrateAuthoritativeProfile, sessionManager]);

  const verifyLoginOtp = useCallback(
    async (input: OtpVerifyPayload): Promise<AuthoritativeUserProfile> => {
      setAccountRestriction(null);
      try {
        const res = await authApi.verifyLoginOtp(input);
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
    [authApi]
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
