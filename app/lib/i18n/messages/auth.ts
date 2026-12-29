const ja = {
  tagline: '開発者のシークレットを漏えいから守る',
  heading: 'ログイン',
  email: 'メールアドレス',
  password: 'パスワード',
  submit: 'ログイン',
  submitting: '確認しています…',
  invalid: 'メールアドレスかパスワードが違います',
  locked:
    'ログインの失敗が続いたため、このアカウントは一時的にロックされています。時間をおいてもう一度お試しください',
  badRequest: 'メールアドレスとパスワードを入力してください',
  emailRequired: 'メールアドレスを入力してください',
  passwordRequired: 'パスワードを入力してください',
  emailFormat: 'メールアドレスの形式が正しくありません（例: you@example.com）',
  tooMany: '試行が多すぎます。時間をおいてもう一度お試しください',
  failed: 'ログインできませんでした。時間をおいてもう一度お試しください',
  slowNext:
    '次のページの表示に時間がかかっています。ページを再読み込みしてください。表示されないときは、もう一度ログインしてください',
};

const en: typeof ja = {
  tagline: "Keep developers' secrets from leaking",
  heading: 'Sign in',
  email: 'Email address',
  password: 'Password',
  submit: 'Sign in',
  submitting: 'Checking…',
  invalid: 'The email address or password is incorrect',
  locked:
    'This account is temporarily locked after repeated failed sign-ins. Please wait and try again',
  badRequest: 'Enter your email address and password',
  emailRequired: 'Enter your email address',
  passwordRequired: 'Enter your password',
  emailFormat: 'Enter an email address like you@example.com',
  tooMany: 'Too many attempts. Please wait and try again',
  failed: 'Could not sign in. Please wait a moment and try again',
  slowNext:
    'The next page is taking a long time to load. Reload the page, and sign in again if it still does not appear',
};

const auth = { ja, en };
export default auth;
