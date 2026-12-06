"use client";

import { useState } from "react";
import type {
  AdminDashboardChartsResponse,
  AppointmentStatus,
} from "../../../lib/types/api";

const STATUS_BAR_META: Array<{
  key: AppointmentStatus;
  label: string;
  colorClass: string;
}> = [
  { key: "PENDING", label: "Pending", colorClass: "fill-amber-500" },
  { key: "CONFIRMED", label: "Confirmed", colorClass: "fill-emerald-600" },
  { key: "COMPLETED", label: "Completed", colorClass: "fill-sky-600" },
  { key: "REJECTED", label: "Rejected", colorClass: "fill-rose-500" },
  { key: "CANCELLED", label: "Cancelled", colorClass: "fill-zinc-400" },
];

export function AdminCharts({ data }: { data: AdminDashboardChartsResponse }) {
  const [seriesMode, setSeriesMode] = useState<"daily" | "upcoming">("daily");

  const activeSeries =
    seriesMode === "daily" ? data.dailyCounts : data.upcomingDailyCounts;
  const maxDaily = Math.max(1, ...activeSeries.map((p) => p.bookedCount));

  const statusEntries = STATUS_BAR_META.map((item) => ({
    ...item,
    count: data.statusCounts[item.key] ?? 0,
  }));
  const maxStatus = Math.max(1, ...statusEntries.map((s) => s.count));

  const svgWidth = Math.max(480, activeSeries.length * 36);
  const svgHeight = 200;
  const topPad = 18;
  const bottomPad = 32;
  const plotHeight = svgHeight - topPad - bottomPad;
  const barSlotWidth =
    activeSeries.length > 0 ? svgWidth / activeSeries.length : svgWidth;
  const barWidth = Math.max(10, Math.min(24, barSlotWidth * 0.62));

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      {/* Daily / Upcoming Booking Volume SVG Chart */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 lg:col-span-2">
        <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              {seriesMode === "daily"
                ? `Daily Booking Volume (${data.days} Days)`
                : `Upcoming Scheduled Load (Next ${data.days} Days)`}
            </h2>
            <p className="text-xs text-slate-500">
              Range: {data.startDate} to {data.endDate} ({data.timezone})
            </p>
          </div>

          <div
            role="group"
            aria-label="Booking chart series toggle"
            className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs"
          >
            <button
              type="button"
              onClick={() => setSeriesMode("daily")}
              className={`rounded-md px-3 py-1 font-semibold transition ${
                seriesMode === "daily"
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Past / Today
            </button>
            <button
              type="button"
              onClick={() => setSeriesMode("upcoming")}
              className={`rounded-md px-3 py-1 font-semibold transition ${
                seriesMode === "upcoming"
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Upcoming Load
            </button>
          </div>
        </div>

        {activeSeries.length === 0 ? (
          <p className="py-10 text-center text-xs text-slate-500">
            No counter points returned for this window.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <svg
              role="img"
              aria-label={`Bar chart showing ${seriesMode === "daily" ? "daily" : "upcoming"} appointment bookings`}
              viewBox={`0 0 ${svgWidth} ${svgHeight}`}
              className="h-52 w-full min-w-[460px]"
            >
              <line
                x1={0}
                y1={topPad + plotHeight}
                x2={svgWidth}
                y2={topPad + plotHeight}
                stroke="#cbd5e1"
                strokeWidth={1}
              />
              {activeSeries.map((point, idx) => {
                const heightPx =
                  point.bookedCount > 0
                    ? Math.max(4, (point.bookedCount / maxDaily) * plotHeight)
                    : 2;
                const x = idx * barSlotWidth + (barSlotWidth - barWidth) / 2;
                const y = topPad + plotHeight - heightPx;
                const showLabel =
                  activeSeries.length <= 14 ||
                  idx === 0 ||
                  idx === activeSeries.length - 1 ||
                  idx % Math.ceil(activeSeries.length / 7) === 0;

                return (
                  <g key={point.date}>
                    <title>
                      {point.date}: {point.bookedCount} bookings
                    </title>
                    <rect
                      x={x}
                      y={y}
                      width={barWidth}
                      height={heightPx}
                      rx={3}
                      className={
                        point.bookedCount > 0
                          ? seriesMode === "daily"
                            ? "fill-sky-600"
                            : "fill-indigo-600"
                          : "fill-slate-200"
                      }
                    />
                    {point.bookedCount > 0 ? (
                      <text
                        x={x + barWidth / 2}
                        y={Math.max(11, y - 4)}
                        textAnchor="middle"
                        className="fill-slate-700 text-[10px] font-semibold"
                      >
                        {point.bookedCount}
                      </text>
                    ) : null}
                    {showLabel ? (
                      <text
                        x={x + barWidth / 2}
                        y={svgHeight - 10}
                        textAnchor="middle"
                        className="fill-slate-500 text-[9px]"
                      >
                        {point.date.slice(5)}
                      </text>
                    ) : null}
                  </g>
                );
              })}
            </svg>
          </div>
        )}
      </section>

      {/* Appointment Status Breakdown */}
      <section className="rounded-xl border border-slate-200 bg-white p-5">
        <h2 className="text-base font-semibold text-slate-900">
          Status Breakdown
        </h2>
        <p className="text-xs text-slate-500">
          Aggregated `STATS#STATUS` counters across all appointments.
        </p>

        <div className="mt-4 space-y-3">
          {statusEntries.map((item) => {
            const pct = Math.round((item.count / maxStatus) * 100);
            return (
              <div key={item.key}>
                <div className="mb-1 flex items-center justify-between text-xs">
                  <span className="font-medium text-slate-700">
                    {item.label}
                  </span>
                  <span className="font-semibold text-slate-900">
                    {item.count}
                  </span>
                </div>
                <svg
                  role="img"
                  aria-label={`${item.label}: ${item.count}`}
                  viewBox="0 0 100 8"
                  preserveAspectRatio="none"
                  className="h-2.5 w-full overflow-hidden rounded-full bg-slate-100"
                >
                  <rect
                    x={0}
                    y={0}
                    width={item.count > 0 ? Math.max(4, pct) : 0}
                    height={8}
                    rx={4}
                    className={item.colorClass}
                  />
                </svg>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
