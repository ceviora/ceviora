// ベンダーの画面（app/dashboard/vendors/**）の文言。読み込みの失敗の表示は projects の部品を共用する。
const ja = {
  title: 'ベンダー',
  fieldTeam: 'チーム',
  loading: 'ベンダーを読み込んでいます',
  noTeams:
    '所属しているチームがありません。チームに参加すると、使っているベンダーを登録できます。',
  inventoryTitle: '利用中のベンダー',
  addLabel: 'ベンダーを追加',
  nothingToAdd: '追加できるベンダーはありません',
  selectPlaceholder: '選択してください',
  add: '追加',
  addFailed: '追加できませんでした。もう一度お試しください。',
  inventoryEmpty: 'まだベンダーがありません。',
  inventoryEmptyManager:
    '使っている SaaS を追加すると、Ceviora が読み取る情報源にそのベンダーの侵害の情報が出たときに通知します。',
  inventoryEmptyManagerOff:
    '使っている SaaS を追加できます。ただし、この環境では侵害の確認が動いていないため、通知されません。',
  inventoryEmptyViewer:
    'ベンダーを追加できるのは、チームのオーナーまたは管理者です。',
  findLabel: '名前で探す',
  findPlaceholder: '例: AWS、Jira',
  findCount: '{n} 件が見つかりました',
  catalogGuidance: {
    emptySuperAdmin:
      'ベンダーカタログがまだ空です。カタログの画面で、標準のカタログ（GitHub・AWS・Stripe など）を一度に追加できます。',
    empty:
      'ベンダーカタログがまだ空です。カタログに登録されたベンダーだけを追加できます。',
    superAdmin:
      'カタログに無いベンダーは、「管理」の「ベンダーカタログ」で登録します。',
    superAdminLink: 'ベンダーカタログを開く',
    operator: 'ベンダーカタログは、運用者（スーパー管理者）が管理しています。',
  },
  picker: {
    open: '一覧からまとめて選ぶ',
    legend: '使っているベンダーを選ぶ',
    hint: '使っているものに印を付けて、最後にまとめて追加します。',
    recentHint: '直近 14 日間の侵害の情報があれば、追加後に通知します。',
    findLabel: '一覧を絞り込む',
    inUse: '利用中: {names}',
    separator: '、',
    noMatch: '当てはまるベンダーはありません。',
    submit: '選んだ {n} 件を追加',
    selected: '{n} 件を選択中',
    tooMany: '一度に追加できるのは {max} 件までです。',
    clear: '選択を解除',
    close: '閉じる',
    added: '{n} 件を追加しました。',
  },
  remove: '外す',
  removeSr: ': {name}',
  removeFailed: '外せませんでした。もう一度お試しください。',
  incidentsTitle: '事案',
  dateUnknown: '日付不明',
  incidentsEmpty: '利用中のベンダーの事案はありません。',
  incidentsNotChecked:
    '一部または全部のベンダーの侵害は確認していません。ここが空でも、侵害が無いという意味ではありません。',
  incidentsTruncated:
    '事案が多いため、新しい {count} 件を表示しています。未確認の事案は受信箱で、新しいものから 200 件まで表示します。それより古いものは、受信箱で確認済みにすると表示されます。',
  confidence: {
    confirmed: '確認済みの侵害',
    suspected: '疑い（ニュース記事などによる推定）',
  },
  confidenceShort: {
    confirmed: '確認済み',
    suspected: '疑い',
  },
  suspectedNote:
    '{vendor} 自身ではなく、{vendor} の顧客の事案のこともあります。出典で確かめてください。',
  openSource: '出典を開く',
  newTab: '（新しいタブ）',
  playbookLabel: '{vendor} の無効化の手順',
  playbookTitle: '認証情報の無効化の手順',
  playbookNote:
    'ベンダーが出した手順ではなく、古くなっていることがあります。実行の前にベンダーの公式文書で確かめてください。',
  details: '詳細',
  acknowledged: '対応を確認済み',
  acknowledge: '確認済みにする',
  acknowledgeSr: ': {title}',
  acknowledgeFailed: '更新できませんでした。もう一度お試しください。',
  actionErrors: {
    unauthorized:
      'ログインの状態を確かめられませんでした。もう一度お試しください。続くときはログインし直してください。',
    forbidden:
      'この操作はできません。対象が見つからないか、チームでの権限が変わった可能性があります。画面を読み込み直して確かめてください。',
    rateLimited:
      '操作が多すぎます。しばらく時間を置いてからもう一度お試しください。',
  },
  candidates: {
    title: 'repo から見つかった候補',
    description:
      '接続した GitHub の repo の依存・設定ファイル・workflow の action から、使っていそうな SaaS を推測しました。チームのオーナーか管理者が「追加」を押したときだけ、使っているベンダーとして登録します。自動では登録しません。',
    loading: '候補を読み込んでいます',
    failed: '候補を読み込めませんでした。もう一度お試しください。',
    stopped: '点検を停止中',
    stoppedHint:
      'この環境では workflow の点検を止めているため、候補は出ません。',
    empty: '見つかった候補はありません。',
    weak: '弱い手がかり',
    weakHint:
      '手がかりがディレクトリや設定ファイルの名前だけです。使っていない場合があります。',
    evidenceTitle: '手がかり',
    inRepo: 'repo {repo}',
    moreRepositories: 'ほかに {count} 件の repo にも手がかりがあります。',
    kind: {
      dependency: '依存',
      file: 'ファイル',
      action: 'action',
    },
    evidenceWeak: '（弱い手がかり）',
    addAll: '{n} 件をすべて追加',
    /** 一度に追加できる上限を超えるとき */
    addFirst: '先に {n} 件を追加',
    addAllWeak: '弱い手がかりの {n} 件は含みません。',
    add: '追加',
    addSr: ': {name} を使っているベンダーに追加する',
    dismiss: '見送る',
    dismissSr: ': {name} を候補から外す',
    dismissHint: '見送ると、新しい手がかりが見つかるまで候補に出ません。',
    addFailed: '追加できませんでした。もう一度お試しください。',
    dismissFailed: '見送れませんでした。もう一度お試しください。',
    viewerHint: '追加と見送りができるのは、チームのオーナーまたは管理者です。',
  },
};

