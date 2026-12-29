// GitHub 連携の画面（app/dashboard/settings/github/**）の文言。権限と保存するものの文言は ADR-0026 §10 の形に従う
// （「コードは読まない」「何も保存しない」とは書かない）。
const ja = {
  title: 'GitHub 連携',
  description:
    'GitHub App を入れて repo を選ぶと、Ceviora が lockfile を照合し、侵害された依存を受信箱に出します。',
  loading: 'GitHub の接続を読み込んでいます',
  noTeams:
    '所属しているチームがありません。チームに参加すると、GitHub を接続できます。',
  refresh: '更新',
  refreshing: '更新しています…',

  // 使い方
  guide: {
    title: '使い方',
    firstTitle: 'はじめて連携する',
    first: [
      'この画面で、接続先のチームを選びます。接続できるのは、チームのオーナーまたは管理者です。',
      '「GitHub を接続」を押します。GitHub の画面に移ります。',
      'GitHub の画面で、個人の account か組織を選びます。組織は、その組織の Owner でないと、承認の依頼になります。',
      'repo を選んで「Install」を押します。',
      'Ceviora に戻ると、「接続の一覧」に account の行が増えます。',
    ],
    reposTitle: '連携済みの account に repo を足す・外す',
    repos: [
      '「接続の一覧」で、その account の行にある「GitHub で repo の選び方を変える」を押します。GitHub が新しいタブで開きます。',
      'GitHub の「Repository access」で repo を足すか外して、「Save」を押します。',
      'Ceviora に戻ります。1 分ほどから数分で、行の repo の一覧に反映されます。',
    ],
    reposNote:
      '同じ account に repo を足しても、行は増えません。行は account（個人または組織）ごとに 1 つです。反映されないときは、行の「GitHub から repo の一覧を取り直す」を押します。repo の「同期の状態」が「lockfile がありません」のときは、その repo の root に、Ceviora が知っている lockfile がありません。',
    anotherTitle: '別の組織や account を足す',
    another: [
      'もう一度「GitHub を接続」を押します。',
      'GitHub の画面で、足したい組織（または個人の account）を選び、repo を選んで「Install」を押します。',
    ],
    troubleTitle: 'うまくいかないとき',
    troubleOrg:
      '組織に App を入れられるのは、その組織の Owner です。Owner でない場合は、Owner への承認の依頼になります。承認の後は、Owner がこのチームのオーナーか管理者として Ceviora に入り、「GitHub に導入済みの account を接続」から接続します。',
    troubleBack:
      'GitHub で App を入れ終えたのに Ceviora に戻れなかったときは、次の「GitHub に導入済みの account を接続」を使います。App が入った account が GitHub に複数あってこのボタンが使えないときは、GitHub でその account の App を一度外してから、「GitHub を接続」で入れ直してください。外してから 30 日以内なら、同じチームの project を引き継げます。',
    lockfileTitle: 'lockfile が無い・読めないとき',
    lockfileNone:
      '同期の状態が「lockfile がありません」の repo は、root に Ceviora が知っている lockfile が無いため、依存の照合（侵害された依存）の対象外です。workflow の点検が有効なら、点検は動きます。依存を使わない repo、lockfile を commit していない repo、lockfile が下の階層にある repo で起こります。',
    lockfileUnsupported:
      '「lockfile を読めません」は、root の lockfile が対応していない形式か、読み取りの上限を超えたときの表示です。GitHub の連携が読むのは、pnpm-lock.yaml・package-lock.json・yarn.lock（npm）、uv.lock と poetry.lock（PyPI）、Cargo.lock（crates.io）です。いくつもある repo では、この文の順（yarn.lock は最後）で最初のものを読みます。ただし、運用者がその言語のデータの同期を有効にした環境だけで、また 1 つの project は 1 つの言語の lockfile だけを照合します。bun.lock、requirements.txt、Gemfile.lock、go.sum などは、まだ照合していません。社内の index だけを使う uv.lock・poetry.lock も照合できません（CLI の --index-mirror を使います）。0 件と表示されても、依存に問題が無いという意味ではありません。',
    lockfileCli:
      'lockfile が下の階層にある repo や、CI で lockfile を作る repo は、GitHub に結び付けていない別の project を作り、CI で CLI（ceviora check）を使えば照合できます。手順は、プロジェクトの画面にあります。CLI が読むのは npm の pnpm-lock.yaml・package-lock.json・yarn.lock と、Python の uv.lock・poetry.lock、Rust の Cargo.lock です（Python と Rust の照合は、運用者がその言語のデータの同期を有効にした環境だけで動きます）。Cargo の source を置き換えている repo は、CLI が置き換えを確かめます。bun.lock は CLI でも読めません。依存を使わない repo や、Gemfile.lock・go.sum など、GitHub の連携も CLI も読まない言語の repo は、照合の対象外です。',
    lockfileCliLink: 'プロジェクトの画面を開く',
    startFailedHere:
      'GitHub を接続できませんでした。理由は上の「GitHub を接続」に表示しています。',
    notConfiguredHere: 'この環境では、GitHub 連携を使えません。',
    repoEntry: 'repo を追加・変更するには、GitHub で選び直します:',
  },

  // 開始
  connectTitle: 'GitHub を接続',
  connectTarget: '接続先のチーム: {team}',
  connectTargetHint:
    'チームを変えるには、上のチームの選択を使います。GitHub の画面で選んだ repo は、このチームの project になります。',
  connect: 'GitHub を接続',
  connecting: 'GitHub へ移動しています…',
  connectInstalled: 'GitHub に導入済みの account を接続',
  connectInstalledHint:
    'GitHub で App を入れ終えたのに、Ceviora との接続が完了しなかったときはこちらです（入れた後にログインが切れた、タイムアウトした、など）。GitHub で本人の確認だけを行い、App が入った account が 1 つのときに結び付けます。',
  connectViewer:
    'GitHub を接続できるのは、チームのオーナーまたは管理者です。接続の状態はここで確認できます。',
  notConfigured: 'この環境では GitHub の接続が設定されていません。',
  notConfiguredHint: '設定は運用者が行います。',
  startForbidden:
    'GitHub を接続できるのは、チームのオーナーまたは管理者だけです。',
  startFailed:
    '接続を始められませんでした。時間をおいてもう一度お試しください。',

  // 権限と保存するもの
  accessBrief:
    '読み取りだけです。書き込みの権限は求めず、lockfile の原文は保存しません。',
  accessTitle: 'この接続で Ceviora ができること・できないこと',
  accessReadOnly: '読み取りだけです。書き込みの権限は求めません。',
  accessContents:
    '選んだ repo のコードを読む権限（Contents: read）を持ちます。ただし、repo の中身で取得するのは、既定の branch の名前と最新の commit の sha、root の tree、lockfile 1 つ（pnpm-lock.yaml・package-lock.json・uv.lock・poetry.lock・Cargo.lock・yarn.lock のどれか。Cargo の設定ファイル .cargo/config と .cargo/config.toml、yarn の設定ファイル .yarnrc.yml は読みません）、.github の下のファイルの名前の一覧と、その下の workflow と action のファイル、root の action のファイルです。',
  accessMembers:
    '組織への導入では、member を読む権限（Members: Read-only）を持ちます。ただし、読むのは接続した本人のその組織での role と状態（active か）だけで、member の一覧は取得も保存もしません。',
  accessNoRaw:
    'lockfile の原文は保存しません。workflow と action のファイルを含め、ファイルの原文は保存しません。',
  accessStored:
    '保存するのは、repo の名前・公開か非公開か・既定の branch・最新の commit の sha・正規化した依存の一覧（それぞれが直接の依存かどうかと、どの直接の依存から来たかを含みます）です。依存の一覧には、社内の package の名前を含むことがあります。root にある既知の lockfile の名前（決まった一覧にある名前だけ）と、照合しなかった理由も保存します。Cargo の source を置き換えている repo では、社内の crate の名前が保存され、crates.io の名前として照合されることがあります（CLI は置き換えを確かめます）。workflow の点検の指摘（規則・ファイルの path・job の名前・step の番号・行）、固定されていない action の名前と参照（社内の action の名前や、GitHub のアカウント名・branch 名を含むことがあります）、使っていそうな SaaS ベンダーの候補の手がかり（依存の名前・ファイル名・action の名前）、候補を見送った記録も保存します。接続した GitHub の account の名前と id、接続を確かめた GitHub の利用者の id も保存します。',
  accessNotify:
    '通知（メール・Slack）には repo の名前が載ります。Webhook とアプリ内の通知にも載ります。',
  accessCli:
    'repo を読む権限を Ceviora に渡したくない場合は、CI から CLI で照合できます。CLI が送るのは、公開 registry の部品の名前と版の一覧だけです（それぞれが直接の依存かどうかと、一覧の中のどの直接の依存から来たかを添えます）。ほかに、branch の名前・commit・lockfile の種類・送らなかった package の数なども送ります。pnpm と yarn 3・4 の lockfile には取得元の registry が書かれていないので、CLI は動かす環境の registry の設定（.npmrc、yarn は .yarnrc.yml）で社内の package を見分けます。設定が見つからない package は、社内のものでも名前と版を送ります。pnpm-workspace.yaml の registries は読まないので、その scope は --exclude-scope で指定してください。Cargo で source を置き換えているときも、その設定が動かす環境に無いと見分けられません。送る内容は --dry-run で先に確かめられます。{link}で手順を確認できます。',
  accessCliLink: 'プロジェクトの画面',

  // 結果の表示（?github_install=）
  troubleLink: 'うまくいかないときの手順を見る',
  result: {
    connected: '{login} を接続しました。選んだ repo の一覧を取得しています。',
    connectedNoLogin:
      'GitHub を接続しました。選んだ repo の一覧を取得しています。',
    'already-connected':
      'この GitHub の導入は、すでに Ceviora のチームに接続されています（このチームとは限りません）。接続を移すことはできません。',
    'approval-requested':
      '組織の管理者への導入の依頼を送りました。依頼の承認だけでは結び付きません。承認の後、組織の owner が、このチームのオーナーか管理者として Ceviora に入り、この画面の「GitHub に導入済みの account を接続」から接続します。',
    'invalid-request':
      '接続の情報が正しくありませんでした。もう一度「GitHub を接続」から始めてください。',
    'state-invalid':
      '接続の有効期限（10 分）が切れたか、すでに使われました。GitHub で App を入れ終えている場合は「GitHub に導入済みの account を接続」を、まだなら「GitHub を接続」を押してください。',
    forbidden:
      '接続できるのは、チームのオーナーまたは管理者だけです。接続は結び付けていません。',
    'not-authorized':
      'GitHub 側で、この account を接続する権限を確認できませんでした。個人の account は本人が、組織は組織の Owner が接続します。SSO を使う組織は、SSO の認証を済ませてから接続してください。組織では、組織の Owner が App の求める権限（Members: Read-only）を承認していないと、GitHub が Owner かどうかを確かめられません。組織の Owner が GitHub の installation の設定で新しい権限を承認してから、「GitHub に導入済みの account を接続」を押してください。解決しないときは、Ceviora の管理者に連絡してください。接続は結び付けていません。',
    'installation-not-found':
      'GitHub 側で導入を確認できませんでした。接続は結び付けていません。GitHub で App を入れ終えている場合は「GitHub に導入済みの account を接続」を、まだなら「GitHub を接続」を押してください。',
    'multiple-installations':
      'App が入った account が GitHub に複数あり、どれを接続するかを決められないため、結び付けていません。「GitHub に導入済みの account を接続」は、App が入った account が 1 つのときだけ使えます。',
    cancelled:
      'GitHub の画面で接続を取りやめました。接続は結び付けていません。',
    'github-unavailable':
      'GitHub に接続できませんでした。時間をおいてもう一度お試しください。接続は結び付けていません。',
    'session-expired':
      'ログインの有効期限が切れたため結び付けていません。GitHub 側の導入は済んでいます。「GitHub に導入済みの account を接続」を押してください。',
  },
  resultKind: {
    success: '成功',
    info: 'お知らせ',
    failure: '失敗',
  },
  dismiss: 'メッセージを閉じる',

  // 一覧
  listTitle: '接続の一覧',
  listEmpty: 'まだ GitHub に接続していません。',
  listEmptyManager: '「GitHub を接続」から、account と repo を選んでください。',
  listEmptyViewer: '接続できるのは、チームのオーナーまたは管理者です。',
  account: {
    User: '個人',
    Organization: '組織',
  },
  accountUnknown: 'account の種別を確認できません',
  selection: {
    all: '全部の repo',
    selected: '選んだ repo だけ',
  },
  selectionUnknown: 'repo の選び方を確認できません',
  installationState: {
    active: '有効',
    suspended: '停止中',
    removed: '削除済み',
  },
  suspendedHint:
    'GitHub 側で停止されています。再開されるまで、同期は止まっています。',
  removedHint:
    'GitHub 側で削除されました。同期は止まっています。uninstall や GitHub で repo を外した 30 日後に、Ceviora のデータベースから project と依存の一覧を消します（すでに送った通知は取り戻せません）。30 日以内に再導入すると、同じチームの project を引き継げます。',
  syncingList: 'repo の一覧を取得しています。数分かかることがあります。',
  syncingListSlow: '時間がかかっています。運用者に連絡してください。',
  manageOnGithub: 'GitHub で repo の選び方を変える',
  requestList: 'GitHub から repo の一覧を取り直す',
  requestingList: '依頼しています…',
  requestListHint:
    'GitHub で repo を足したのに表示されないときに押します。1 分ほどで反映されます。',
  requestListFailed: '取り直しを依頼できませんでした。もう一度お試しください。',
  requestListForbidden:
    '取り直しを依頼できるのは、チームのオーナーまたは管理者です。',
  requestListRemoved: 'この接続は解除されています。',
  requestListStopped:
    'この環境では repo の一覧の取り直しが止まっています。運用者に連絡してください。',
  requestListAlready:
    '取り直しは依頼済みです（取得中か、直前に依頼されています）。反映まで数分お待ちください。',
  newTab: '（新しいタブで開きます）',
  noRepos: 'repo はまだありません。',
  repoCount: '{count} 件の repo',
  repoCountMax: '{count} 件以上の repo（先頭の {count} 件を表示しています）',
  tooManyRepos:
    '上限の {limit} 件に達しています。これより多く選んでいる場合、残りは project にならず照合していません。GitHub の画面で、選ぶ repo を絞ってください。',
  showMore: 'さらに表示（残り {count} 件）',
  repoListLabel: '{account} の repo',

  // repo
  private: '非公開',
  public: '公開',
  defaultBranch: '既定の branch: {branch}',
  lastAttempt: '最後の試行',
  lastAttemptNone: 'まだありません',
  utc: ' UTC',
  syncLabel: '同期',
  projectDeleted:
    'project が削除されたため、有効にできません。もう一度使うには、GitHub で再導入します。',
  toggleFailed: '切り替えられませんでした。もう一度お試しください。',
  toggleProjectDeleted:
    'この repo の project は削除されているため、有効にできません。',
  toggleRemoved: 'この接続は削除されているため、有効にできません。',
  openProject: 'project を開く',
  openProjectSr: ': {name}',

  // 同期の状態（ADR-0026 §7: 未検査・同期中・失敗を「問題なし」と表示しない）
  status: {
    pending: '未検査',
    ok: '照合済み',
    'no-lockfile': 'lockfile がありません',
    'unsupported-lockfile': 'lockfile を読めません',
    'too-large': 'lockfile が大きすぎます',
    'not-found': '見つかりません',
    forbidden: '権限がありません',
    error: '取得に失敗',
    unknown: '状態を確認できません',
  },
  statusHint: {
    pending: 'まだ lockfile を取得していません。照合はしていません。',
    ok: '最後の取得で lockfile を照合できました。見つかった事案は受信箱に出ます。この表示は、事案が無いことを示すものではありません。',
    'no-lockfile':
      '既定の branch の root に、Ceviora が知っている lockfile がありません。照合していません。',
    'unsupported-lockfile':
      'root の lockfile を照合していません。対応していない形式（Gemfile.lock・go.sum・bun.lock など）、運用者が同期を有効にしていない言語の lockfile（Cargo.lock・uv.lock・poetry.lock）、この project の言語と違う lockfile、または読み取りの上限（1 行の長さ・メモリ）を超えたときの表示です。依存に問題が無いという意味ではありません。次の push か 1 日 1 回の確認で読み直します。',
    'too-large': 'lockfile が取得の上限を超えています。照合していません。',
    'not-found':
      'GitHub 側でこの repo を見つけられませんでした（削除・改名・移管・アクセスの変更）。照合していません。GitHub で repo を外した場合は、30 日後に project と依存の一覧を消します。',
    forbidden:
      'GitHub 側で、この repo を読む権限がありません。照合していません。GitHub で選ぶ repo と権限を確認してください。',
    error:
      '取得に失敗しました。照合できていません。時間をおくと自動でやり直します。続くときは、運用者に連絡してください。',
    unknown:
      '不明な状態です。照合できているかを確認できないため、問題なしとは扱いません。',
  },
  statusLabel: '同期の状態',
  statusSyncing: '同期中',
  statusSyncingHint:
    '同期を依頼しました。結果が出るまで、前回の状態を表示しています。',
  statusDisabled: '無効',
  statusDisabledHint: '同期を止めています。以下は最後の状態です。',

  // 同期が照合した・しなかった lockfile（ADR-0026 §11）。行が知っていること以上は言わない
  lockfile: {
    checkedLabel: '照合した lockfile',
    checkedUnknown: '照合した lockfile の名前を表示できません。',
    matchLimitedWord: '一部のみ',
    matchLimited:
      '照合が上限に達し、一部の依存は判定していません。問題が無いという意味ではありません。',
    uncheckedLabel: '照合していない lockfile',
    baseOk:
      'Ceviora が照合するのは、repo ごとに root の lockfile 1 つです。上の lockfile の依存は照合していません。',
    baseUnsupported:
      '対応していない形式か、内容を読み取れなかった lockfile などです。どの lockfile も照合していません。',
    baseUnsupportedWithReason: 'どの lockfile も照合していません。',
    reasonOff: '運用者が同期を有効にしていない言語の lockfile があります。',
    reasonMismatch: 'この project の言語と違う lockfile があります。',
    reasonUnknown:
      '不明な理由が記録されています。照合が完全かどうかを確認できません。',
    unnamed: 'ほかに、名前を表示できないものが {count} 件あります。',
  },

  // workflow の点検（ADR-0028）。取得と保存の範囲は ADR-0028 §7 の文言のまま
  workflow: {
    title: 'workflow の点検',
    stopped: '点検を停止中',
    stoppedHint:
      'この環境では workflow の点検を止めています。指摘とベンダーの候補は出ません。',
    off: '無効',
    offHint:
      'この接続では workflow を点検していません。有効にすると、下の範囲でファイルを取得して点検します。',
    on: '{date} から有効',
    onHint:
      '有効です。結果は repo ごとの project の画面と、受信箱（高と重大の、最初の点検の後に増えた指摘）に出ます。',
    enable: 'workflow の点検を有効にする',
    enableTitle: '有効にする前に、取得と保存の範囲を確認してください',
    disclosure:
      '読み取りだけ（書き込みの権限なし）。取得するのは、既定の branch の名前と最新の commit の sha、root の tree、lockfile 1 つ、.github の下のファイルの名前の一覧と、その下の workflow と action のファイル、root の action のファイルです。ファイルの原文は保存しません。保存するのは、workflow の点検の指摘（規則・ファイルの path・job の名前・step の番号・行）、固定されていない action の名前と参照（社内の action の名前や、GitHub のアカウント名・branch 名を含むことがあります）、使っていそうな SaaS ベンダーの候補の手がかり（依存の名前・ファイル名・action の名前）、候補を見送った記録です。',
    cliOnly:
      'secrets-exposure と npmrc-token の 2 つの規則は、サーバーでは検査しません（シークレットの名前を保存せず、.npmrc を読まないため）。CLI の ceviora-workflows でだけ検査します。',
    enableConfirm: '範囲を確認して有効にする',
    cancel: 'やめる',
    disable: 'workflow の点検を無効にする',
    disableHint:
      '無効にすると、この接続の repo の workflow の指摘とベンダーの候補の手がかりを削除し、状態を「未点検」に戻します。元に戻せません。',
    disableConfirm: '削除して無効にする',
    stoppedStoredHint:
      'この接続には、点検で保存した指摘とベンダーの候補の手がかりが残っています。無効にすると削除します。',
    enableFailed: '有効にできませんでした。もう一度お試しください。',
    disableFailed: '無効にできませんでした。もう一度お試しください。',
    refusedStopped: 'この環境では点検を止めているため、有効にできません。',
    refusedRemoved: 'この接続は削除されているため、有効にできません。',
    viewerHint: '有効にできるのは、チームのオーナーまたは管理者です。',
    repoLabel: 'workflow の点検',
    status: {
      pending: '未点検',
      ok: '点検済み',
      'no-workflows': 'workflow なし',
      partial: '一部だけ点検',
      unsupported: '点検できません',
      error: '取得に失敗',
    },
    statusHint: {
      pending:
        'まだ workflow を点検していません。指摘が無いという意味ではありません。',
      ok: 'すべての workflow と action のファイルを読んで点検しました。この表示は、問題が無いことを保証するものではありません。',
      'no-workflows': '.github に workflow も action もありません。',
      partial:
        '一部のファイルを読めなかったため、読めた分だけ点検しました。指摘が無くても、問題なしとは言えません。',
      unsupported: '.github の一覧を読めませんでした。点検していません。',
      error:
        '取得に失敗しました。点検できていません。時間をおくと自動でやり直します。',
    },
  },

  // 受信箱
  findingsTitle: '見つかった事案を見る',
  findingsText:
    '接続した repo の事案は、これまでと同じ受信箱に出ます。repo ごとの project からも見られます。',
  openInbox: '受信箱を開く',
  openProjects: 'プロジェクトの一覧を開く',
};

