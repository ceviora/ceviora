/**
 * 画面の文言の辞書。名前空間ごとに 1 ファイルで、同じファイルに ja と en を並べる（`en: typeof ja` で
 * キーの過不足を型で止める）。文言の中の `{name}` は format() で埋める。
 */
import type { Locale } from './locale';
import admin from './messages/admin';
import auth from './messages/auth';
import commands from './messages/commands';
import common from './messages/common';
import errors from './messages/errors';
import github from './messages/github';
import inbox from './messages/inbox';
import invitation from './messages/invitation';
import nav from './messages/nav';
import notifications from './messages/notifications';
import overview from './messages/overview';
import projects from './messages/projects';
import settings from './messages/settings';
import teamSettings from './messages/teamSettings';
import vendors from './messages/vendors';
import workflowRules from './messages/workflowRules';

export const NAMESPACES = {
  admin,
  auth,
  commands,
  common,
  errors,
  github,
  inbox,
  invitation,
  nav,
  notifications,
  overview,
  projects,
  settings,
  teamSettings,
  vendors,
  workflowRules,
};

type Namespaces = typeof NAMESPACES;
export type Messages = { [K in keyof Namespaces]: Namespaces[K]['ja'] };

const cache = new Map<Locale, Messages>();

export function getMessages(locale: Locale): Messages {
  let messages = cache.get(locale);
  if (!messages) {
    messages = Object.fromEntries(
      Object.entries(NAMESPACES).map(([name, ns]) => [name, ns[locale]])
    ) as Messages;
    cache.set(locale, messages);
  }
  return messages;
}

/** `{name}` を vars の値で置き換える。vars に無い名前はそのまま残す（訳の抜けが画面で見える）。 */
export function format(
  template: string,
  vars: Record<string, string | number>
): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.hasOwn(vars, key) ? String(vars[key]) : match
  );
}
