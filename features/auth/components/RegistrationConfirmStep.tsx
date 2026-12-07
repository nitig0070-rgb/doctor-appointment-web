"use client";

import { useEffect, useState, type FormEvent } from "react";
import { ApiClientError } from "../../../lib/api/client";
import { useAuth } from "../hooks/useAuth";

/**
 * Shared 6-digit email confirmation and resend cooldown step for both patient and doctor registration.
 */
export function RegistrationConfirmStep({
  email,
  onConfirmed,
  onChangeEmail,
  onStatusMessage,
  onErrorMessage,
}: {
  email: string;
  onConfirmed: () => void;
  onChangeEmail: () => void;
  onStatusMessage: (msg: string | null) => void;
  onErrorMessage: (msg: string | null) => void;
}) {
  const { confirmRegistration, resendRegistrationCode } = useAuth();
  const [code, setCode] = useState("");
  const [cooldown, setCooldown] = useState(0);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setInterval(() => {
      setCooldown((c) => Math.max(0, c - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldown]);

  const handleConfirm = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    onErrorMessage(null);
    try {
      await confirmRegistration({ email, code });
      setCode("");
      onConfirmed();
    } catch (err) {
      onErrorMessage(err instanceof Error ? err.message : "Email confirmation failed");
    } finally {
      setSubmitting(false);
    }
  };

  const handleResend = async () => {
    if (cooldown > 0) return;
    setSubmitting(true);
    onErrorMessage(null);
    try {
      const res = await resendRegistrationCode({ email });
      setCooldown(res.cooldownSeconds);
      onStatusMessage(res.message);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 429) {
        const wait = Number(err.details?.retryAfterSeconds ?? 60);
        setCooldown(Number.isFinite(wait) && wait > 0 ? wait : 60);
      }
      onErrorMessage(err instanceof Error ? err.message : "Could not resend code");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleConfirm} className="mt-5 space-y-4">
      <div className="space-y-1 text-xs text-slate-700">
        <p>
          Verifying <span className="font-semibold">{email}</span>
        </p>
        <p className="text-slate-600">
          Check your Inbox and Spam/Junk folder for the 6-digit verification email.
        </p>
      </div>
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
          onClick={onChangeEmail}
          className="text-slate-600 hover:underline"
        >
          Change email
        </button>
      </div>
    </form>
  );
}
