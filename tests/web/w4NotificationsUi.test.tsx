import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDefaultSessionManager } from "../../lib/auth/session";
import { NotificationBell } from "../../components/notifications/NotificationBell";
import { NotificationDrawer } from "../../components/notifications/NotificationDrawer";
import { AuthProvider } from "../../features/auth/hooks/useAuth";
import { NotificationProvider } from "../../features/notifications/hooks/useNotifications";
import NotificationsPage from "../../app/notifications/page";

const navMocks = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  pathname: "/notifications",
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: navMocks.replace, push: navMocks.push }),
  usePathname: () => navMocks.pathname,
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

class FakeBrowserWebSocket {
  public static instances: FakeBrowserWebSocket[] = [];
  public readyState = 0;
  public onopen: ((ev: unknown) => void) | null = null;
  public onmessage: ((ev: { data: unknown }) => void) | null = null;
  public onerror: ((ev: unknown) => void) | null = null;
  public onclose: ((ev: { code?: number }) => void) | null = null;
  public sent: string[] = [];

  constructor(public readonly url: string) {
    FakeBrowserWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitMessage(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  emitClose(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1006 });
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Stage W4 RTL — Live Notifications UI, Optimistic Rollback & WebSocket Updates", () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    window.sessionStorage.clear();
    getDefaultSessionManager().clearSession("manual");
    FakeBrowserWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: typeof FakeBrowserWebSocket }).WebSocket =
      FakeBrowserWebSocket;

    getDefaultSessionManager().setLoginSession({
      accessToken: "pat-tok",
      idToken: "pat-id",
      refreshToken: "pat-ref",
      expiresIn: 3600,
      user: {
        userId: "u-pat-1",
        email: "pat@example.com",
        name: "Asha",
        role: "PATIENT",
      },
    });
  });

  afterEach(() => {
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      originalWebSocket;
  });

  it("renders live WebSocket notifications without page refresh, supports optimistic toggle rollback, and runs mark-all-read batches", async () => {
    let failNextToggle = true;
    let markAllCallCount = 0;

    const initialNotif = {
      notificationId: "ntf-1",
      category: "APPOINTMENT",
      eventType: "APPOINTMENT_BOOKED",
      title: "Booking Pending",
      message: "Your request was submitted.",
      entityType: "APPOINTMENT",
      entityId: "appt-1",
      appointmentId: "appt-1",
      isRead: false,
      createdAt: "2026-12-06T10:00:00.000Z",
      updatedAt: "2026-12-06T10:00:00.000Z",
    };

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith("/me")) {
          return jsonResponse({
            userId: "u-pat-1",
            email: "pat@example.com",
            name: "Asha",
            role: "PATIENT",
            emailVerified: true,
            approvalStatus: "ACTIVE",
          });
        }
        if (url.endsWith("/realtime/ws-ticket")) {
          return jsonResponse({
            ticket: "ws_ticket_1234567890123456789012345678",
            expiresInSeconds: 30,
            wsEndpoint: "ws://127.0.0.1:4001",
          });
        }
        if (url.includes("/notifications?") && method === "GET") {
          return jsonResponse({
            items: [initialNotif],
            unreadCount: 1,
            hasMore: false,
            pageBudgetExhausted: false,
            serverTime: "2026-12-06T10:00:00.000Z",
          });
        }
        if (url.includes("/notifications/ntf-1/read") && method === "PATCH") {
          if (failNextToggle) {
            failNextToggle = false;
            return jsonResponse(
              { error: { code: "INTERNAL_ERROR", message: "Transient DB write failure" } },
              500
            );
          }
          return jsonResponse({
            notification: { ...initialNotif, isRead: true },
            unreadCount: 1,
            alreadyInState: false,
            replayed: false,
          });
        }
        if (url.endsWith("/notifications/read-all") && method === "POST") {
          markAllCallCount += 1;
          return jsonResponse({
            updatedCount: markAllCallCount === 1 ? 12 : 1,
            unreadCount: markAllCallCount === 1 ? 1 : 0,
            hasMore: markAllCallCount === 1,
          });
        }
        return jsonResponse({});
      });

    render(
      <AuthProvider>
        <NotificationProvider>
          <NotificationBell />
          <NotificationDrawer />
        </NotificationProvider>
      </AuthProvider>
    );

    await waitFor(() => {
      expect(FakeBrowserWebSocket.instances.length).toBe(1);
    });
    expect(FakeBrowserWebSocket.instances[0]!.url).toBe(
      "ws://127.0.0.1:4001?ticket=ws_ticket_1234567890123456789012345678"
    );

    act(() => {
      FakeBrowserWebSocket.instances[0]!.emitOpen();
    });

    await waitFor(() => {
      expect(
        screen.getByRole("button", {
          name: /notifications \(1 unread, status: live\)/i,
        })
      ).toBeInTheDocument();
    });

    // Open drawer and confirm initial item + live connection banner
    fireEvent.click(
      screen.getByRole("button", {
        name: /notifications \(1 unread, status: live\)/i,
      })
    );
    expect(screen.getByText("Real-time WebSocket live")).toBeInTheDocument();
    expect(screen.getByText("Booking Pending")).toBeInTheDocument();

    // Push live WebSocket notification -> unread counter and drawer update immediately
    act(() => {
      FakeBrowserWebSocket.instances[0]!.emitMessage({
        type: "notification.created",
        notification: {
          notificationId: "ntf-2",
          category: "APPOINTMENT",
          eventType: "APPOINTMENT_CONFIRMED",
          title: "Appointment Confirmed Live",
          message: "Dr. Nair confirmed your booking.",
          entityType: "APPOINTMENT",
          entityId: "appt-1",
          appointmentId: "appt-1",
          isRead: false,
          createdAt: "2026-12-06T10:02:00.000Z",
          updatedAt: "2026-12-06T10:02:00.000Z",
        },
        unreadCount: 2,
        entityEvent: {
          entityType: "APPOINTMENT",
          entityId: "appt-1",
          appointmentId: "appt-1",
          appointmentStatus: "CONFIRMED",
        },
        serverTime: "2026-12-06T10:02:00.000Z",
      });
    });

    await waitFor(() => {
      expect(screen.getByText("Appointment Confirmed Live")).toBeInTheDocument();
    });
    expect(screen.getByText("Notifications (2 unread)")).toBeInTheDocument();

    // Click "Mark read" on ntf-1 -> first call returns 500 -> rolls back unread count to 2
    const markReadButtons = screen.getAllByRole("button", {
      name: /mark read/i,
    });
    fireEvent.click(markReadButtons[1]!);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Transient DB write failure"
      );
    });
    expect(screen.getByText("Notifications (2 unread)")).toBeInTheDocument();

    // Retry "Mark read" -> succeeds with Idempotency-Key & decrements to 1
    fireEvent.click(
      screen.getAllByRole("button", { name: /^mark read$/i })[1]!
    );
    await waitFor(() => {
      expect(screen.getByText("Notifications (1 unread)")).toBeInTheDocument();
    });
    const patchCall = fetchSpy.mock.calls.find(([u]) =>
      String(u).includes("/notifications/ntf-1/read")
    );
    expect(
      (patchCall?.[1]?.headers as Record<string, string>)["Idempotency-Key"]
    ).toBeTruthy();

    // Mark all read runs 2 batches until 0 unread
    fireEvent.click(screen.getByRole("button", { name: /mark all read/i }));
    await waitFor(() => {
      expect(screen.getByText("Notifications (0 unread)")).toBeInTheDocument();
    });
    expect(markAllCallCount).toBe(2);

    // WebSocket drop switches status text cleanly to Reconnecting fallback
    act(() => {
      FakeBrowserWebSocket.instances[0]!.emitClose();
    });
    await waitFor(() => {
      expect(
        screen.getByText("Reconnecting stream (25s fallback active)")
      ).toBeInTheDocument();
    });
  });

  it("renders full /notifications page with filters and live connection subtitle", async () => {
    const prevWsEnv = process.env.NEXT_PUBLIC_WS_ENDPOINT;
    process.env.NEXT_PUBLIC_WS_ENDPOINT = "";
    try {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.endsWith("/me")) {
          return jsonResponse({
            userId: "u-pat-1",
            email: "pat@example.com",
            name: "Asha",
            role: "PATIENT",
            emailVerified: true,
            approvalStatus: "ACTIVE",
          });
        }
        if (url.endsWith("/realtime/ws-ticket")) {
          return jsonResponse({
            ticket: "ws_ticket_page_12345678901234567890",
            expiresInSeconds: 30,
            wsEndpoint: "",
          });
        }
        if (url.includes("/notifications")) {
          return jsonResponse({
            items: [],
            unreadCount: 0,
            hasMore: false,
            pageBudgetExhausted: false,
            serverTime: "2026-12-06T10:00:00.000Z",
          });
        }
        return jsonResponse({});
      });

      render(
        <AuthProvider>
          <NotificationProvider>
            <NotificationsPage />
          </NotificationProvider>
        </AuthProvider>
      );

      await waitFor(() => {
        expect(
          screen.getByRole("heading", { name: "Notification Center" })
        ).toBeInTheDocument();
      });
      await waitFor(() => {
        expect(
          screen.getByText(/polling fallback \(25s\)/i)
        ).toBeInTheDocument();
      });
      expect(screen.getByText("No matching notifications")).toBeInTheDocument();
    } finally {
      process.env.NEXT_PUBLIC_WS_ENDPOINT = prevWsEnv;
    }
  });
});
