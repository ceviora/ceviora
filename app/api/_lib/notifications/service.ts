/**
 * The notification service: the test send of the settings screen. The real deliveries are the supply-chain and vendor
 * deliveries and the external-notify worker (ADR-0031); the BullMQ job side of this service had no producer and is gone.
 */

import { lazyInstance } from '@/lib/config/lazy-instance';
import { NotificationChannel } from '@/lib/generated/prisma/browser';
import { prisma } from '@/app/lib/prisma';
import { logger } from '@/app/lib/monitoring/logger';
import { EmailChannel } from './channels/email';
import { SlackChannel } from './channels/slack';
import { WebhookChannel } from './channels/webhook';
import { NotificationPayload, NotificationResult } from './types';
import {
  checkTestRecipient,
  getTestRecipient,
  TestEmailNotVerifiedError,
} from './test-recipient';
import {
  SendConfigError,
  classifySendFailure,
} from '@/app/lib/notifications/send-failure';
import { loggedRecipient } from '@/app/lib/notifications/preference-redact';

/**
 * The setting a test is judged and addressed by. E-mail with no saved row is on (it is sent unless a person saved it
 * off, ADR-0031); every other channel needs a saved row that is on. A test of a person with no row writes no delivery
 * log (the log needs a row).
 */
async function settingForTest(
  userId: string,
  channel: NotificationChannel
): Promise<{ channel: string; settings: unknown; isEnabled: boolean }> {
  const saved = await prisma.notificationSetting.findUnique({
    where: { userId_channel: { userId, channel } },
  });
  return saved ?? { channel, settings: {}, isEnabled: channel === 'EMAIL' };
}

interface ChannelSender {
  send(payload: NotificationPayload): Promise<NotificationResult>;
}

export class NotificationService {
  private channels: Map<NotificationChannel, ChannelSender> = new Map();

  constructor() {
    this.initializeChannels();
  }

  /**
   * Filled in the constructor, synchronously: a send right after the service is created finds its channel. In-app has
   * no sender here (the in-app notifications are written by the supply-chain and vendor deliveries) and SMS is not
   * supported: a test of either is refused before a sender is looked up.
   */
  private initializeChannels(): void {
    this.channels.set('EMAIL' as NotificationChannel, new EmailChannel());
    this.channels.set('SLACK' as NotificationChannel, new SlackChannel());
    this.channels.set('WEBHOOK' as NotificationChannel, new WebhookChannel());
  }

  /**
   * Process a notification through the appropriate channel
   */
  private async processNotification(
    payload: NotificationPayload
  ): Promise<NotificationResult> {
    let result: NotificationResult;

    try {
      const channel = this.channels.get(payload.channel);

      if (!channel) {
        throw new Error(`Unsupported channel: ${payload.channel}`);
      }

      result = await channel.send(payload);

      // Log successful delivery
      await this.logDelivery(payload, result);
      return result;
    } catch (error: any) {
      // Log failed delivery
      // The closed code only: the text of an error can carry what the other side answered
      result = {
        success: false,
        channel: payload.channel,
        error: classifySendFailure(error).code,
      };
      await this.logDelivery(payload, result);
      throw error; // The caller (the test send) reports the failure
    }
  }

  /**
   * Log notification delivery attempt
   */
  private async logDelivery(
    payload: NotificationPayload,
    result: NotificationResult
  ): Promise<void> {
    try {
      // Find the notification setting
      const setting = await prisma.notificationSetting.findFirst({
        where: {
          userId: payload.userId,
          channel: payload.channel,
        },
      });

      if (setting) {
        await prisma.notificationLog.create({
          data: {
            settingId: setting.id,
            alertId: payload.alertId,
            channel: payload.channel,
            recipient: loggedRecipient(payload.channel, payload.recipient),
            subject: payload.subject,
            content: payload.content,
            status: result.success ? 'DELIVERED' : 'FAILED',
            errorMessage: result.error,
            sentAt: result.deliveredAt,
            attempts: 1, // A test send is one attempt (the external-notify worker keeps its own count)
          },
        });
      }
    } catch (error) {
      logger.error('Failed to log notification delivery:', error as Error);
      // Don't throw - logging failure shouldn't break notification delivery
    }
  }

  /**
   * Send test notification
   */
  public async sendTestNotification(
    userId: string,
    channel: NotificationChannel
  ): Promise<{ local: boolean }> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new Error('User not found');
    }

    const setting = await settingForTest(userId, channel);
    if (!setting.isEnabled) {
      throw new SendConfigError('CHANNEL_NOT_ENABLED');
    }
    if (channel === 'SMS' || channel === 'IN_APP')
      throw new SendConfigError('CHANNEL_NOT_SUPPORTED');

    // Checked here, where the recipient is chosen, so that no caller can send a test mail to another address. Like the
    // product's own mail (supply-chain, vendors), a test mail goes only to an address the account has verified
    if (channel === 'EMAIL' && user.emailVerified !== true)
      throw new TestEmailNotVerifiedError();
    const recipient = checkTestRecipient(
      channel,
      getTestRecipient(setting, user),
      user.email
    );
    if (typeof recipient !== 'string' || recipient.trim() === '')
      throw new SendConfigError('DESTINATION_MISSING');

    const testPayload: NotificationPayload = {
      alertId: 'test-' + Date.now(),
      userId,
      channel,
      recipient,
      subject: 'Test Notification from Ceviora',
      content:
        'This is a test notification to verify your notification settings are working correctly.',
      type: 'test',
      severity: 'INFO',
    };

    const result = await this.processNotification(testPayload);
    // `local`: the mail was only rendered here (no SMTP_HOST outside production); the screen says nothing went out
    return { local: result?.local === true };
  }
}

// Export singleton instance
// Created on first use, so that importing this module (for example while `next build` collects page data) builds nothing.
export const notificationService = lazyInstance(
  () => new NotificationService()
);
