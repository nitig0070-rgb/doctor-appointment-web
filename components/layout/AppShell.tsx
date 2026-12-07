"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { useAuth } from "../../features/auth/hooks/useAuth";
import type { UserRole } from "../../lib/types/api";
import { NotificationBell } from "../notifications/NotificationBell";
import { NotificationDrawer } from "../notifications/NotificationDrawer";

interface NavItem {
  href: string;
  label: string;
}

const NAV_BY_ROLE: Record<UserRole, NavItem[]> = {
  PATIENT: [
    { href: "/patient/dashboard", label: "Dashboard" },
    { href: "/patient/doctors", label: "Find Doctors" },
    { href: "/patient/appointments", label: "Appointments" },
    { href: "/patient/prescriptions", label: "Prescriptions" },
    { href: "/notifications", label: "Notifications" },
  ],
  DOCTOR: [
    { href: "/doctor/dashboard", label: "Dashboard" },
    { href: "/doctor/slots", label: "Schedule Slots" },
    { href: "/doctor/appointments", label: "Appointments" },
    { href: "/doctor/patients", label: "Patients" },
    { href: "/doctor/prescriptions", label: "Prescriptions" },
    { href: "/doctor/profile", label: "Profile" },
    { href: "/notifications", label: "Notifications" },
  ],
  ADMIN: [
    { href: "/admin/dashboard", label: "Dashboard & Charts" },
    { href: "/admin/doctors", label: "Doctors" },
    { href: "/admin/users", label: "Users & Roles" },
    { href: "/admin/appointments", label: "Appointments" },
    { href: "/admin/payments", label: "Payments & Refunds" },
    { href: "/admin/audit-logs", label: "Audit Logs" },
    { href: "/admin/settings", label: "System Config" },
    { href: "/notifications", label: "Notifications" },
  ],
};

export function AppShell({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const { profile, logout } = useAuth();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const navItems = profile ? NAV_BY_ROLE[profile.role] : [];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
              aria-label="Toggle navigation menu"
              aria-expanded={mobileMenuOpen}
              className="rounded-md border border-slate-300 px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 md:hidden"
            >
              Menu
            </button>
            <div>
              <span className="text-sm font-bold tracking-tight text-slate-900">
                CarePortal
              </span>
              {profile ? (
                <span className="ml-2 rounded bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700">
                  {profile.role}
                </span>
              ) : null}
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-3">
            <NotificationBell />
            {profile ? (
              <span className="hidden text-xs text-slate-600 sm:inline">
                {profile.name}
              </span>
            ) : null}
            <button
              type="button"
              onClick={() => {
                logout();
                router.replace("/login");
              }}
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
            >
              Sign out
            </button>
          </div>
        </div>
      </header>

      <NotificationDrawer />

      <div className="mx-auto flex max-w-7xl flex-col md:flex-row">
        <nav
          aria-label="Role portal navigation"
          className={`${
            mobileMenuOpen ? "block" : "hidden"
          } border-b border-slate-200 bg-white p-3 md:block md:w-60 md:shrink-0 md:border-b-0 md:border-r md:min-h-[calc(100vh-57px)]`}
        >
          <ul className="space-y-1">
            {navItems.map((item) => {
              const active =
                pathname === item.href ||
                (item.href !== "/notifications" && pathname.startsWith(`${item.href}/`));
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    onClick={() => setMobileMenuOpen(false)}
                    className={`block rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                      active
                        ? "bg-sky-50 font-semibold text-sky-800"
                        : "text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    {item.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>

        <main className="flex-1 p-4 sm:p-6 lg:p-8">
          <div className="mb-6">
            <h1 className="text-2xl font-bold tracking-tight text-slate-900">{title}</h1>
            {subtitle ? <p className="mt-1 text-sm text-slate-600">{subtitle}</p> : null}
          </div>
          {children}
        </main>
      </div>
    </div>
  );
}
