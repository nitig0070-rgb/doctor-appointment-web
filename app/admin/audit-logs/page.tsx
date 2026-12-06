"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AppShell } from "../../../components/layout/AppShell";
import { RoleGuard } from "../../../components/layout/RoleGuard";
import { DataState } from "../../../components/ui/DataState";
import { PaginationControls } from "../../../components/ui/PaginationControls";
import { createAdminApi } from "../../../features/admin/services/adminApi";
import type { SanitizedAuditLogView } from "../../../lib/types/api";
import { getClinicTodayIstDate } from "../../../lib/validation/clinic";

type AuditFilterMode = "date" | "actorId" | "entityId";

function AdminAuditLogsContent() {
  const adminApi = useMemo(() => createAdminApi(), []);

  // Backend /admin/audit-logs accepts exactly one of date, actorId, or entityId
  const [filterMode, setFilterMode] = useState<AuditFilterMode>("date");
  const [dateValue, setDateValue] = useState(getClinicTodayIstDate());
  const [actorIdValue, setActorIdValue] = useState("");
  const [entityIdValue, setEntityIdValue] = useState("");

  const [items, setItems] = useState<SanitizedAuditLogView[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const loadLogs = useCallback(
    async (opts?: { cursor?: string; append?: boolean }) => {
      if (opts?.append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const params: {
          date?: string;
          actorId?: string;
          entityId?: string;
          limit: number;
          cursor?: string;
        } = {
          limit: 20,
          cursor: opts?.cursor,
        };

        if (filterMode === "date") {
          params.date = dateValue.trim() || getClinicTodayIstDate();
        } else if (filterMode === "actorId") {
          if (!actorIdValue.trim()) {
            setError("Enter an Actor ID when filtering by Actor ID.");
            setItems([]);
            setLoading(false);
            setLoadingMore(false);
            return;
          }
          params.actorId = actorIdValue.trim();
        } else if (filterMode === "entityId") {
          if (!entityIdValue.trim()) {
            setError("Enter an Entity ID when filtering by Entity ID.");
            setItems([]);
            setLoading(false);
            setLoadingMore(false);
            return;
          }
          params.entityId = entityIdValue.trim();
        }

        const res = await adminApi.listAuditLogs(params);
        setItems((prev) => (opts?.append ? [...prev, ...res.items] : res.items));
        setNextCursor(res.nextCursor);
        setHasMore(res.hasMore);
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Failed to load audit logs"
        );
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [actorIdValue, adminApi, dateValue, entityIdValue, filterMode]
  );

  useEffect(() => {
    const id = setTimeout(() => {
      void loadLogs();
    }, 0);
    return () => clearTimeout(id);
  }, [loadLogs]);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void loadLogs();
  }

  return (
    <AppShell
      title="Redacted Security & Audit Logs"
      subtitle="Inspect security and operational audit records by clinic IST date, actorId, or entityId. Sensitive secrets, tokens, OTPs, and clinical fields are redacted server-side."
    >
      <form
        onSubmit={handleSubmit}
        className="mb-5 grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-3"
      >
        <div>
          <label
            htmlFor="audit-filter-mode"
            className="block text-xs font-medium text-slate-700"
          >
            Active Filter Mode
          </label>
          <select
            id="audit-filter-mode"
            value={filterMode}
            onChange={(e) => setFilterMode(e.target.value as AuditFilterMode)}
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
          >
            <option value="date">Clinic IST Date (YYYY-MM-DD)</option>
            <option value="actorId">Actor ID</option>
            <option value="entityId">Entity ID</option>
          </select>
        </div>

        <div>
          {filterMode === "date" ? (
            <>
              <label
                htmlFor="audit-date-input"
                className="block text-xs font-medium text-slate-700"
              >
                Date (Asia/Kolkata)
              </label>
              <input
                id="audit-date-input"
                type="date"
                value={dateValue}
                onChange={(e) => setDateValue(e.target.value)}
                required
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
              />
            </>
          ) : filterMode === "actorId" ? (
            <>
              <label
                htmlFor="audit-actor-input"
                className="block text-xs font-medium text-slate-700"
              >
                Actor ID
              </label>
              <input
                id="audit-actor-input"
                type="text"
                value={actorIdValue}
                onChange={(e) => setActorIdValue(e.target.value)}
                placeholder="e.g., user-123 or admin-1"
                required
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
              />
            </>
          ) : (
            <>
              <label
                htmlFor="audit-entity-input"
                className="block text-xs font-medium text-slate-700"
              >
                Entity ID
              </label>
              <input
                id="audit-entity-input"
                type="text"
                value={entityIdValue}
                onChange={(e) => setEntityIdValue(e.target.value)}
                placeholder="e.g., appt-123 or doc-456"
                required
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900"
              />
            </>
          )}
        </div>

        <div className="flex items-end">
          <button
            type="submit"
            className="w-full rounded-md bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-800"
          >
            Query Audit Logs
          </button>
        </div>
      </form>

      <DataState
        loading={loading}
        error={error}
        isEmpty={items.length === 0}
        loadingText="Querying redacted audit logs..."
        emptyTitle="No audit logs matched this query"
        emptyDescription="Select a different date, actor ID, or entity ID."
        onRetry={() => void loadLogs()}
      >
        <div className="space-y-3">
          {items.map((log) => {
            const isOpen = expandedId === log.auditId;
            return (
              <article
                key={log.auditId}
                className="rounded-xl border border-slate-200 bg-white p-4"
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-slate-900">
                        {log.action}
                      </span>
                      <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-700">
                        {log.actorRole}
                      </span>
                      <span className="rounded bg-sky-50 px-2 py-0.5 text-xs font-medium text-sky-800">
                        {log.entityType}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-600">
                      Actor: <span className="font-mono">{log.actorId}</span> ·
                      Entity: <span className="font-mono">{log.entityId}</span>{" "}
                      · At:{" "}
                      {log.createdAt.slice(0, 19).replace("T", " ")}
                    </p>
                  </div>

                  {log.before || log.after ? (
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedId(isOpen ? null : log.auditId)
                      }
                      className="self-start rounded-md border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
                    >
                      {isOpen ? "Hide Payload" : "Inspect Redacted Payload"}
                    </button>
                  ) : null}
                </div>

                {isOpen ? (
                  <div className="mt-3 grid gap-3 border-t border-slate-200 pt-3 sm:grid-cols-2">
                    <div className="rounded-md bg-slate-50 p-3">
                      <p className="mb-1 text-xs font-semibold text-slate-700">
                        Before (Redacted)
                      </p>
                      <pre className="overflow-x-auto text-[11px] text-slate-800">
                        {log.before
                          ? JSON.stringify(log.before, null, 2)
                          : "null"}
                      </pre>
                    </div>
                    <div className="rounded-md bg-slate-50 p-3">
                      <p className="mb-1 text-xs font-semibold text-slate-700">
                        After (Redacted)
                      </p>
                      <pre className="overflow-x-auto text-[11px] text-slate-800">
                        {log.after
                          ? JSON.stringify(log.after, null, 2)
                          : "null"}
                      </pre>
                    </div>
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>

        <PaginationControls
          hasMore={hasMore}
          nextCursor={nextCursor}
          loading={loadingMore}
          itemCount={items.length}
          onLoadMore={(cursor) => void loadLogs({ cursor, append: true })}
        />
      </DataState>
    </AppShell>
  );
}

export default function AdminAuditLogsPage() {
  return (
    <RoleGuard allowedRoles={["ADMIN"]}>
      <AdminAuditLogsContent />
    </RoleGuard>
  );
}
