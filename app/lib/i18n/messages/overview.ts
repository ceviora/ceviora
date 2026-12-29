const ja = {
  title: '概要',
  description: '対応が必要なものと防御の準備状況です。',
  loading: '概要を読み込んでいます',
  noTeams:
    '所属しているチームがありません。チームに参加すると、そのチームの状況が表示されます。',
  kpiLabel: '対応が必要なものの件数',
  kpi: {
    malicious: '侵害されたバージョン',
    vendorConfirmed: 'ベンダーの侵害',
    vulnerable: '脆弱なバージョン',
    workflow: '新しい workflow の指摘',
    vendorSuspected: 'ベンダーの侵害の疑い',
  },
  kpiHint: {
    malicious: 'シークレットが盗まれた可能性があります',
    vendorConfirmed: '認証情報の無効化が必要です',
    vulnerable: '修正版に更新します',
    workflow: '設定を直して push します',
    vendorSuspected: 'ニュースなどからの推定です',
  },
  /** ベンダーの確認が動いていないとき: 依存の「対応不要」だけを言う */
  clearButVendorsOff:
    '依存に、対応が必要なものはありません。一部または全部のベンダーの侵害は確認していません。',
  allClear: '対応が必要なものはありません。',
  /** 点検を始める前からある CI 設定の問題は、受信箱に入れない。あるときは上の文の代わりに、この 2 つを続けて出す */
  nothingNew: '新しく対応が必要なものはありません。',
  nothingNewButUncovered:
    '新しく対応が必要なものは見つかっていません。ただし、十分に照合できていないプロジェクトが {n} 件あります。',
  existingWorkflow: '既存の CI 設定の問題（重大・高）が {n} 件あります。',
  /** 照合できていないプロジェクトがあるときは、上の文の代わりにこれを出す */
  clearButUncovered:
    '見つかっている問題はありません。ただし、十分に照合できていないプロジェクトが {n} 件あるので、問題が無いとは言えません。',
  notChecked: '未確認',
  /** プロジェクトが 0 件のとき。「対応が要るものはありません」は、何かを照合してから言う */
  nothingChecked:
    'まだ何も照合していません。「はじめに」の手順でプロジェクトを作ると、対応が必要なものがここに出ます。',
  topTitle: '急ぐもの',
  colKind: '種類',
  colSubject: 'パッケージ・対象',
  colProject: 'プロジェクト',
  colDate: '日時',
  seeAll: '受信箱をすべて見る',
  setupTitle: 'はじめに',
  setupProjects:
    'プロジェクトを作成して CI に照合のステップを追加すると、侵害が判明しているバージョンをインストールする前に止められます。',
  setupProjectsLink: 'プロジェクトを作成する',
  setupGithub:
    'GitHub を接続してリポジトリを選ぶと、lockfile を照合して侵害された依存を受信箱に表示します。CI の設定は不要です。',
  setupGithubLink: 'GitHub を接続する',
  setupCliAlt:
    'Ceviora にリポジトリの読み取り権限を渡したくない場合は CI から CLI で照合できます。',
  setupVendors:
    '使っている SaaS（GitHub・npm・Vercel など）を登録すると、Ceviora が読み取る情報源にそのベンダーの侵害の情報が出たときに知らせます。',
  setupVendorsOff:
    '使っている SaaS を登録できます。ただし、この環境では侵害の確認が動いていないので、通知が届きません。',
  setupVendorsLink: 'ベンダーを登録する',
  projectsTitle: 'プロジェクト別の状況',
  projectsCaption:
    'プロジェクトごとの対応が必要な件数と次にやること（急ぐものから。脆弱なバージョンは深刻度の高い順）',
  /** 表の上に見せる並び順（caption と同じ内容。スクリーンリーダーは caption で読む） */
  projectsOrder:
    '急ぐものから並べています。脆弱なバージョンは深刻度の高い順です。',
  colMalicious: '侵害されたバージョン',
  colVulnerable: '脆弱なバージョン',
  colWorkflow: 'CI 設定の問題',
  colWorkflowScope: '重大・高のみ',
  colDependencies: '読んだ依存',
  dependenciesButton: '一覧（{count} 件）',
  dependenciesLink: '{project}: 読んだ依存の一覧（{count} 件）',
  colNext: '次にやること',
  next: {
    malicious: 'シークレットを失効させ、侵害されたバージョンを外す',
    vulnerable: '修正版に更新する',
    workflow: 'CI 設定を直す',
    workflowExisting: '既存の CI 設定の問題を見直す（{count} 件）',
    clear: '対応不要',
    clearUnchecked: '依存に既知の問題なし。CI 設定は未確認',
    stopped: '続けるかどうかを決める',
  },
  nextAlso: '他に {items}',
  alsoLabel: {
    malicious: '侵害されたバージョン',
    vulnerable: '脆弱なバージョン',
    workflow: 'CI 設定',
    workflowExisting: '既存の CI 設定',
  },
  countLink: '{project}: {label} {count} 件を開く',
  projectsMore: '他 {n} プロジェクトをプロジェクト一覧で見る',
  vendorsTitle: 'SaaS ベンダー（チーム全体）',
  vendorsConfirmed: '確定 {n}',
  vendorsSuspected: '疑い {n}',
  vendorsNext: {
    confirmed: '該当サービスの鍵をローテーションする',
    suspected: 'ベンダーの通知を確認する',
    clear: '対応不要',
    none: '未登録（侵害の通知は届きません）',
  },
};

