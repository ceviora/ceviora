const ja = {
  appName: 'Ceviora',
  appTagline: '開発者のシークレットを漏えいから守る',
  appDescription:
    '依存パッケージの既知の侵害との照合、CI 設定の危険な箇所の点検、SaaS ベンダーの侵害の通知、失効させるべきシークレットの絞り込みを支援します。',
  skipToContent: '本文へ移動',
  signOut: 'ログアウト',
  close: '閉じる',
  more: 'その他',
  language: '言語',
  team: 'チーム',
  openTeamSettings: 'チーム管理を開く',
  loading: '読み込み中…',
  loadFailed: '読み込めませんでした',
  loadFailedHint: '{message}。時間をおいてもう一度お試しください。',
  retry: '再試行',
  forbidden: 'この画面を見る権限がありません',
};

const en: typeof ja = {
  appName: 'Ceviora',
  appTagline: "Keep developers' secrets from leaking",
  appDescription:
    'Checks dependencies for known compromised versions and CI configuration for risky settings, reports SaaS vendor breaches, and helps you find which secrets to revoke.',
  skipToContent: 'Skip to content',
  signOut: 'Sign out',
  close: 'Close',
  more: 'More',
  language: 'Language',
  team: 'Team',
  openTeamSettings: 'Open team management',
  loading: 'Loading…',
  loadFailed: 'Could not load',
  loadFailedHint: '{message}. Please wait a moment and try again.',
  retry: 'Retry',
  forbidden: 'You do not have permission to view this page',
};

const common = { ja, en };
export default common;
