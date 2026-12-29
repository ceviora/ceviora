import type { TestFailureCode } from '@/app/lib/notifications/send-failure-codes';

const ja = {
  title: '設定',
  navLabel: '設定の項目',
  navAccount: 'アカウント',
  navNotifications: '通知',
  description: 'アカウントと表示の設定です。',
  profile: 'プロフィール',
  name: '名前',
  email: 'メールアドレス',
  role: '権限',
  roles: {
    USER: '利用者',
    ADMIN: '管理者',
    SUPER_ADMIN: '全体の管理者',
  },
  other: '表示とライセンス',
  languageHint: 'この端末のブラウザに保存されます。',
  integrations: 'GitHub 連携',
  licenses: 'オープンソースのライセンス',
  licensesHint: '使っているオープンソースの著作権表示とライセンスです。',
  licensesDescription:
    'Ceviora は次のオープンソースのソフトウェアを使っています。各ソフトウェアの著作権表示とライセンスの本文は、入手できた範囲で下のファイルにあります。本文が同梱されていないものは、標準の本文の場所を書いています。',
  licensesOpen: 'ライセンスの一覧をダウンロードする（テキスト）',
  licensesMissing:
    'ライセンスの一覧はビルド時に作られます。この環境ではまだ作られていません。',

  err: {
    unauthorized: 'ログインの有効期限が切れました。ログインし直してください。',
    rateLimited:
      '試行が多すぎます。{wait}しばらくしてからもう一度お試しください。',
    rateLimitedWait: 'あと約 {minutes} 分待ってください。',
    server: 'サーバーで問題が起きました。時間をおいてもう一度お試しください。',
    network:
      'サーバーに接続できませんでした。通信を確かめて、もう一度お試しください。',
    invalid: '入力内容が受け付けられませんでした。内容を確かめてください。',
  },
  save: '保存',
  saving: '保存中…',
  saved: '保存しました。',
  cancel: 'キャンセル',
  nameForm: {
    label: '名前',
    hint: '1〜100 文字。画面とメールに表示されます。',
    required: '名前を入力してください。',
    tooLong: '名前は 100 文字以内にしてください。',
    emailNote: 'メールアドレスは変更できません。',
  },
  password: {
    title: 'パスワードの変更',
    description:
      'パスワードを変更すると、この端末を含むすべてのセッションが終了します。変更後はもう一度ログインしてください。',
    current: '現在のパスワード',
    next: '新しいパスワード',
    nextHint:
      '12 文字以上で、大文字・小文字・数字・記号（!@#$%^&*(),.?":{}|<>）を含めてください。',
    confirm: '新しいパスワード（確認）',
    submit: 'パスワードを変更する',
    submitting: '変更中…',
    currentRequired: '現在のパスワードを入力してください。',
    tooShort: '新しいパスワードは 12 文字以上にしてください。',
    mismatch: '確認のパスワードが一致しません。',
    currentWrong:
      '現在のパスワードが違います。5 回続けて間違えると、15 分間変更できなくなります。',
    needUpper: '新しいパスワードに大文字を含めてください。',
    needLower: '新しいパスワードに小文字を含めてください。',
    needNumber: '新しいパスワードに数字を含めてください。',
    needSpecial: '新しいパスワードに記号を含めてください。',
    predictable:
      '新しいパスワードが単純すぎます。推測されにくいものにしてください。',
    same: '新しいパスワードは現在と異なるものにしてください。',
    tooSoon: '前回の変更から日が浅いため、まだ変更できません。',
    failed: 'パスワードを変更できませんでした。入力を確かめてください。',
    doneTitle: 'パスワードを変更しました',
    done: '安全のため、この端末を含むすべてのセッションを終了しました。新しいパスワードでログインし直してください。',
    toLogin: 'ログイン画面へ',
  },
  sessions: {
    title: 'ログイン中のセッション',
    description:
      '自分のアカウントでログインしている端末です。心当たりのないものは終了してください。「すべて終了」は、この端末も含みます。',
    loading: 'セッションを読み込んでいます',
    loadFailed: 'セッションの一覧を読み込めませんでした',
    empty: 'ログイン中のセッションはありません。',
    current: 'この端末',
    currentGroup: 'この端末のセッション',
    othersTitle: '他の端末（{count} 件）',
    othersEmpty: '他の端末にログインしているセッションはありません。',
    lastActive: '最終利用',
    lastActiveAgo: '{when}（{ago}）',
    startedAt: '開始',
    untitled: 'セッション',
    untitledAt: 'セッション（開始 {started}）',
    untitledLastActive: 'セッション（最終利用 {when}）',
    showMore: '残り {count} 件を表示',
    showLess: '表示を減らす',
    end: '終了',
    endLabel: '{device}のセッションを終了',
    endCurrentLabel: 'この端末のセッションを終了（ログアウト）',
    endAll: 'すべてのセッションを終了',
    endTitle: 'このセッションを終了しますか',
    endBody: '{device}（最終利用 {last}）をログアウトさせます。',
    endCurrentTitle: 'この端末をログアウトしますか',
    endCurrentBody:
      'この端末のセッションを終了します。ログイン画面に移ります。',
    endAllTitle: 'すべてのセッションを終了しますか',
    endAllBody:
      'この端末を含む、ログイン中のすべてのセッション（{count} 件）を終了します。すべての端末でもう一度ログインが必要です。',
    confirm: '終了する',
    confirmAll: 'すべて終了する',
    ending: '終了中…',
    ended: 'セッションを終了しました。',
    alreadyEnded: 'このセッションは、すでに終了していました。',
    failed: 'セッションを終了できませんでした。',
    count: '{count} 件',
  },
  notify: {
    title: '通知の宛先',
    description:
      'メールの受け取りを切り替え、Slack と Webhook の宛先を登録します。Slack と Webhook への事案の通知は準備中で、届くのはテスト送信だけです。',
    descriptionExternal:
      'メールの受け取りを切り替え、Slack と Webhook の宛先を登録します。有効にした宛先には、メール・アプリ内と同じ事案の通知も届きます。',
    detailTitle: '届く通知のしくみ',
    detailBody:
      '依存の侵害と脆弱性・ベンダーの事案・不審な送信の通知が対象です。メールの対象と上限は、メールの欄に書いています。Slack と Webhook へは、サーバーの設定で有効なとき、チームの OWNER または ADMIN にだけ届きます。テスト送信は、保存した内容で宛先の設定を確認するためだけのものです。',
    state: {
      on: '有効',
      off: '無効',
      unset: '未設定',
      testOnly: 'テスト送信のみ',
    },
    unsaved: '未保存の変更があります',
    dangerTitle: '危険な操作',
    dangerBody:
      'メール・Slack・Webhook のすべての設定を削除して、初期状態に戻します。元に戻せません。',
    loading: '通知の設定を読み込んでいます',
    loadFailed: '通知の設定を読み込めませんでした',
    enabled: 'この宛先に通知する',
    secretSaved: '保存済みです。URL は機密情報のため全文は表示しません。',
    change: '変更する',
    keepSaved: '変更しない',
    keepHint: '空のまま保存すると、保存済みの URL をそのまま使います。',
    save: '保存',
    test: 'テスト送信',
    testing: '送信中…',
    testDirty: 'テスト送信は、保存した内容で行います。先に保存してください。',
    testOk: 'テスト通知を送りました。届いたか確かめてください。',
    testLocal:
      'この環境ではメールを外へ送りません（SMTP_HOST が未設定）。メールの内容は作りましたが、届きません。',
    testFailed: 'テスト通知を送れませんでした。宛先の設定を確かめてください。',
    testNeedsEnabled: '通知を有効にして保存すると、テスト送信できます。',
    testEmailOwnOnly:
      'テスト送信は、アカウントのメールアドレスにだけ送れます。',
    testFailures: {
      CHANNEL_NOT_ENABLED:
        'この宛先の通知が有効な状態で保存されていません。有効にして保存してからもう一度試してください。',
      DESTINATION_MISSING:
        '宛先の URL が保存されていません。URL を入力して保存してからもう一度試してください。',
      CHANNEL_NOT_SUPPORTED: 'この宛先にはテスト送信できません。',
      WEBHOOK_URL_IS_SLACK:
        '保存されている URL は Slack の Incoming Webhook です。Slack の欄に登録してください。',
      TEST_EMAIL_NOT_VERIFIED:
        'アカウントのメールアドレスがまだ確認されていないため、テスト送信できません。',
      DESTINATION_NOT_ALLOWED:
        'この URL へは送れません。外から届く https の宛先を指定してください。',
      DESTINATION_REJECTED:
        '宛先がテストを受け付けませんでした。URL が今も有効か、宛先側の設定を確かめてください。',
      DESTINATION_RATE_LIMITED:
        '宛先が受け付ける回数の上限に達しました。しばらくしてからもう一度試してください。',
      DESTINATION_UNAVAILABLE:
        '宛先から応答がありませんでした。しばらくしてからもう一度試してください。',
    } satisfies Record<TestFailureCode, string>,
    webhookUrlIsSlack:
      'これは Slack の Incoming Webhook の URL です。Webhook ではなく、Slack の欄に登録してください。',
    invalidUrl:
      '使えない URL です。https で始まる、外部から届く宛先を指定してください。',
    invalidSlackUrl:
      '使えない URL です。Slack の Incoming Webhook の URL（https://hooks.slack.com/services/…）を指定してください。',
    urlRequired: 'URL を入力してください。',
    notHttps: 'URL は https:// で始めてください。',
    email: {
      title: 'メール',
      rulesTitle: '通知の対象と上限を見る',
      account: 'メールは、アカウントのメールアドレス（{email}）に届きます。',
      rules:
        '有効のときは、使っているベンダーの侵害の確定と、依存の侵害の確定（malicious）の通知メールを、確認済みのアドレスの OWNER と ADMIN が受け取ります。無効にするとこの 2 つのメールは届きません（アプリ内の通知は届きます）。不審な送信のメールはこの設定にかかわらず届きます（プルリクエストの ref への送信は、アプリ内の通知だけです）。依存の侵害の確定（malicious）のメールはプロジェクトごとに 1 時間 {max} 通までで、超えた分はアプリ内の通知で届きます。',
    },
    slack: {
      title: 'Slack',
      url: 'Incoming Webhook の URL',
      urlHint: 'https://hooks.slack.com/services/ で始まる URL です。',
    },
    webhook: {
      title: 'Webhook',
      url: '送信先の URL',
      urlHint:
        'https の URL だけ使えます。社内のアドレスなど、外から届かない宛先は使えません。',
    },
    reset: '通知の設定を初期状態に戻す',
    resetTitle: '通知の設定を初期状態に戻しますか',
    resetBody:
      'メール・Slack・Webhook を含むすべての通知の設定を削除します。元に戻せません。',
    resetConfirm: '初期状態に戻す',
    resetting: '戻し中…',
    resetDone: '通知の設定を初期状態に戻しました。',
    resetFailed: '初期状態に戻せませんでした。',
  },
  team: 'チーム',
};

