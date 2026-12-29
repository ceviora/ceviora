import inbox from './inbox';
const ja = {
  severity: {
    CRITICAL: '緊急',
    HIGH: '高',
    MEDIUM: '中',
    LOW: '低',
    INFO: '情報',
  },
  unreadAnnounce: {
    one: '未読の通知が {count} 件あります',
    other: '未読の通知が {count} 件あります',
  },
  bellUnread: {
    one: '通知（未読 {count} 件）',
    other: '通知（未読 {count} 件）',
  },
  bell: '通知',
  listLabel: '通知の一覧',
  title: '通知',
  markAllRead: 'すべて既読にする',
  loadFailed: '通知を読み込めませんでした。',
  retry: '再試行',
  loading: '読み込み中…',
  empty: '通知はありません。',
  unreadPrefix: '未読: ',
  markReadAria: '既読にする: {title}',
  markRead: '既読にする',
  showMore: 'さらに表示',
  /** 依存の照合の通知（advisory の要約を含む）があるときの出典（ADR-0032 Legal） */
  advisoryAttribution: inbox.ja.advisoryAttribution,
};

const en: typeof ja = {
  severity: {
    CRITICAL: 'Critical',
    HIGH: 'High',
    MEDIUM: 'Medium',
    LOW: 'Low',
    INFO: 'Info',
  },
  unreadAnnounce: {
    one: 'You have {count} unread notification',
    other: 'You have {count} unread notifications',
  },
  bellUnread: {
    one: 'Notifications ({count} unread)',
    other: 'Notifications ({count} unread)',
  },
  bell: 'Notifications',
  listLabel: 'Notifications',
  title: 'Notifications',
  markAllRead: 'Mark all as read',
  loadFailed: 'Could not load notifications.',
  retry: 'Retry',
  loading: 'Loading…',
  empty: 'No notifications.',
  unreadPrefix: 'Unread: ',
  markReadAria: 'Mark as read: {title}',
  markRead: 'Mark as read',
  showMore: 'Show more',
  advisoryAttribution: inbox.en.advisoryAttribution,
};

const notifications = { ja, en };
export default notifications;
