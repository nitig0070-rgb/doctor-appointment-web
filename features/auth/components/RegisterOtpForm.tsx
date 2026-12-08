"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useAuth } from "../hooks/useAuth";
import { RegistrationConfirmStep } from "./RegistrationConfirmStep";

export function RegisterOtpForm() {
  const { register } = useAuth();

  const [step, setStep] = useState<"register" | "confirm" | "done">("register");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [infoMessage, setInfoMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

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

  return (
    <section className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
      <h1 className="text-xl font-bold text-slate-900">Patient Registration</h1>
      <p className="mt-1 text-xs text-slate-600">
        Self-registration creates a Patient account after email verification. Practicing clinicians can
        register on the Doctor Signup page for Administrator review.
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
          <button
            type="button"
            onClick={() => {
              if (!email.trim()) {
                setErrorMessage("Enter your registered email address above to confirm it.");
                return;
              }
              setErrorMessage(null);
              setStep("confirm");
              setInfoMessage(
                "Enter your 6-digit verification code from Inbox or Spam/Junk, or click Resend."
              );
            }}
            className="w-full text-center text-xs font-semibold text-sky-700 hover:underline"
          >
            Already registered? Enter verification code
          </button>
        </form>
      ) : null}

      {step === "confirm" ? (
        <RegistrationConfirmStep
          email={email}
          onConfirmed={() => setStep("done")}
          onChangeEmail={() => setStep("register")}
          onStatusMessage={setInfoMessage}
          onErrorMessage={setErrorMessage}
        />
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

      <div className="mt-6 space-y-2 text-center text-xs text-slate-600">
        <p>
          Already registered?{" "}
          <Link href="/login" className="font-semibold text-sky-700 hover:underline">
            Sign in
          </Link>
        </p>
        <p>
          Practicing clinician?{" "}
          <Link href="/doctor/register" className="font-semibold text-sky-700 hover:underline">
            Doctor signup
          </Link>
        </p>
      </div>
    </section>
  );
}
