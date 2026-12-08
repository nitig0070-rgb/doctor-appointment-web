import { createDefaultNotificationServiceAsync } from "./notificationRuntime.js";
import type {
  NotificationRecoverySweepResult,
  NotificationService,
} from "../services/notificationService.js";

export function createNotificationRecoveryHandler(
  notificationService?: NotificationService,
  deps?: { logger?: (line: string) => void }
) {
  let cachedService: NotificationService | undefined = notificationService;
  const log = deps?.logger ?? ((line: string) => console.info(line));

  return async function handleNotificationRecovery(): Promise<NotificationRecoverySweepResult> {
    if (!cachedService) {
      cachedService = await createDefaultNotificationServiceAsync();
    }
    const result = await cachedService.runRecoverySweep();
    const hasDeadLetter = result.deadLettered > 0;

    log(
      JSON.stringify({
        event: hasDeadLetter
          ? "NOTIFICATION_OUTBOX_DEAD_LETTER"
          : "NOTIFICATION_RECOVERY_SWEEP_COMPLETED",
        metrics: result,
      })
    );

    return result;
  };
}

export const handler = createNotificationRecoveryHandler();