const en: typeof ja = {
  title: 'Vendors',
  fieldTeam: 'Team',
  loading: 'Loading vendors',
  noTeams:
    'You do not belong to any team. Join a team to register the vendors it uses.',
  inventoryTitle: 'Vendors in use',
  addLabel: 'Add a vendor',
  nothingToAdd: 'There are no vendors to add',
  selectPlaceholder: 'Select',
  add: 'Add',
  addFailed: 'Could not add the vendor. Please try again.',
  inventoryEmpty: 'No vendors yet.',
  inventoryEmptyManager:
    'Add the SaaS you use, and you will be notified when a source that Ceviora reads reports a breach at one of them.',
  inventoryEmptyManagerOff:
    'You can add the SaaS you use, but nothing looks for breaches in this environment, so no notice comes.',
  inventoryEmptyViewer: 'Only a team Owner or Admin can add vendors.',
  findLabel: 'Find by name',
  findPlaceholder: 'For example AWS or Jira',
  findCount: '{n} found',
  catalogGuidance: {
    emptySuperAdmin:
      'The vendor catalog is empty. On the catalog screen you can add the built-in vendors (GitHub, AWS, Stripe and more) in one step.',
    empty:
      'The vendor catalog is empty. Only vendors registered in the catalog can be added.',
    superAdmin:
      'A vendor that is not in the catalog is registered under Admin > Vendor catalog.',
    superAdminLink: 'Open the vendor catalog',
    operator:
      'The vendor catalog is managed by the operations staff (super admins).',
  },
  picker: {
    open: 'Choose several from the list',
    legend: 'Choose the vendors you use',
    hint: 'Check the ones you use, then add them in one step.',
    recentHint:
      'If there is news of a breach from the last 14 days, you are notified after adding.',
    findLabel: 'Narrow the list',
    inUse: 'In use: {names}',
    separator: ', ',
    noMatch: 'No vendor matches.',
    submit: 'Add the {n} chosen',
    selected: '{n} chosen',
    tooMany: 'Up to {max} can be added at a time.',
    clear: 'Clear the choice',
    close: 'Close',
    added: 'Added: {n}.',
  },
  remove: 'Remove',
  removeSr: ': {name}',
  removeFailed: 'Could not remove the vendor. Please try again.',
  incidentsTitle: 'Incidents',
  dateUnknown: 'Date unknown',
  incidentsEmpty: 'There are no incidents for the vendors in use.',
  incidentsNotChecked:
    'Breaches at some or all of the vendors are not being checked. An empty list does not mean that there was none.',
  incidentsTruncated:
    'There are many incidents, so the newest {count} are shown. The inbox shows the newest 200 unacknowledged incidents. Older ones appear as you acknowledge the ones shown there.',
  confidence: {
    confirmed: 'Confirmed breach',
    suspected: 'Suspected (inferred from news articles and similar)',
  },
  confidenceShort: {
    confirmed: 'Confirmed',
    suspected: 'Suspected',
  },
  suspectedNote:
    'This may be about a customer of {vendor}, not {vendor} itself. Check the source.',
  openSource: 'Open the source',
  newTab: '(opens in a new tab)',
  playbookLabel: 'Steps to revoke credentials for {vendor}',
  playbookTitle: 'Steps to revoke credentials',
  playbookNote:
    'These steps are not from the vendor and may be out of date. Check the vendor’s documentation before you act.',
  details: 'Details',
  acknowledged: 'Response acknowledged',
  acknowledge: 'Mark as acknowledged',
  acknowledgeSr: ': {title}',
  acknowledgeFailed: 'Could not update. Please try again.',
  actionErrors: {
    unauthorized:
      'Could not confirm that you are signed in. Please try again. If it keeps happening, sign in again.',
    forbidden:
      'This action is not possible. The item may no longer exist, or your role in the team may have changed. Reload the page and check.',
    rateLimited: 'Too many requests. Please wait a while and try again.',
  },
  candidates: {
    title: 'Candidates found in your repositories',
    description:
      'Ceviora guessed which SaaS you probably use from the dependencies, config files and workflow actions of the GitHub repositories you connected. A vendor is registered as one you use only when a team owner or admin presses “Add”. Nothing is registered automatically.',
    loading: 'Loading candidates',
    failed: 'Could not load the candidates. Please try again.',
    stopped: 'Check stopped',
    stoppedHint:
      'The workflow check is stopped in this environment, so no candidates are shown.',
    empty: 'No candidates were found.',
    weak: 'Weak clue',
    weakHint:
      'The only clue is the name of a directory or a config file. You may not use this vendor.',
    evidenceTitle: 'Clues',
    inRepo: 'Repository {repo}',
    moreRepositories: '{count} more repositories have clues too.',
    kind: {
      dependency: 'Dependency',
      file: 'File',
      action: 'Action',
    },
    evidenceWeak: '(weak clue)',
    addAll: 'Add all {n}',
    addFirst: 'Add the first {n}',
    addAllWeak: 'Not included: {n} with a weak clue only.',
    add: 'Add',
    addSr: ': add {name} to the vendors you use',
    dismiss: 'Dismiss',
    dismissSr: ': remove {name} from the candidates',
    dismissHint:
      'A dismissed candidate stays hidden until a new clue is found.',
    addFailed: 'Could not add it. Please try again.',
    dismissFailed: 'Could not dismiss it. Please try again.',
    viewerHint: 'Only a team owner or admin can add or dismiss a candidate.',
  },
};

const vendors = { ja, en };
export default vendors;
