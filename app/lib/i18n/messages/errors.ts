/** The screen that the error boundary (app/components/ui/ErrorBoundary.tsx) shows after a crash. */
const ja = {
  network: {
    message: 'ネットワーク接続に問題があります',
    suggestion: 'インターネット接続を確認して再試行してください',
  },
  auth: {
    message: '認証エラーが発生しました',
    suggestion: '再度ログインしてください',
  },
  notFound: {
    message: 'リソースが見つかりません',
    suggestion: 'ページを更新するか、ダッシュボードに戻ってください',
  },
  server: {
    message: 'サーバーエラーが発生しました',
    suggestion: 'しばらく待ってから再試行してください',
  },
  chunkLoad: {
    message: 'アプリケーションの読み込みエラー',
    suggestion: 'ページを更新してください',
  },
  unexpected: {
    message: '予期しないエラーが発生しました',
    suggestion: 'ページを更新するか、サポートにお問い合わせください',
  },
  component: 'コンポーネント: {name}',
  retrying: '自動的に再試行中... ({count}/{max})',
  retry: '再試行',
  retryLabel: 'エラーから回復を試みる',
  refresh: 'ページ更新',
  refreshLabel: 'ページを更新',
  home: 'ダッシュボードへ',
  homeLabel: 'ダッシュボードに戻る',
  details: 'エラー詳細',
  development: '(開発環境)',
  retryCount: '再試行回数: {count}',
};

const en: typeof ja = {
  network: {
    message: 'There is a problem with the network connection',
    suggestion: 'Check your internet connection and try again',
  },
  auth: {
    message: 'An authentication error occurred',
    suggestion: 'Please sign in again',
  },
  notFound: {
    message: 'The resource was not found',
    suggestion: 'Refresh the page or go back to the dashboard',
  },
  server: {
    message: 'A server error occurred',
    suggestion: 'Please wait a moment and try again',
  },
  chunkLoad: {
    message: 'The application failed to load',
    suggestion: 'Please refresh the page',
  },
  unexpected: {
    message: 'An unexpected error occurred',
    suggestion: 'Refresh the page or contact support',
  },
  component: 'Component: {name}',
  retrying: 'Retrying automatically... ({count}/{max})',
  retry: 'Retry',
  retryLabel: 'Try to recover from the error',
  refresh: 'Refresh',
  refreshLabel: 'Refresh the page',
  home: 'Dashboard',
  homeLabel: 'Go back to the dashboard',
  details: 'Error details',
  development: '(development)',
  retryCount: 'Retries: {count}',
};

const errors = { ja, en };
export default errors;
