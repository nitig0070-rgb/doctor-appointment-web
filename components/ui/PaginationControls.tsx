"use client";

export function PaginationControls({
  hasMore,
  nextCursor,
  pageBudgetExhausted = false,
  loading = false,
  itemCount,
  onLoadMore,
}: {
  hasMore: boolean;
  nextCursor?: string;
  pageBudgetExhausted?: boolean;
  loading?: boolean;
  itemCount: number;
  onLoadMore: (cursor: string) => void;
}) {
  if (!hasMore || !nextCursor) {
    return null;
  }

  return (
    <div className="mt-4 flex flex-col items-start justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 sm:flex-row sm:items-center">
      <div className="text-xs text-slate-600">
        {pageBudgetExhausted ? (
          <span>
            Filter scanned an index batch ({itemCount} matching item{itemCount === 1 ? "" : "s"} so
            far). More records remain after the current cursor.
          </span>
        ) : (
          <span>Showing {itemCount} loaded record{itemCount === 1 ? "" : "s"}. More available.</span>
        )}
      </div>
      <button
        type="button"
        disabled={loading}
        onClick={() => onLoadMore(nextCursor)}
        className="rounded-md border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-800 shadow-xs hover:bg-slate-100 disabled:opacity-50"
      >
        {loading
          ? "Loading..."
          : pageBudgetExhausted
            ? "Continue searching"
            : "Load more"}
      </button>
    </div>
  );
}
