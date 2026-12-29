/**
 * Notification types and interfaces
 */

import { NotificationChannel } from '@/lib/generated/prisma/browser';
import type { WebhookNotificationType } from '@/app/lib/notifications/outbound-message';

export interface NotificationPayload {
  alertId: string;
  userId: string;
  channel: NotificationChannel;
  recipient: string;
  subject?: string;
  content: string;
  /** What the message is about (the webhook body's `type`); a send without one is a test */
  type?: WebhookNotificationType;
  severity?: string;
  /** A path inside the app that the message links to (the link is left out unless it passes the checks) */
  path?: string;
  data?: Record<string, string>;
  /** When the notification was made (the webhook body's `createdAt`); a send without one says now */
  createdAt?: Date;
}

export interface NotificationResult {
  success: boolean;
  channel: NotificationChannel | string;
  deliveredAt?: Date;
  /** The message was only rendered on this machine, nothing was sent out (e-mail without SMTP_HOST outside production) */
  local?: boolean;
  error?: string;
}
