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
  AuthoritativeUserProfile,
  ConfirmRegistrationRequest,
  ConfirmRegistrationResponse,
  OtpRequestPayload,
  OtpRequestResponse,
  OtpVerifyPayload,
  RegisterRequest,
  RegisterResponse,
  ResendRegistrationRequest,
  ResendRegistrationResponse,
} from "../../../lib/types/api";
import { createAuthApi } from "../services/authApi";

export type AuthStatus = "loading" | "authenticated" | "unauthenticated";

export interface AuthContextValue {
  status: AuthStatus;
  profile: AuthoritativeUserProfile | null;
  sessionEndReason: SessionEndReason | null;
  register: (input: RegisterRequest) => Promise<RegisterResponse>;
  confirmRegistration: (
    input: ConfirmRegistrationRequest
  ) => Promise<ConfirmRegistrationResponse>;
  resendRegistrationCode: (
    input: ResendRegistrationRequest
  ) => Promise<ResendRegistrationResponse>;
  requestLoginOtp: (input: OtpRequestPayload) => Promise<OtpRequestResponse>;
  verifyLoginOtp: (input: OtpVerifyPayload) => Promise<AuthoritativeUserProfile>;
  refreshProfile: () => Promise<AuthoritativeUserProfile | null>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const sessionManager = useMemo(() => getDefaultSessionManager(), []);
  const authApi = useMemo(() => createAuthApi({ sessionManager }), [sessionManager]);

  const [status, setStatus] = useState<AuthStatus>("loading");
  const [profile, setProfile] = useState<AuthoritativeUserProfile | null>(null);
  const [sessionEndReason, setSessionEndReason] = useState<SessionEndReason | null>(null);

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
      }
    });

    void (async () => {
      const hydrated = await authApi.hydrateSession();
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
  }, [authApi, sessionManager]);

  const verifyLoginOtp = useCallback(
    async (input: OtpVerifyPayload): Promise<AuthoritativeUserProfile> => {
      const res = await authApi.verifyLoginOtp(input);
      setProfile(res.profile);
      setStatus("authenticated");
      setSessionEndReason(null);
      return res.profile;
    },
    [authApi]
  );

  const refreshProfile = useCallback(async () => {
    const updated = await authApi.hydrateSession();
    if (updated) {
      setProfile(updated);
      setStatus("authenticated");
    } else {
      setProfile(null);
      setStatus("unauthenticated");
    }
    return updated;
  }, [authApi]);

  const logout = useCallback(() => {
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
      register: authApi.register,
      confirmRegistration: authApi.confirmRegistration,
      resendRegistrationCode: authApi.resendRegistrationCode,
      requestLoginOtp: authApi.requestLoginOtp,
      verifyLoginOtp,
      refreshProfile,
      logout,
    }),
    [
      authApi,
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