const en: typeof ja = {
  title: 'GitHub integration',
  description:
    'Install the GitHub App and pick repositories. Ceviora then matches your lockfiles and puts compromised dependencies in the inbox.',
  loading: 'Loading GitHub connections',
  noTeams: 'You are not in any team. Join a team to connect GitHub.',
  refresh: 'Refresh',
  refreshing: 'Refreshing…',

  guide: {
    title: 'How to use this page',
    firstTitle: 'Connect for the first time',
    first: [
      'Pick the team to connect to on this page. Only a team owner or admin can connect.',
      'Press "Connect GitHub". You go to GitHub.',
      'On GitHub, pick your personal account or an organization. For an organization, you send an approval request unless you are an Owner of it.',
      'Pick the repositories and press "Install".',
      'Back in Ceviora, a row for the account appears in "Connections".',
    ],
    reposTitle: 'Add or remove repositories of a connected account',
    repos: [
      'In "Connections", press "Change the repository selection on GitHub" in the account\'s row. GitHub opens in a new tab.',
      'On GitHub, add or remove repositories under "Repository access" and press "Save".',
      'Go back to Ceviora. The repository list of the row updates in about a minute to a few minutes.',
    ],
    reposNote:
      'Adding repositories to the same account does not add a row. There is one row per account (personal or organization). If nothing changes, press "Fetch the repository list from GitHub again" in the row. When the "Sync state" of a repository says "No lockfile", the root of that repository has no lockfile that Ceviora knows.',
    anotherTitle: 'Add another organization or account',
    another: [
      'Press "Connect GitHub" again.',
      'On GitHub, pick the organization (or personal account) to add, pick the repositories and press "Install".',
    ],
    troubleTitle: 'If it does not work',
    troubleOrg:
      'Only an Owner of an organization can install the App on it. Otherwise it becomes an approval request to an Owner. After approval, the Owner signs in to Ceviora as an owner or admin of this team and connects with "Connect an account that already has the App".',
    troubleBack:
      'If you finished installing the App on GitHub but did not get back to Ceviora, use "Connect an account that already has the App" below. It does not work when more than one account on GitHub has the App. In that case, remove the App from that account on GitHub once, then install it again with "Connect GitHub". If you do it within 30 days of removing it, the same team’s projects are brought back.',
    lockfileTitle: 'When there is no lockfile, or it cannot be read',
    lockfileNone:
      'A repository whose sync state is "No lockfile" has no lockfile that Ceviora knows in its root, so it is out of scope for dependency matching (compromised dependencies). If the workflow check is on, it still runs. This happens with repositories that use no dependencies, repositories that do not commit a lockfile, and repositories whose lockfile is in a subdirectory.',
    lockfileUnsupported:
      '"Lockfile could not be read" is shown when the lockfile in the root is in a format that is not supported, or when a read limit was exceeded. The GitHub connection reads pnpm-lock.yaml, package-lock.json and yarn.lock (npm), uv.lock and poetry.lock (PyPI), and Cargo.lock (crates.io); of several in one repository it reads the first in this order, with yarn.lock last. It reads them only where the operator has turned on the data sync of that ecosystem, and one project is matched against the lockfiles of one ecosystem only. bun.lock, requirements.txt, Gemfile.lock, go.sum and others are not matched yet. A uv.lock or poetry.lock that uses only an internal index cannot be matched either (use the CLI with --index-mirror). Zero findings there does not mean the dependencies are safe.',
    lockfileCli:
      "For a repository whose lockfile is in a subdirectory, or that builds its lockfile in CI, create a separate project that is not tied to GitHub and use the CLI (ceviora check) in CI. The steps are on the projects screen. The CLI reads npm's pnpm-lock.yaml, package-lock.json and yarn.lock, Python's uv.lock and poetry.lock, and Rust's Cargo.lock (Python and Rust matching work only where the operator has turned on the data sync of that ecosystem). For a repository whose Cargo source is replaced, the CLI checks for the replacement. bun.lock cannot be read by the CLI either. A repository that uses no dependencies, or one in a language neither reads (Gemfile.lock, go.sum and others), is out of scope.",
    lockfileCliLink: 'Open the projects screen',
    startFailedHere:
      'Connecting to GitHub failed. The reason is shown in the "Connect GitHub" section above.',
    notConfiguredHere: 'GitHub integration cannot be used in this environment.',
    repoEntry: 'To add or change repositories, choose them again on GitHub:',
  },

  connectTitle: 'Connect GitHub',
  connectTarget: 'Team to connect to: {team}',
  connectTargetHint:
    'Use the team picker above to change it. The repositories you pick on GitHub become projects of this team.',
  connect: 'Connect GitHub',
  connecting: 'Going to GitHub…',
  connectInstalled: 'Connect an account that already has the App',
  connectInstalledHint:
    'Use this when you finished installing the App on GitHub but the connection to Ceviora did not complete (your sign-in expired afterwards, it timed out, and so on). GitHub only confirms who you are, and Ceviora connects when exactly one account has the App.',
  connectViewer:
    'Only a team owner or admin can connect GitHub. You can see the state of the connection here.',
  notConfigured: 'GitHub connections are not set up in this environment.',
  notConfiguredHint: 'Whoever runs this environment sets it up.',
  startForbidden: 'Only a team owner or admin can connect GitHub.',
  startFailed: 'Could not start the connection. Please try again in a moment.',

  accessBrief:
    'Read-only. Ceviora asks for no write permission and does not store the raw lockfile.',
  accessTitle: 'What Ceviora can and cannot do with this connection',
  accessReadOnly: 'Read-only. Ceviora does not ask for any write permission.',
  accessContents:
    'It holds permission to read the code of the repositories you pick (Contents: read). Of a repository’s contents it fetches only the name of the default branch, the sha of its latest commit, the root tree, one lockfile (one of pnpm-lock.yaml, package-lock.json, uv.lock, poetry.lock, Cargo.lock and yarn.lock; Cargo’s configuration files .cargo/config and .cargo/config.toml and yarn’s .yarnrc.yml are not read), the list of file names under .github, the workflow and action files under it, and the root action file.',
  accessMembers:
    'On an organization it holds permission to read members (Members: Read-only). It reads only the role and state (active or not) of the person who connects, in that organization; the list of members is neither fetched nor stored.',
  accessNoRaw:
    'The raw lockfile is not stored. No file is stored as it is, including workflow and action files.',
  accessStored:
    'What is stored: the repository name, whether it is public or private, the default branch, the sha of its latest commit, and the normalized list of dependencies, with whether each is a direct one and which direct ones it comes from. The list can include the names of your internal packages. We also store the names of the known lockfiles at the repository root (only names from a fixed list) and why they were not checked. In a repository whose Cargo source is replaced, internal crate names can be stored and matched as crates.io names (the CLI checks for the replacement). Also stored are the findings of the workflow check (rule, file path, job name, step number, line), the names and refs of actions that are not pinned (which can include the names of your internal actions, and GitHub account names and branch names), the clues about which SaaS vendors you probably use (dependency names, file names, action names), and a record of the candidates you dismissed. The name and id of the connected GitHub account, and the id of the GitHub user who confirmed the connection, are stored too.',
  accessNotify:
    'Notifications (email, Slack) carry the names of repositories, and so do webhooks and the notifications in the app.',
  accessCli:
    'If you would rather not give Ceviora permission to read your repositories, you can match from CI with the CLI. The CLI sends only the names and versions of public-registry packages, marked with whether each is a direct dependency and which direct ones of the list it comes from, together with the branch name, the commit, the kind of the lockfile, the number of packages left out and the like. The lockfiles of pnpm and of yarn 3 and 4 do not record the registry, so the CLI recognizes your internal packages by the registry settings where it runs (.npmrc; .yarnrc.yml for yarn). A package it finds no setting for is sent by name and version, an internal one too. Registries set in pnpm-workspace.yaml are not looked at: name those scopes with --exclude-scope. If Cargo replaces a source, internal crates are not recognized either unless that configuration is present where the CLI runs. --dry-run shows what would be sent, and sends nothing. See the steps on {link}.',
  accessCliLink: 'the Projects page',

  troubleLink: 'See what to do when it does not work',
  result: {
    connected:
      'Connected {login}. Ceviora is fetching the list of the repositories you picked.',
    connectedNoLogin:
      'Connected GitHub. Ceviora is fetching the list of the repositories you picked.',
    'already-connected':
      'This GitHub installation is already connected to a Ceviora team (not necessarily this one). A connection cannot be moved.',
    'approval-requested':
      'The request to install was sent to your organization’s admins. Approving the request alone does not connect anything. After approval, an organization owner signs in to Ceviora as an owner or admin of this team and connects with “Connect an account that already has the App” on this screen.',
    'invalid-request':
      'The connection details were not valid. Please start again from “Connect GitHub”.',
    'state-invalid':
      'The connection expired (10 minutes) or was already used. If you finished installing the App on GitHub, press “Connect an account that already has the App”; otherwise press “Connect GitHub”.',
    forbidden: 'Only a team owner or admin can connect. Nothing was connected.',
    'not-authorized':
      'GitHub did not confirm that you may connect this account. A personal account is connected by its owner, an organization by an organization owner. If the organization uses SSO, complete the SSO authorization first. For an organization, unless an organization owner has approved the permission the App asks for (Members: Read-only), GitHub cannot confirm that you are an owner. After an organization owner approves the new permission in the installation settings on GitHub, press “Connect an account that already has the App”. If it still does not work, contact your Ceviora administrator. Nothing was connected.',
    'installation-not-found':
      'GitHub could not confirm the installation. Nothing was connected. If you finished installing the App on GitHub, press “Connect an account that already has the App”; otherwise press “Connect GitHub”.',
    'multiple-installations':
      'More than one GitHub account has the App, so Ceviora could not tell which one to connect, and none was connected. “Connect an account that already has the App” works only when exactly one account has the App.',
    cancelled: 'You cancelled on GitHub’s page. Nothing was connected.',
    'github-unavailable':
      'Could not reach GitHub. Please try again in a moment. Nothing was connected.',
    'session-expired':
      'Your sign-in expired, so nothing was connected. The installation on the GitHub side is done. Press “Connect an account that already has the App”.',
  },
  resultKind: {
    success: 'Success',
    info: 'Notice',
    failure: 'Failed',
  },
  dismiss: 'Dismiss the message',

  listTitle: 'Connections',
  listEmpty: 'GitHub is not connected yet.',
  listEmptyManager: 'Use “Connect GitHub” to pick an account and repositories.',
  listEmptyViewer: 'Only a team owner or admin can connect.',
  account: {
    User: 'Personal',
    Organization: 'Organization',
  },
  accountUnknown: 'Unknown account type',
  selection: {
    all: 'All repositories',
    selected: 'Selected repositories',
  },
  selectionUnknown: 'Unknown repository selection',
  installationState: {
    active: 'Active',
    suspended: 'Suspended',
    removed: 'Removed',
  },
  suspendedHint: 'Suspended on GitHub. Syncing is stopped until it is resumed.',
  removedHint:
    'Removed on GitHub. Syncing is stopped. 30 days after an uninstall, or after a repository is removed on GitHub, Ceviora deletes the project and its dependency list from its database (notifications already sent cannot be taken back). Installing again within 30 days brings back the same team’s projects.',
  syncingList:
    'Fetching the list of repositories. This can take a few minutes.',
  syncingListSlow:
    'This is taking long. Please contact whoever runs this environment.',
  manageOnGithub: 'Change the repository selection on GitHub',
  requestList: 'Fetch the repository list from GitHub again',
  requestingList: 'Requesting…',
  requestListHint:
    'Use this when a repository you added on GitHub does not show up. It takes about a minute.',
  requestListFailed: 'Could not request it. Please try again.',
  requestListForbidden: 'Only an owner or admin of the team can request it.',
  requestListRemoved: 'This connection was removed.',
  requestListStopped:
    'Fetching the repository list again is stopped in this environment. Contact the operator.',
  requestListAlready:
    'A new list is already requested (being fetched, or asked for a moment ago). Please wait a few minutes.',
  newTab: '(opens in a new tab)',
  noRepos: 'No repositories yet.',
  repoCount: '{count} repositories',
  repoCountMax: '{count} or more repositories (the first {count} are shown)',
  tooManyRepos:
    'The limit of {limit} is reached. If you selected more than that, the rest do not become projects and are not matched. Narrow the selection on GitHub.',
  showMore: 'Show more ({count} left)',
  repoListLabel: 'Repositories of {account}',

  private: 'Private',
  public: 'Public',
  defaultBranch: 'Default branch: {branch}',
  lastAttempt: 'Last attempt',
  lastAttemptNone: 'None yet',
  utc: ' UTC',
  syncLabel: 'Sync',
  projectDeleted:
    'Its project was deleted, so it cannot be switched on. To use it again, install it again on GitHub.',
  toggleFailed: 'Could not switch. Please try again.',
  toggleProjectDeleted:
    'The project of this repository was deleted, so it cannot be switched on.',
  toggleRemoved: 'This connection was removed, so it cannot be switched on.',
  openProject: 'Open the project',
  openProjectSr: ': {name}',

  status: {
    pending: 'Not checked',
    ok: 'Matched',
    'no-lockfile': 'No lockfile',
    'unsupported-lockfile': 'Lockfile could not be read',
    'too-large': 'Lockfile too large',
    'not-found': 'Not found',
    forbidden: 'No permission',
    error: 'Fetch failed',
    unknown: 'State unknown',
  },
  statusHint: {
    pending: 'The lockfile has not been fetched yet. Nothing has been matched.',
    ok: 'The lockfile was matched at the last fetch. Incidents found appear in the inbox. This does not mean there are no incidents.',
    'no-lockfile':
      'The root of the default branch has no lockfile that Ceviora knows. Nothing is matched.',
    'unsupported-lockfile':
      'The lockfile in the root was not matched: it is in a format that is not supported (Gemfile.lock, go.sum, bun.lock and others), it is a lockfile of an ecosystem whose data sync the operator has not turned on (Cargo.lock, uv.lock, poetry.lock), it is of another ecosystem than the project’s, or it is over a read limit (line length or memory). Nothing is matched. This does not mean the dependencies are safe. It is read again at the next push or the daily check.',
    'too-large': 'The lockfile is over the fetch limit. Nothing is matched.',
    'not-found':
      'GitHub could not find this repository (deleted, renamed, transferred or access changed). Nothing is matched. If you removed it on GitHub, the project and its dependency list are deleted after 30 days.',
    forbidden:
      'GitHub does not let Ceviora read this repository. Nothing is matched. Check the repositories and permissions on GitHub.',
    error:
      'The fetch failed, so nothing was matched. It retries by itself. If it keeps failing, contact whoever runs this environment.',
    unknown:
      'An unknown state. Since it cannot be confirmed that matching works, it is not treated as fine.',
  },
  statusLabel: 'Sync state',
  statusSyncing: 'Syncing',
  statusSyncingHint:
    'A sync was requested. The previous state is shown until the result arrives.',
  statusDisabled: 'Off',
  statusDisabledHint: 'Syncing is off. The state below is the last one.',

  // The lockfiles the sync matched and did not match (ADR-0026 section 11). Never says more than the row knows
  lockfile: {
    checkedLabel: 'Matched lockfile',
    checkedUnknown: 'The name of the matched lockfile cannot be shown.',
    matchLimitedWord: 'Partly',
    matchLimited:
      'The match reached its limit, so some dependencies were not judged. This does not mean there is no problem.',
    uncheckedLabel: 'Lockfiles not matched',
    baseOk:
      'Ceviora matches one lockfile in the root of each repository. The dependencies of the lockfiles above are not matched.',
    baseUnsupported:
      'These include lockfiles in a format that is not supported, or that could not be read. No lockfile is matched.',
    baseUnsupportedWithReason: 'No lockfile is matched.',
    reasonOff:
      'There is a lockfile of a language whose sync the operator has not turned on.',
    reasonMismatch:
      'There is a lockfile of another language than the project’s.',
    reasonUnknown:
      'A reason this screen does not know is recorded. Whether the match is complete cannot be confirmed.',
    unnamed: 'There are {count} more whose names cannot be shown.',
  },

  // The workflow check (ADR-0028). The range of what is fetched and kept is the wording of ADR-0028 section 7
  workflow: {
    title: 'Workflow check',
    stopped: 'Check stopped',
    stoppedHint:
      'The workflow check is stopped in this environment. No findings or vendor candidates are shown.',
    off: 'Off',
    offHint:
      'The workflow check is not running for this connection. If you turn it on, Ceviora fetches the files described below and checks them.',
    on: 'On since {date}',
    onHint:
      'On. Results appear on the project screen of each repository and in the inbox (high and critical findings that appeared after the first check).',
    enable: 'Turn on the workflow check',
    enableTitle: 'Check what is fetched and kept before you turn it on',
    disclosure:
      'Read-only (no write permission). What it fetches: the name of the default branch, the sha of its latest commit, the root tree, one lockfile, the list of file names under .github, the workflow and action files under it, and the root action file. Files are not stored as they are. What it stores: the findings of the workflow check (rule, file path, job name, step number, line), the names and refs of actions that are not pinned (which can include the names of your internal actions, and GitHub account names and branch names), the clues about which SaaS vendors you probably use (dependency names, file names, action names), and a record of the candidates you dismissed.',
    cliOnly:
      'The rules secrets-exposure and npmrc-token are not checked on the server (it keeps no secret names and does not read .npmrc). Only the CLI, ceviora-workflows, checks them.',
    enableConfirm: 'I checked the range, turn it on',
    cancel: 'Cancel',
    disable: 'Turn off the workflow check',
    disableHint:
      'Turning it off deletes the workflow findings and the vendor clues of this connection’s repositories, and sets their state back to “Not checked”. This cannot be undone.',
    disableConfirm: 'Delete and turn off',
    stoppedStoredHint:
      'This connection still holds the findings and vendor clues the check kept. Turning it off deletes them.',
    enableFailed: 'Could not turn it on. Please try again.',
    disableFailed: 'Could not turn it off. Please try again.',
    refusedStopped:
      'The check is stopped in this environment, so it cannot be turned on.',
    refusedRemoved: 'This connection was removed, so it cannot be turned on.',
    viewerHint: 'Only a team owner or admin can turn it on.',
    repoLabel: 'Workflow check',
    status: {
      pending: 'Not checked',
      ok: 'Checked',
      'no-workflows': 'No workflows',
      partial: 'Partly checked',
      unsupported: 'Cannot be checked',
      error: 'Fetch failed',
    },
    statusHint: {
      pending:
        'The workflows have not been checked yet. This does not mean there are no findings.',
      ok: 'Every workflow and action file was read and checked. This does not guarantee that nothing is wrong.',
      'no-workflows': 'There is no workflow or action under .github.',
      partial:
        'Some files could not be read, so only the files that were read are checked. Even with no findings, this is not “no problem”.',
      unsupported:
        'The list under .github could not be read. Nothing was checked.',
      error:
        'The fetch failed, so the check could not be done. Ceviora retries by itself after a while.',
    },
  },

  findingsTitle: 'See what was found',
  findingsText:
    'Incidents of the repositories you connect appear in the same inbox as before. Each repository’s project shows them too.',
  openInbox: 'Open the inbox',
  openProjects: 'Open the projects',
};

const github = { ja, en };
export default github;
