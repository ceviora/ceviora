import { NextRequest, NextResponse } from 'next/server';
import { NotificationChannel } from '@/lib/generated/prisma/client';
import { verifyAuth, verifyAuthWithBearer } from '../../_lib/auth';
import { z } from 'zod';
import { prisma } from '@/app/lib/prisma';
import { logger } from '@/app/lib/monitoring/logger';
import { authErrorResponse } from '@/app/api/_lib/auth/request-auth';
import { notificationPreferencesUpdateSchema } from '@/app/lib/notifications/preference-schema';
import { redactPreference } from '@/app/lib/notifications/preference-redact';
import { getDefaultSettings } from '@/app/lib/notifications/default-settings';
import { savePreference } from '@/app/lib/notifications/preference-write';
import { findingNoticesSent } from '@/app/lib/supply-chain/notify-queue';
import { externalNotifyEnabled } from '@/app/lib/notifications/external-notify-config';
import { dbTimeoutResponseOrNull } from '@/app/api/_lib/utils/db-error-response';

// One schema for this route and the socket event `notifications:update-preferences` (`notificationPreferencesUpdateSchema`
// is another name of `notificationPreferencesSchema`): a webhook may leave its url out (the stored one is kept) or
// send null (it is cleared), and a url that is sent is SSRF-checked. Every save, here and on the socket, goes through
// savePreference. Webhook headers are accepted for compatibility but never stored.
const UpdatePreferencesSchema = z.object({
  preferences: notificationPreferencesUpdateSchema,
});

/**
 * GET /api/notifications/preferences
 * Get user's notification preferences
 */
export async function GET(request: NextRequest) {
  try {
    const user = await verifyAuthWithBearer(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const preferences = await prisma.notificationSetting.findMany({
      where: { userId: user.sub },
      orderBy: { channel: 'asc' },
    });

    // Include default preferences for channels not yet configured
    const channels: NotificationChannel[] = [
      'EMAIL',
      'SLACK',
      'WEBHOOK',
      'SMS',
      'IN_APP',
    ];
    const configuredChannels = new Set(preferences.map(p => p.channel));

    const allPreferences = channels.map(channel => {
      const existing = preferences.find(p => p.channel === channel);
      if (existing) {
        return redactPreference(existing);
      }

      // Return default preference for unconfigured channel
      return {
        id: null,
        userId: user.sub,
        channel,
        // No row: e-mail is on (it is sent unless a person saved it off, ADR-0031); the other channels are off
        isEnabled: channel === 'EMAIL',
        settings: redactPreference({
          channel,
          settings: getDefaultSettings(channel),
        }).settings,
        severityFilter: [],
        schedule: null,
        createdAt: null,
        updatedAt: null,
      };
    });

    // `externalNotify`: whether incidents reach Slack and webhooks now (ADR-0031 section 4), so the screen can say so
    return NextResponse.json({
      preferences: allPreferences,
      externalNotify: externalNotifyEnabled(),
      // Only when no notice of a finding is sent, so that "on" is not read as "it will come"
      ...(findingNoticesSent() ? {} : { noticesOff: true }),
    });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    logger.error('Failed to get notification preferences:', error);
    const dbTimeout = dbTimeoutResponseOrNull(error);
    if (dbTimeout) return dbTimeout;
    return NextResponse.json(
      { error: 'Failed to get notification preferences' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/notifications/preferences
 * Update user's notification preferences
 */
export async function POST(request: NextRequest) {
  try {
    const user = await verifyAuthWithBearer(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const validatedData = UpdatePreferencesSchema.parse(body);

    const updatedPreferences: unknown[] = [];

    // Update each preference
    for (const pref of validatedData.preferences) {
      const updated = await savePreference(prisma, user.sub, pref);
      updatedPreferences.push(redactPreference(updated));
    }

    // Emit update via Socket.IO if connected
    const io = (global as any).io;
    if (io) {
      io.to(`user:${user.sub}`).emit('preferences:updated', {
        preferences: updatedPreferences,
        timestamp: new Date(),
      });
    }

    return NextResponse.json({
      message: 'Preferences updated successfully',
      preferences: updatedPreferences,
    });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid request data', details: error.issues },
        { status: 400 }
      );
    }

    logger.error('Failed to update notification preferences:', error);
    const dbTimeout = dbTimeoutResponseOrNull(error);
    if (dbTimeout) return dbTimeout;
    return NextResponse.json(
      { error: 'Failed to update notification preferences' },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/notifications/preferences
 * Reset user's notification preferences to defaults
 */
export async function DELETE(request: NextRequest) {
  try {
    const user = await verifyAuthWithBearer(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    await prisma.notificationSetting.deleteMany({
      where: { userId: user.sub },
    });

    return NextResponse.json({
      message: 'Notification preferences reset successfully',
    });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    logger.error('Failed to reset notification preferences:', error);
    const dbTimeout = dbTimeoutResponseOrNull(error);
    if (dbTimeout) return dbTimeout;
    return NextResponse.json(
      { error: 'Failed to reset notification preferences' },
      { status: 500 }
    );
  }
}
