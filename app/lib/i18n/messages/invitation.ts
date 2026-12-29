const ja = {
  heading: 'チームへの招待',
  lead: '{team} への招待です。あなたの役割は {role} になります。',
  expires: '有効期限: {date} UTC',
  accept: '招待を受ける',
  decline: '辞退する',
  working: '送信しています…',
  accepted: '{team} に参加しました。',
  declined: '招待を辞退しました。',
  goDashboard: 'ダッシュボードへ',
  unusable: 'この招待は使えません',
  unusableHint:
    'リンクが正しくないか、有効期限が切れているか、すでに使われた可能性があります。招待したチームの管理者に、もう一度招待を頼んでください。このアカウントのメールアドレスに届いた招待だけが使えます。',
  unverified: 'メールアドレスを確認してください',
  unverifiedHint:
    'このアカウントのメールアドレスはまだ確認されていないため、招待を受けられません。このインスタンスの管理者に、メールアドレスの確認を頼んでください。確認が済んだら、もう一度このリンクを開いてください。',
  failed: '処理できませんでした。時間をおいてもう一度お試しください',
  tooMany: '試行が多すぎます。時間をおいてもう一度お試しください',
  renewing: 'ログインの状態を確認しています…',
  renewFailed:
    'ログインの状態を確認できませんでした。再読み込みするか、ログインし直してください。',
  reload: '再読み込み',
  signIn: 'ログインする',
  switchAccount: '別のアカウントでログインする',
  signingOut: 'ログアウトしています…',
};

const en: typeof ja = {
  heading: 'Team invitation',
  lead: 'You are invited to {team}. Your role will be {role}.',
  expires: 'Valid until {date} UTC',
  accept: 'Accept invitation',
  decline: 'Decline',
  working: 'Sending…',
  accepted: 'You joined {team}.',
  declined: 'You declined the invitation.',
  goDashboard: 'Go to the dashboard',
  unusable: 'This invitation cannot be used',
  unusableHint:
    'The link may be wrong, expired or already used. Ask an admin of the team to invite you again. Only an invitation sent to this account’s email address can be used.',
  unverified: 'Verify your email address',
  unverifiedHint:
    'This account’s email address has not been verified yet, so the invitation cannot be accepted. Ask the administrator of this instance to verify your email address, then open this link again.',
  failed: 'Could not complete this. Please wait a moment and try again',
  tooMany: 'Too many attempts. Please wait a moment and try again',
  renewing: 'Checking your sign-in…',
  renewFailed:
    'Could not check your sign-in. Reload the page, or sign in again.',
  reload: 'Reload',
  signIn: 'Sign in',
  switchAccount: 'Sign in with another account',
  signingOut: 'Signing out…',
};

const invitation = { ja, en };
export default invitation;
