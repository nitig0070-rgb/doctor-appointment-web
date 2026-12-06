import type {
  AppointmentStatus,
  DoctorApprovalStatus,
  PaymentStatus,
  ReportStatus,
  SlotStatus,
} from "../../lib/types/api";

type BadgeStatus =
  | AppointmentStatus
  | PaymentStatus
  | DoctorApprovalStatus
  | ReportStatus
  | SlotStatus
  | string;

const COLOR_MAP: Record<string, string> = {
  CONFIRMED: "bg-emerald-100 text-emerald-800 border-emerald-200",
  APPROVED: "bg-emerald-100 text-emerald-800 border-emerald-200",
  COMPLETED: "bg-sky-100 text-sky-800 border-sky-200",
  PAID: "bg-emerald-100 text-emerald-800 border-emerald-200",
  AVAILABLE: "bg-emerald-100 text-emerald-800 border-emerald-200",
  PENDING: "bg-amber-100 text-amber-800 border-amber-200",
  PENDING_APPROVAL: "bg-amber-100 text-amber-800 border-amber-200",
  PENDING_UPLOAD: "bg-amber-100 text-amber-800 border-amber-200",
  CONFIRMING: "bg-amber-100 text-amber-800 border-amber-200",
  ORDER_CREATED: "bg-amber-100 text-amber-800 border-amber-200",
  AUTHORIZED: "bg-sky-100 text-sky-800 border-sky-200",
  REFUND_PENDING: "bg-amber-100 text-amber-800 border-amber-200",
  BOOKED: "bg-indigo-100 text-indigo-800 border-indigo-200",
  PARTIALLY_REFUNDED: "bg-purple-100 text-purple-800 border-purple-200",
  REFUNDED: "bg-slate-100 text-slate-800 border-slate-300",
  REJECTED: "bg-rose-100 text-rose-800 border-rose-200",
  REJECTED_CONTENT: "bg-rose-100 text-rose-800 border-rose-200",
  CANCELLED: "bg-zinc-100 text-zinc-700 border-zinc-300",
  SUSPENDED: "bg-rose-100 text-rose-800 border-rose-200",
  FAILED: "bg-rose-100 text-rose-800 border-rose-200",
  EXPIRED: "bg-zinc-100 text-zinc-700 border-zinc-300",
  UNPAID: "bg-zinc-100 text-zinc-700 border-zinc-300",
  BLOCKED: "bg-zinc-200 text-zinc-700 border-zinc-300",
};

export function StatusBadge({
  status,
  label,
}: {
  status: BadgeStatus;
  label?: string;
}) {
  const classes =
    COLOR_MAP[status] ?? "bg-slate-100 text-slate-700 border-slate-200";
  const text = label ?? status.replace(/_/g, " ");
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold tracking-tight ${classes}`}
    >
      {text}
    </span>
  );
}
