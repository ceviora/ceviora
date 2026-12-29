// The socket event `notifications:update-preferences` and POST /api/notifications/preferences validate with one
// schema (`notificationPreferencesSchema`, also named `notificationPreferencesUpdateSchema`; see
// app/lib/notifications/preference-schema.ts), and both save every preference through savePreference
// (app/lib/notifications/preference-write.ts). The builder is re-exported here only for the existing imports.
export {
  notificationPreferencesSchema,
  type NotificationPreferencesInput,
} from '@/app/lib/notifications/preference-schema';
export {
  buildPreferenceUpsert,
  type PreferenceWrite,
} from '@/app/lib/notifications/preference-write';
