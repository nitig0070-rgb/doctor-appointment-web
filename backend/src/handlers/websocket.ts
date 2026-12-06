import type { APIGatewayProxyWebsocketEventV2, APIGatewayProxyResultV2 } from "aws-lambda";
import { createDefaultNotificationServiceFromEnv } from "./notificationRuntime.js";
import type { NotificationService } from "../services/notificationService.js";

export function createWebSocketHandler(customService?: NotificationService) {
  let cachedService: NotificationService | undefined = customService;

  return async function handleWebSocketEvent(
    event: APIGatewayProxyWebsocketEventV2
  ): Promise<APIGatewayProxyResultV2> {
    if (!cachedService) {
      cachedService = createDefaultNotificationServiceFromEnv({
        includeRateLimiter: true,
      });
    }

    const rc = event.requestContext;
    const connectionId = rc.connectionId;
    const routeKey = rc.routeKey;
    const requestId = rc.requestId ?? "ws-internal";

    if (!connectionId) {
      return { statusCode: 400, body: "Missing connectionId" };
    }

    try {
      if (routeKey === "$connect") {
        const queryParams =
          (event as APIGatewayProxyWebsocketEventV2 & {
            queryStringParameters?: Record<string, string | undefined>;
          }).queryStringParameters ?? {};
        const sourceIp =
          (rc as { identity?: { sourceIp?: string } }).identity?.sourceIp ?? "unknown";
        return await cachedService.connectWebSocket({
          connectionId,
          queryParams,
          ipAddress: sourceIp,
          requestId,
        });
      }

      if (routeKey === "$disconnect") {
        return await cachedService.disconnectWebSocket(connectionId);
      }

      if (routeKey === "$default") {
        return await cachedService.handleWebSocketMessage({
          connectionId,
          rawBody: event.body,
        });
      }

      return { statusCode: 400, body: "Unsupported WebSocket route" };
    } catch {
      return { statusCode: 500, body: "Internal WebSocket error" };
    }
  };
}

export const handler = createWebSocketHandler();
