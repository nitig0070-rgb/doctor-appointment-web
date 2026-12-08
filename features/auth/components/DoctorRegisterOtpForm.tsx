"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useAuth } from "../hooks/useAuth";
import { RegistrationConfirmStep } from "./RegistrationConfirmStep";

const COMMON_SPECIALTIES = [
  "General Medicine",
  "Cardiology",
  "Dermatology",
  "Pediatrics",
  "Orthopedics",
];

/**
 * Self-service clinician signup form followed by email verification.
 * Submitted profiles enter PENDING_APPROVAL until approved by an Administrator.
 */
export function DoctorRegisterOtpForm() {
  const { registerDoctor } = useAuth();

  const [step, setStep] = useState<"register" | "confirm" | "done">("register");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [specialty, setSpecialty] = useState("");
  const [qualifications, setQualifications] = useState("");
  const [experienceYears, setExperienceYears] = useState("5");
  const [consultationFeeInr, setConsultationFeeInr] = useState("500");
  const [infoMessage, setInfoMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleRegister = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErrorMessage(null);
    setInfoMessage(null);
    try {
      const res = await registerDoctor({
        name,
        email,
        specialty,
        qualifications,
        experienceYears: Number(experienceYears),
        consultationFeeInr: Number(consultationFeeInr),
      });
      setInfoMessage(res.message);
      setStep("confirm");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Doctor registration failed");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
      <p className="inline-block rounded-full bg-sky-50 px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wider text-sky-700">
        Clinician Onboarding
      </p>
      <h1 className="mt-2 text-xl font-bold text-slate-900">Doctor Registration</h1>
      <p className="mt-1 text-xs text-slate-600">
        Create your clinician account and verify your email. Once approved by an Administrator, you
        can manage slots, appointments, and prescriptions via Email OTP.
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
            <label htmlFor="doc-reg-name" className="block text-xs font-semibold text-slate-700">
              Full name
            </label>
            <input
              id="doc-reg-name"
              type="text"
              required
              minLength={2}
              maxLength={80}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Dr. Asha Mehta"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-sky-700 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="doc-reg-email" className="block text-xs font-semibold text-slate-700">
              Email address
            </label>
            <input
              id="doc-reg-email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="doctor@clinic.com"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-sky-700 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="doc-reg-specialty" className="block text-xs font-semibold text-slate-700">
              Specialty
            </label>
            <input
              id="doc-reg-specialty"
              list="doctor-specialty-options"
              type="text"
              required
              minLength={2}
              maxLength={60}
              value={specialty}
              onChange={(e) => setSpecialty(e.target.value)}
              placeholder="Cardiology"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-sky-700 focus:outline-none"
            />
            <datalist id="doctor-specialty-options">
              {COMMON_SPECIALTIES.map((item) => (
                <option key={item} value={item} />
              ))}
            </datalist>
          </div>

          <div>
            <label htmlFor="doc-reg-qual" className="block text-xs font-semibold text-slate-700">
              Qualifications
            </label>
            <input
              id="doc-reg-qual"
              type="text"
              required
              minLength={2}
              maxLength={120}
              value={qualifications}
              onChange={(e) => setQualifications(e.target.value)}
              placeholder="MBBS, MD (Cardiology)"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-sky-700 focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="doc-reg-exp" className="block text-xs font-semibold text-slate-700">
                Experience (years)
              </label>
              <input
                id="doc-reg-exp"
                type="number"
                required
                min={0}
                max={70}
                step={1}
                value={experienceYears}
                onChange={(e) => setExperienceYears(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-sky-700 focus:outline-none"
              />
            </div>
            <div>
              <label htmlFor="doc-reg-fee" className="block text-xs font-semibold text-slate-700">
                Fee (INR)
              </label>
              <input
                id="doc-reg-fee"
                type="number"
                required
                min={50}
                max={50000}
                step={1}
                value={consultationFeeInr}
                onChange={(e) => setConsultationFeeInr(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-sky-700 focus:outline-none"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-lg bg-sky-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-sky-800 disabled:opacity-50"
          >
            {submitting ? "Submitting profile..." : "Register & Send Verification Code"}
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
            Email verified! Your clinician profile has been registered with status{" "}
            <span className="font-semibold">PENDING_APPROVAL</span>. Once an Administrator approves
            your account, you can sign in via Email OTP.
          </div>
          <Link
            href={`/doctor/login?email=${encodeURIComponent(email.trim().toLowerCase())}`}
            className="block w-full rounded-lg bg-sky-700 px-4 py-2.5 text-center text-sm font-semibold text-white hover:bg-sky-800"
          >
            Continue to Doctor Sign In
          </Link>
        </div>
      ) : null}

      <div className="mt-6 space-y-2 text-center text-xs text-slate-600">
        <p>
          Already approved?{" "}
          <Link href="/doctor/login" className="font-semibold text-sky-700 hover:underline">
            Doctor sign in
          </Link>
        </p>
        <p>
          Looking for patient care?{" "}
          <Link href="/register" className="font-semibold text-sky-700 hover:underline">
            Patient registration
          </Link>
        </p>
      </div>
    </section>
  );
}
