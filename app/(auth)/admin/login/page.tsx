import { Suspense } from "react";
import { LoginOtpForm } from "../../../../features/auth/components/LoginOtpForm";

export default function AdminLoginPage() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-slate-50 px-4 py-12">
      <div className="mb-6 text-center">
        <p className="text-xs font-bold uppercase tracking-widest text-sky-700">
          CarePortal
        </p>
        <p className="mt-1 text-sm text-slate-600">
          Administrator Governance Console
        </p>
      </div>
      <Suspense fallback={<p className="text-sm text-slate-600">Loading admin sign in...</p>}>
        <LoginOtpForm portal="admin" />
      </Suspense>
    </main>
  );
}
