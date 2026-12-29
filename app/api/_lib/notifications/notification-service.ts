/**
 * Notification service - exports modularized components
 * This file maintains backward compatibility while delegating to split modules
 */

export { NotificationService, notificationService } from './service';
export type { NotificationPayload, NotificationResult } from './types';
export { getTestRecipient } from './test-recipient';