const en: typeof ja = {
  title: 'Settings',
  navLabel: 'Settings sections',
  navAccount: 'Account',
  navNotifications: 'Notifications',
  description: 'Your account and display settings.',
  profile: 'Profile',
  name: 'Name',
  email: 'Email',
  role: 'Role',
  roles: {
    USER: 'User',
    ADMIN: 'Admin',
    SUPER_ADMIN: 'Super admin',
  },
  other: 'Display and licenses',
  languageHint: 'Remembered in this browser.',
  integrations: 'GitHub integration',
  licenses: 'Open source licenses',
  licensesHint: 'Copyright notices and licenses of the open source we use.',
  licensesDescription:
    'Ceviora uses the open source software listed below. The copyright notice and license text of each package are in the file below, as far as they could be obtained. Where a package ships no license text, the file points to the standard text.',
  licensesOpen: 'Download the license list (text)',
  licensesMissing:
    'The license list is generated at build time. It has not been generated in this environment yet.',

  err: {
    unauthorized: 'Your sign-in has expired. Please sign in again.',
    rateLimited: 'Too many attempts. {wait}Please try again later.',
    rateLimitedWait: 'Wait about {minutes} min. ',
    server: 'Something went wrong on the server. Please try again in a moment.',
    network: 'Could not reach the server. Check your connection and try again.',
    invalid: 'The input was not accepted. Please check it.',
  },
  save: 'Save',
  saving: 'Saving…',
  saved: 'Saved.',
  cancel: 'Cancel',
  nameForm: {
    label: 'Name',
    hint: '1 to 100 characters. Shown on screen and in emails.',
    required: 'Enter a name.',
    tooLong: 'The name must be 100 characters or fewer.',
    emailNote: 'The email address cannot be changed.',
  },
  password: {
    title: 'Change password',
    description:
      'Changing your password signs out every session, including this device. Sign in again afterwards.',
    current: 'Current password',
    next: 'New password',
    nextHint:
      'At least 12 characters, with upper case, lower case, a number and a symbol (!@#$%^&*(),.?":{}|<>).',
    confirm: 'New password (confirm)',
    submit: 'Change password',
    submitting: 'Changing…',
    currentRequired: 'Enter your current password.',
    tooShort: 'The new password must be at least 12 characters.',
    mismatch: 'The confirmation does not match.',
    currentWrong:
      'The current password is wrong. After 5 wrong attempts in a row, changes are locked for 15 minutes.',
    needUpper: 'The new password needs an upper case letter.',
    needLower: 'The new password needs a lower case letter.',
    needNumber: 'The new password needs a number.',
    needSpecial: 'The new password needs a symbol.',
    predictable:
      'The new password is too predictable. Choose one that is harder to guess.',
    same: 'The new password must differ from the current one.',
    tooSoon: 'The password was changed too recently to change it again yet.',
    failed: 'Could not change the password. Please check the input.',
    doneTitle: 'Password changed',
    done: 'For safety, every session, including this device, was signed out. Sign in again with the new password.',
    toLogin: 'Go to sign in',
  },
  sessions: {
    title: 'Signed-in sessions',
    description:
      'The devices signed in to your account. End any you do not recognize. "End all" includes this device.',
    loading: 'Loading sessions',
    loadFailed: 'Could not load the session list',
    empty: 'There are no signed-in sessions.',
    current: 'This device',
    currentGroup: 'Session of this device',
    othersTitle: 'Other devices ({count})',
    othersEmpty: 'No other device is signed in.',
    lastActive: 'Last active',
    lastActiveAgo: '{when} ({ago})',
    startedAt: 'Started',
    untitled: 'Session',
    untitledAt: 'Session (started {started})',
    untitledLastActive: 'Session (last active {when})',
    showMore: 'Show the other {count}',
    showLess: 'Show fewer',
    end: 'End',
    endLabel: 'End the session of {device}',
    endCurrentLabel: 'End the session of this device (sign out)',
    endAll: 'End all sessions',
    endTitle: 'End this session?',
    endBody: 'This signs out {device} (last active {last}).',
    endCurrentTitle: 'Sign out of this device?',
    endCurrentBody:
      'This ends the session of this device and takes you to the sign-in page.',
    endAllTitle: 'End all sessions?',
    endAllBody:
      'This ends every signed-in session ({count}), including this device. You will need to sign in again everywhere.',
    confirm: 'End session',
    confirmAll: 'End all',
    ending: 'Ending…',
    ended: 'The session was ended.',
    alreadyEnded: 'That session had already ended.',
    failed: 'Could not end the session.',
    count: '{count}',
  },
  notify: {
    title: 'Notification destinations',
    description:
      'Switch email on or off, and register Slack and webhook destinations. Sending incidents to Slack and webhooks is not available yet: only the test reaches them.',
    descriptionExternal:
      'Switch email on or off, and register Slack and webhook destinations. The destinations you switch on also get the same incident notifications as the email and the app.',
    detailTitle: 'How notifications reach you',
    detailBody:
      'Notifications cover compromised and vulnerable dependencies, vendor incidents and suspicious submissions. What email covers, and its limit, is written in the email section. Slack and webhooks get them only while the server switch is on, and only for owners and admins of a team. A test is sent with the saved settings, only to check the destination.',
    state: { on: 'On', off: 'Off', unset: 'Not set', testOnly: 'Test only' },
    unsaved: 'Unsaved changes',
    dangerTitle: 'Danger zone',
    dangerBody:
      'Deletes every setting of email, Slack and webhook and returns them to the initial state. This cannot be undone.',
    loading: 'Loading notification settings',
    loadFailed: 'Could not load the notification settings',
    enabled: 'Notify this destination',
    secretSaved: 'Saved. The URL is a secret, so it is not shown in full.',
    change: 'Change',
    keepSaved: 'Keep',
    keepHint: 'Leave it empty to keep using the saved URL.',
    save: 'Save',
    test: 'Send a test',
    testing: 'Sending…',
    testDirty: 'The test uses the saved settings. Save first.',
    testOk: 'The test notification was sent. Check that it arrived.',
    testLocal:
      'This environment does not send email out (SMTP_HOST is not set). The message was built but will not arrive.',
    testFailed:
      'Could not send the test notification. Check the destination settings.',
    testNeedsEnabled: 'Turn notifications on and save to send a test.',
    testEmailOwnOnly: 'A test is sent to your account address only.',
    testFailures: {
      CHANNEL_NOT_ENABLED:
        'This destination is not saved as on. Turn it on, save, and try again.',
      DESTINATION_MISSING:
        'No destination URL is saved. Enter a URL, save, and try again.',
      CHANNEL_NOT_SUPPORTED: 'A test cannot be sent to this destination.',
      WEBHOOK_URL_IS_SLACK:
        'The saved URL is a Slack Incoming Webhook. Register it in the Slack section.',
      TEST_EMAIL_NOT_VERIFIED:
        'A test cannot be sent because your account email address is not verified yet.',
      DESTINATION_NOT_ALLOWED:
        'Ceviora cannot send to this URL. Give an https address that is reachable from outside.',
      DESTINATION_REJECTED:
        'The destination did not accept the test. Check that the URL is still valid and the settings on the other side.',
      DESTINATION_RATE_LIMITED:
        'The destination reached its limit. Wait a while and try again.',
      DESTINATION_UNAVAILABLE:
        'The destination did not answer. Wait a while and try again.',
    },
    webhookUrlIsSlack:
      'This is a Slack Incoming Webhook URL. Register it in the Slack section, not as a webhook.',
    invalidUrl:
      'That URL cannot be used. Give an https address that is reachable from outside.',
    invalidSlackUrl:
      'That URL cannot be used. Give a Slack Incoming Webhook URL (https://hooks.slack.com/services/…).',
    urlRequired: 'Enter a URL.',
    notHttps: 'The URL must start with https://.',
    email: {
      title: 'Email',
      rulesTitle: 'What is covered and the limit',
      account: 'Email goes to your account address ({email}).',
      rules:
        'While on, the owners and admins of a team (with a verified address) get the email for a confirmed breach of a vendor the team uses and for a confirmed compromised dependency (malicious). Turn it off and those two emails stop (in-app notifications still arrive). The email about a suspicious submission is sent whatever this setting says (a submission for a pull request ref is told in the app only). Compromised-dependency emails are capped at {max} per project per hour; notices beyond the cap arrive in the app only.',
    },
    slack: {
      title: 'Slack',
      url: 'Incoming Webhook URL',
      urlHint: 'A URL starting with https://hooks.slack.com/services/.',
    },
    webhook: {
      title: 'Webhook',
      url: 'Destination URL',
      urlHint:
        'Only https URLs. Internal addresses that are not reachable from outside cannot be used.',
    },
    reset: 'Reset notification settings',
    resetTitle: 'Reset notification settings?',
    resetBody:
      'This deletes every notification setting, including email, Slack and webhook. It cannot be undone.',
    resetConfirm: 'Reset',
    resetting: 'Resetting…',
    resetDone: 'Notification settings were reset.',
    resetFailed: 'Could not reset the settings.',
  },
  team: 'Team',
};

const settings = { ja, en };
export default settings;
