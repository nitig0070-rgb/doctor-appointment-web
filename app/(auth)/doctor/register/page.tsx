import { DoctorRegisterOtpForm } from "../../../../features/auth/components/DoctorRegisterOtpForm";

export default function DoctorRegisterPage() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-slate-50 px-4 py-12">
      <div className="mb-6 text-center">
        <p className="text-xs font-bold uppercase tracking-widest text-sky-700">
          CarePortal
        </p>
        <p className="mt-1 text-sm text-slate-600">
          Doctor Account Onboarding
        </p>
      </div>
      <DoctorRegisterOtpForm />
    </main>
  );
}
