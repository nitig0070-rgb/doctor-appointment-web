"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { useAuth } from "../../features/auth/hooks/useAuth";
import type { UserRole } from "../../lib/types/api";
import {
  evaluateRouteAccess,
  getDefaultDashboardForRole,
} from "../../lib/validation/clinic";

export function RoleGuard({
  allowedRoles,
  children,
}: {
  allowedRoles: readonly UserRole[];
  children: ReactNode;
}) {
  const router = useRouter();
  const { status, profile, accountRestriction, logout } = useAuth();

  const decision = evaluateRouteAccess({
    status,
    profile,
    accountRestriction,
    allowedRoles,
  });

  useEffect(() => {
    if (decision === "unauthenticated") {
      router.replace("/login");
    }
  }, [decision, router]);

  if (decision === "loading") {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex min-h-screen items-center justify-center bg-slate-50 px-4"
      >
        <p className="text-sm font-medium text-slate-600">
          Verifying authenticated profile...
        </p>
      </div>
    );
  }

  if (decision === "restricted") {
    const isSuspended =
      accountRestriction?.reason === "ACCOUNT_SUSPENDED" ||
      profile?.approvalStatus === "SUSPENDED";
    const isRejected =
      accountRestriction?.reason === "DOCTOR_REJECTED" ||
      profile?.approvalStatus === "REJECTED";
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-50 px-4">
        <section className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
          <h1 className="text-lg font-bold text-slate-900">
            {isSuspended
              ? "Account Suspended"
              : isRejected
                ? "Doctor Application Rejected"
                : "Account Pending Admin Approval"}
          </h1>
          <p className="mt-2 text-sm text-slate-600">
            {accountRestriction?.message ??
              (isSuspended
                ? "Your account has been suspended by an administrator."
                : isRejected
                  ? "Your doctor registration was rejected by an administrator."
                  : "Your doctor profile requires administrator approval before portal access.")}
          </p>
          <p className="mt-2 text-xs text-slate-500">
            Status:{" "}
            <span className="font-semibold">
              {accountRestriction?.approvalStatus ?? profile?.approvalStatus ?? "RESTRICTED"}
            </span>
          </p>
          <div className="mt-5 flex gap-3">
            <button
              type="button"
              onClick={() => {
                logout();
                router.replace("/login");
              }}
              className="rounded-md bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
            >
              Return to Sign In
            </button>
          </div>
        </section>
      </main>
    );
  }

  if (decision === "unauthenticated") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 px-4">
        <p className="text-sm text-slate-600">Redirecting to sign in...</p>
      </div>
    );
  }

  if (decision === "forbidden" && profile) {
    const homeHref = getDefaultDashboardForRole(profile.role);
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-50 px-4">
        <section
          role="alert"
          className="w-full max-w-md rounded-xl border border-rose-200 bg-white p-6 shadow-sm"
        >
          <p className="text-xs font-bold uppercase tracking-wider text-rose-700">
            403 Forbidden
          </p>
          <h1 className="mt-1 text-lg font-bold text-slate-900">
            Role Access Denied
          </h1>
          <p className="mt-2 text-sm text-slate-600">
            Your signed-in role (<span className="font-semibold">{profile.role}</span>) is not
            authorized to open this route.
          </p>
          <div className="mt-5 flex flex-wrap gap-3">
            <Link
              href={homeHref}
              className="rounded-md bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800"
            >
              Go to your dashboard
            </Link>
            <button
              type="button"
              onClick={() => {
                logout();
                router.replace("/login");
              }}
              className="rounded-md border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100"
            >
              Sign out
            </button>
          </div>
        </section>
      </main>
    );
  }

  return <>{children}</>;
}
