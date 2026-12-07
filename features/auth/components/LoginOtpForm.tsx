"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { ApiClientError } from "../../../lib/api/client";
import { getDefaultDashboardForRole } from "../../../lib/validation/clinic";
import { useAuth } from "../hooks/useAuth";

export function LoginOtpForm({
  portal = "default",
}: {
  portal?: "default" | "doctor" | "admin";
}) {
  const isDoctorPortal = portal === "doctor";
  const isAdminPortal = portal === "admin";
  const router = useRouter();
  const searchParams = useSearchParams();
  const {
    status,
    profile,
    sessionEndReason,
    accountRestriction,
    clearAccountRestriction,
    requestLoginOtp,
    verifyLoginOtp,
  } = useAuth();

  const reasonParam = searchParams.get("reason");
  const registeredEmailParam = searchParams.get("email");

  const [email, setEmail] = useState(registeredEmailParam ?? "");
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [otp, setOtp] = useState("");
  const [cooldown, setCooldown] = useState(0);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (status === "authenticated" && profile) {
      router.replace(getDefaultDashboardForRole(profile.role));
    }
  }, [profile, router, status]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setInterval(() => {
      setCooldown((c) => Math.max(0, c - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldown]);

  const handleRequestOtp = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErrorMessage(null);
    setInfoMessage(null);
    clearAccountRestriction();

    try {
      const res = await requestLoginOtp({ email });
      setChallengeId(res.challengeId);
      setCooldown(res.cooldownSeconds);
      // Display neutral anti-enumeration server message verbatim.
      setInfoMessage(res.message);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 429) {
        const wait = Number(err.details?.retryAfterSeconds ?? 60);
        setCooldown(Number.isFinite(wait) && wait > 0 ? wait : 60);
      }
      setErrorMessage(err instanceof Error ? err.message : "Failed to request OTP");
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyOtp = async (e: FormEvent) => {
    e.preventDefault();
    if (!challengeId) return;
    setSubmitting(true);
    setErrorMessage(null);

    try {
      const verifiedProfile = await verifyLoginOtp({
        challengeId,
        email,
        otp,
      });
      setOtp("");
      router.replace(getDefaultDashboardForRole(verifiedProfile.role));
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 403 && err.details) {
        // Authoritative restriction panel reads accountRestriction via useAuth()
        setErrorMessage(null);
      } else {
        setErrorMessage(err instanceof Error ? err.message : "OTP verification failed");
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (accountRestriction) {
    const isSuspended = accountRestriction.reason === "ACCOUNT_SUSPENDED";
    const isRejected = accountRestriction.reason === "DOCTOR_REJECTED";
    return (
      <section className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <p className="text-xs font-bold uppercase tracking-wider text-rose-700">
          {accountRestriction.approvalStatus}
        </p>
        <h1 className="mt-1 text-xl font-bold text-slate-900">
          {isSuspended
            ? "Account Suspended"
            : isRejected
              ? "Doctor Application Rejected"
              : "Account Pending Admin Approval"}
        </h1>
        <p className="mt-2 text-sm text-slate-600">{accountRestriction.message}</p>
        <p className="mt-2 text-xs text-slate-500">
          {isSuspended
            ? "Contact your clinic administrator if you believe this suspension is in error."
            : isRejected
              ? "Your clinician registration was not approved by an administrator. Contact support for clarification."
              : "Your doctor profile has not been approved yet. Please wait for an administrator to approve it."}
        </p>
        <button
          type="button"
          onClick={() => {
            clearAccountRestriction();
            setChallengeId(null);
            setOtp("");
            setInfoMessage(null);
          }}
          className="mt-5 w-full rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-800"
        >
          Use another account
        </button>
      </section>
    );
  }

  return (
    <section className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
      {isDoctorPortal ? (
        <p className="mb-2 inline-block rounded-full bg-sky-50 px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wider text-sky-700">
          Clinician Portal
        </p>
      ) : null}
      {isAdminPortal ? (
        <p className="mb-2 inline-block rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wider text-slate-800">
          Admin Portal
        </p>
      ) : null}
      <h1 className="text-xl font-bold text-slate-900">
        {isDoctorPortal
          ? "Doctor Sign In"
          : isAdminPortal
            ? "Admin Sign In"
            : "Sign in with Email OTP"}
      </h1>
      <p className="mt-1 text-sm text-slate-600">
        {isDoctorPortal
          ? "Approved Doctors sign in using one-time email verification. Newly registered doctors require Admin approval before login OTPs are issued."
          : isAdminPortal
            ? "Authorized Clinic Administrators sign in using one-time email verification. Public administrator registration is disabled."
            : "Confirmed Patients, approved Doctors, and Admins sign in using one-time email verification."}
      </p>

      {reasonParam === "expired" || sessionEndReason === "expired" ? (
        <div
          role="status"
          className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900"
        >
          Your session expired. Please request a fresh OTP to continue.
        </div>
      ) : null}

      {infoMessage ? (
        <div
          role="status"
          className="mt-4 rounded-lg border border-sky-200 bg-sky-50 p-3 text-xs text-sky-900"
        >
          {infoMessage}
        </div>
      ) : null}

      {errorMessage ? (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-900"
        >
          {errorMessage}
        </div>
      ) : null}

      <form onSubmit={handleRequestOtp} className="mt-5 space-y-4">
        <div>
          <label htmlFor="login-email" className="block text-xs font-semibold text-slate-700">
            Email address
          </label>
          <input
            id="login-email"
            type="email"
            required
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-sky-700 focus:outline-none"
          />
        </div>

        <button
          type="submit"
          disabled={submitting || cooldown > 0}
          className="w-full rounded-lg bg-sky-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-sky-800 disabled:opacity-50"
        >
          {cooldown > 0
            ? `Resend OTP in ${cooldown}s`
            : challengeId
              ? "Resend login OTP"
              : "Send login OTP"}
        </button>
      </form>

      {challengeId ? (
        <form onSubmit={handleVerifyOtp} className="mt-5 space-y-4 border-t border-slate-200 pt-5">
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
            <p className="font-semibold">Didn&apos;t receive the OTP?</p>
            <p className="mt-1">
              Check your <span className="font-semibold">Spam or Junk</span> folder. Login OTPs are
              only sent for confirmed emails
              {isDoctorPortal ? " after administrator approval" : ""}.{" "}
              {!isAdminPortal ? (
                <Link
                  href={isDoctorPortal ? "/doctor/register" : "/register"}
                  className="font-semibold text-sky-700 underline"
                >
                  {isDoctorPortal ? "Confirm doctor registration" : "Confirm registration first"}
                </Link>
              ) : null}
            </p>
          </div>
          <div>
            <label htmlFor="login-otp" className="block text-xs font-semibold text-slate-700">
              6-digit verification OTP
            </label>
            <input
              id="login-otp"
              type="text"
              inputMode="numeric"
              pattern="\d{6}"
              maxLength={6}
              required
              autoComplete="one-time-code"
              value={otp}
              onChange={(e) => setOtp(e.target.value)}
              placeholder="123456"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm tracking-widest text-slate-900 focus:border-sky-700 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-lg bg-emerald-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
          >
            {submitting ? "Verifying..." : "Verify & Sign In"}
          </button>
        </form>
      ) : null}

      <div className="mt-6 space-y-2 text-center text-xs text-slate-600">
        {isDoctorPortal ? (
          <>
            <p>
              New clinician?{" "}
              <Link href="/doctor/register" className="font-semibold text-sky-700 hover:underline">
                Register as a Doctor
              </Link>
            </p>
            <p>
              Patient or Admin?{" "}
              <Link href="/login" className="font-semibold text-sky-700 hover:underline">
                General sign in
              </Link>
            </p>
          </>
        ) : isAdminPortal ? (
          <>
            <p className="text-slate-500">
              Admin accounts are provisioned strictly by existing administrators.
            </p>
            <p>
              Patient or Doctor?{" "}
              <Link href="/login" className="font-semibold text-sky-700 hover:underline">
                Return to general sign in
              </Link>
            </p>
          </>
        ) : (
          <>
            <p>
              New patient?{" "}
              <Link href="/register" className="font-semibold text-sky-700 hover:underline">
                Register an account
              </Link>
            </p>
            <p>
              Clinician?{" "}
              <Link href="/doctor/login" className="font-semibold text-sky-700 hover:underline">
                Doctor sign in
              </Link>
              {" · "}
              <Link href="/doctor/register" className="font-semibold text-sky-700 hover:underline">
                Doctor signup
              </Link>
            </p>
            <p>
              Administrator?{" "}
              <Link href="/admin/login" className="font-semibold text-sky-700 hover:underline">
                Admin sign in
              </Link>
            </p>
          </>
        )}
      </div>
    </section>
  );
}