const en: typeof ja = {
  title: 'Overview',
  description: 'What needs action, and how ready your defences are.',
  loading: 'Loading the overview',
  noTeams: 'You do not belong to any team. Join a team to see its status here.',
  kpiLabel: 'Number of items that need action',
  kpi: {
    malicious: 'Compromised versions',
    vendorConfirmed: 'Vendor breaches',
    vulnerable: 'Vulnerable versions',
    workflow: 'New workflow findings',
    vendorSuspected: 'Suspected vendor breaches',
  },
  kpiHint: {
    malicious: 'Secrets may have been stolen',
    vendorConfirmed: 'Credentials need revoking',
    vulnerable: 'Upgrade to a fixed version',
    workflow: 'Fix the setting and push',
    vendorSuspected: 'Inferred from news and similar',
  },
  clearButVendorsOff:
    'No dependency needs action. Breaches at some or all of your vendors are not being checked.',
  allClear: 'Nothing needs action.',
  nothingNew: 'Nothing new needs action.',
  nothingNewButUncovered:
    'Nothing new is known to need action, but {n} project(s) are not fully checked.',
  existingWorkflow:
    'Existing problems of the CI setup (critical or high): {n}.',
  clearButUncovered:
    'Nothing is known to need action, but {n} project(s) are not fully checked, so this is not an all-clear.',
  notChecked: 'Not checked',
  nothingChecked:
    'Nothing is being checked yet. Create a project under "Getting started", and what needs action appears here.',
  topTitle: 'Most urgent',
  colKind: 'Kind',
  colSubject: 'Package / subject',
  colProject: 'Project',
  colDate: 'Date',
  seeAll: 'See the whole inbox',
  setupTitle: 'Getting started',
  setupProjects:
    'Create a project and add the check step to CI, and a version known to be compromised is stopped before it is installed.',
  setupProjectsLink: 'Create a project',
  setupGithub:
    'Connect GitHub and pick repositories. Ceviora matches their lockfiles and puts compromised dependencies in the inbox. No CI setup is needed.',
  setupGithubLink: 'Connect GitHub',
  setupCliAlt:
    'If you would rather not give Ceviora read access to your repositories, match from CI with the CLI.',
  setupVendors:
    'Register the SaaS you use (GitHub, npm, Vercel and so on), and you are told when a source that Ceviora reads reports a breach at one of them.',
  setupVendorsOff:
    'You can register the SaaS you use, but nothing looks for breaches in this environment, so you are not told.',
  setupVendorsLink: 'Register vendors',
  projectsTitle: 'Status by project',
  projectsCaption:
    'Items that need action per project, and what to do next (most urgent first; vulnerable versions by highest severity)',
  projectsOrder:
    'Most urgent first; vulnerable versions by their highest severity.',
  colMalicious: 'Compromised versions',
  colVulnerable: 'Vulnerable versions',
  colWorkflow: 'CI setup issues',
  colWorkflowScope: 'critical and high only',
  colDependencies: 'Dependencies read',
  dependenciesButton: 'List ({count})',
  dependenciesLink: '{project}: dependencies read, List ({count})',
  colNext: 'Next step',
  next: {
    malicious: 'Revoke the secrets and remove the compromised version',
    vulnerable: 'Update to a fixed version',
    workflow: 'Fix the CI setup',
    workflowExisting: 'Review the existing CI setup issues ({count})',
    clear: 'Nothing to do',
    clearUnchecked: 'No known problems in dependencies. CI setup not checked',
    stopped: 'Decide whether to keep it',
  },
  nextAlso: 'Also {items}',
  alsoLabel: {
    malicious: 'compromised',
    vulnerable: 'vulnerable',
    workflow: 'CI setup',
    workflowExisting: 'existing CI setup',
  },
  countLink: '{project}: open {count} {label}',
  projectsMore: 'See {n} more projects in the project list',
  vendorsTitle: 'SaaS vendors (whole team)',
  vendorsConfirmed: 'Confirmed {n}',
  vendorsSuspected: 'Suspected {n}',
  vendorsNext: {
    confirmed: 'Rotate the keys of the affected service',
    suspected: 'Review the vendor notice',
    clear: 'Nothing to do',
    none: 'None registered (no breach notice will arrive)',
  },
};

const overview = { ja, en };
export default overview;
