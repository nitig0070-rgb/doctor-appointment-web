import { getDefaultApiClient, type WebApiClient } from "../../../lib/api/client";
import type {
  MarkAllReadResponse,
  MutateNotificationResponse,
  NotificationCategory,
  NotificationsListResponse,
  UnreadCountResponse,
} from "../../../lib/types/api";
import { generateIdempotencyKey } from "../../../lib/validation/clinic";

export function createNotificationsApi(apiClient?: WebApiClient) {
  const api = apiClient ?? getDefaultApiClient();

  return {
    async listNotifications(params?: {
      limit?: number;
      cursor?: string;
      unreadOnly?: boolean;
      category?: NotificationCategory;
    }): Promise<NotificationsListResponse> {
      return api.get<NotificationsListResponse>("/notifications", {
        limit: params?.limit ?? 20,
        cursor: params?.cursor,
        unreadOnly: params?.unreadOnly ? "true" : undefined,
        category: params?.category,
      });
    },

    async getUnreadCount(): Promise<UnreadCountResponse> {
      return api.get<UnreadCountResponse>("/notifications/unread-count");
    },

    async markRead(
      notificationId: string,
      idempotencyKey = generateIdempotencyKey("ntf-read")
    ): Promise<MutateNotificationResponse> {
      return api.patch<MutateNotificationResponse>(
        `/notifications/${encodeURIComponent(notificationId)}/read`,
        {},
        { idempotencyKey }
      );
    },

    async markUnread(
      notificationId: string,
      idempotencyKey = generateIdempotencyKey("ntf-unread")
    ): Promise<MutateNotificationResponse> {
      return api.patch<MutateNotificationResponse>(
        `/notifications/${encodeURIComponent(notificationId)}/unread`,
        {},
        { idempotencyKey }
      );
    },

    async markAllReadAllBatches(): Promise<MarkAllReadResponse> {
      let totalUpdated = 0;
      let latestUnread = 0;
      let hasMore = false;

      for (let round = 0; round < 10; round += 1) {
        const res = await api.post<MarkAllReadResponse>("/notifications/read-all", {});
        totalUpdated += res.updatedCount;
        latestUnread = res.unreadCount;
        hasMore = res.hasMore;
        if (!hasMore || res.updatedCount === 0) {
          break;
        }
      }

      return {
        updatedCount: totalUpdated,
        unreadCount: latestUnread,
        hasMore,
      };
    },
  };
}

export type NotificationsApi = ReturnType<typeof createNotificationsApi>;
