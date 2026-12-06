import { RegisterOtpForm } from "../../../features/auth/components/RegisterOtpForm";

export default function RegisterPage() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-slate-50 px-4 py-12">
      <div className="mb-6 text-center">
        <p className="text-xs font-bold uppercase tracking-widest text-sky-700">
          CarePortal
        </p>
        <p className="mt-1 text-sm text-slate-600">
          Patient Account Onboarding
        </p>
      </div>
      <RegisterOtpForm />
    </main>
  );
}
