/**
 * Get default settings for a channel
 */
export function getDefaultSettings(channel: string): Record<string, unknown> {
  switch (channel) {
    case 'EMAIL':
      return {};
    case 'SLACK':
      return {
        webhookUrl: null,
      };
    case 'WEBHOOK':
      return {
        url: null,
        method: 'POST',
        headers: {},
        includeMetadata: true,
      };
    // SMS and in-app are not sent and have no settings (ADR-0031)
    default:
      return {};
  }
}
