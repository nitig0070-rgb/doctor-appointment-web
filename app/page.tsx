"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { useAuth } from "../features/auth/hooks/useAuth";
import { getDefaultDashboardForRole } from "../lib/validation/clinic";

export default function HomePage() {
  const router = useRouter();
  const { status, profile } = useAuth();

  useEffect(() => {
    if (status === "loading") return;
    if (status === "authenticated" && profile) {
      router.replace(getDefaultDashboardForRole(profile.role));
      return;
    }
    router.replace("/login");
  }, [profile, router, status]);

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-50 px-4">
      <p className="text-sm font-medium text-slate-600">Loading CarePortal...</p>
    </main>
  );
}
