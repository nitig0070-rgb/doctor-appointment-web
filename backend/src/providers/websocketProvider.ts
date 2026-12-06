import {
  ApiGatewayManagementApiClient,
  DeleteConnectionCommand,
  PostToConnectionCommand,
} from "@aws-sdk/client-apigatewaymanagementapi";

export type WebSocketSendResult = "SENT" | "GONE";

export interface WebSocketPublisher {
  sendToConnection(connectionId: string, payload: unknown): Promise<WebSocketSendResult>;
  closeConnection(connectionId: string): Promise<void>;
}

function isGoneError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const candidate = err as {
    name?: string;
    $metadata?: { httpStatusCode?: number };
    statusCode?: number;
  };
  return (
    candidate.name === "GoneException" ||
    candidate.$metadata?.httpStatusCode === 410 ||
    candidate.statusCode === 410
  );
}

/**
 * Strips wss:// / https:// mistakes and converts WebSocket URLs into Management API HTTPS endpoints.
 */
export function normalizeManagementEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  if (trimmed.startsWith("wss://")) {
    return `https://${trimmed.slice("wss://".length)}`;
  }
  return trimmed;
}

export class AwsApiGatewayWebSocketPublisher implements WebSocketPublisher {
  private readonly client: Pick<ApiGatewayManagementApiClient, "send">;

  constructor(options: {
    endpoint: string;
    region: string;
    client?: Pick<ApiGatewayManagementApiClient, "send">;
  }) {
    const normalized = normalizeManagementEndpoint(options.endpoint);
    this.client =
      options.client ??
      new ApiGatewayManagementApiClient({
        endpoint: normalized,
        region: options.region,
      });
  }

  async sendToConnection(
    connectionId: string,
    payload: unknown
  ): Promise<WebSocketSendResult> {
    const serialized = JSON.stringify(payload);
    try {
      await this.client.send(
        new PostToConnectionCommand({
          ConnectionId: connectionId,
          Data: Buffer.from(serialized, "utf8"),
        })
      );
      return "SENT";
    } catch (err) {
      if (isGoneError(err)) {
        return "GONE";
      }
      throw err;
    }
  }

  async closeConnection(connectionId: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteConnectionCommand({
          ConnectionId: connectionId,
        })
      );
    } catch (err) {
      if (isGoneError(err)) {
        return;
      }
      throw err;
    }
  }
}

export class NoopWebSocketPublisher implements WebSocketPublisher {
  async sendToConnection(): Promise<WebSocketSendResult> {
    return "SENT";
  }

  async closeConnection(): Promise<void> {
    return;
  }
}
