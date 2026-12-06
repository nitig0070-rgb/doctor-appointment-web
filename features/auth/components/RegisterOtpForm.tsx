"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { ApiClientError } from "../../../lib/api/client";
import { useAuth } from "../hooks/useAuth";

export function RegisterOtpForm() {
  const { register, confirmRegistration, resendRegistrationCode } = useAuth();

  const [step, setStep] = useState<"register" | "confirm" | "done">("register");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [cooldown, setCooldown] = useState(0);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setInterval(() => {
      setCooldown((c) => Math.max(0, c - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldown]);

  const handleRegister = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErrorMessage(null);
    setInfoMessage(null);
    try {
      const res = await register({ name, email });
      setInfoMessage(res.message);
      setStep("confirm");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Registration failed");
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirm = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErrorMessage(null);
    try {
      await confirmRegistration({ email, code });
      setCode("");
      setStep("done");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Email confirmation failed");
    } finally {
      setSubmitting(false);
    }
  };

  const handleResend = async () => {
    if (cooldown > 0) return;
    setSubmitting(true);
    setErrorMessage(null);
    try {
      const res = await resendRegistrationCode({ email });
      setCooldown(res.cooldownSeconds);
      setInfoMessage(res.message);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 429) {
        const wait = Number(err.details?.retryAfterSeconds ?? 60);
        setCooldown(Number.isFinite(wait) && wait > 0 ? wait : 60);
      }
      setErrorMessage(err instanceof Error ? err.message : "Could not resend code");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
      <h1 className="text-xl font-bold text-slate-900">Patient Registration</h1>
      <p className="mt-1 text-xs text-slate-600">
        Self-registration creates a Patient account after email verification. Clinician Doctor
        accounts are provisioned and approved by an Administrator.
      </p>

      {infoMessage ? (
        <div role="status" className="mt-4 rounded-lg border border-sky-200 bg-sky-50 p-3 text-xs text-sky-900">
          {infoMessage}
        </div>
      ) : null}

      {errorMessage ? (
        <div role="alert" className="mt-4 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-900">
          {errorMessage}
        </div>
      ) : null}

      {step === "register" ? (
        <form onSubmit={handleRegister} className="mt-5 space-y-4">
          <div>
            <label htmlFor="reg-name" className="block text-xs font-semibold text-slate-700">
              Full name
            </label>
            <input
              id="reg-name"
              type="text"
              required
              minLength={2}
              maxLength={80}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Asha Sharma"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-sky-700 focus:outline-none"
            />
          </div>
          <div>
            <label htmlFor="reg-email" className="block text-xs font-semibold text-slate-700">
              Email address
            </label>
            <input
              id="reg-email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="patient@example.com"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-sky-700 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-lg bg-sky-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-sky-800 disabled:opacity-50"
          >
            {submitting ? "Creating account..." : "Send Verification Code"}
          </button>
        </form>
      ) : null}

      {step === "confirm" ? (
        <form onSubmit={handleConfirm} className="mt-5 space-y-4">
          <p className="text-xs text-slate-700">
            Verifying <span className="font-semibold">{email}</span>
          </p>
          <div>
            <label htmlFor="reg-code" className="block text-xs font-semibold text-slate-700">
              6-digit email verification code
            </label>
            <input
              id="reg-code"
              type="text"
              inputMode="numeric"
              pattern="\d{6}"
              maxLength={6}
              required
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="123456"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm tracking-widest text-slate-900 focus:border-sky-700 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-lg bg-emerald-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
          >
            {submitting ? "Confirming..." : "Confirm Email"}
          </button>
          <div className="flex items-center justify-between text-xs">
            <button
              type="button"
              onClick={() => void handleResend()}
              disabled={submitting || cooldown > 0}
              className="font-semibold text-sky-700 hover:underline disabled:opacity-50"
            >
              {cooldown > 0 ? `Resend in ${cooldown}s` : "Resend verification code"}
            </button>
            <button
              type="button"
              onClick={() => setStep("register")}
              className="text-slate-600 hover:underline"
            >
              Change email
            </button>
          </div>
        </form>
      ) : null}

      {step === "done" ? (
        <div className="mt-5 space-y-4">
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">
            Email verified! Your Patient account is confirmed and ready to sign in via Email OTP.
          </div>
          <Link
            href={`/login?email=${encodeURIComponent(email.trim().toLowerCase())}`}
            className="block w-full rounded-lg bg-sky-700 px-4 py-2.5 text-center text-sm font-semibold text-white hover:bg-sky-800"
          >
            Continue to Sign In
          </Link>
        </div>
      ) : null}

      <p className="mt-6 text-center text-xs text-slate-600">
        Already registered?{" "}
        <Link href="/login" className="font-semibold text-sky-700 hover:underline">
          Sign in
        </Link>
      </p>
    </section>
  );
}
