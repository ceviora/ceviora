import {
  ADVISORY_ATTRIBUTION,
  ADVISORY_DATA_ATTRIBUTION,
} from '@/app/lib/supply-chain/advisory-attribution';

/** 勧告のデータの出典（ADR-0032 Legal、CC BY 4.0 の表示）。要約を出す画面は、短くしていることを足す */
const ADVISORY_DATA_ATTRIBUTION_JA =
  'アドバイザリのデータ: OSV.dev（https://osv.dev）。GitHub Advisory Database・PyPI Advisory Database（PyPA）・PSF Advisory Database・OSS-Fuzz・Erlang Ecosystem Foundation は CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）、OpenSSF Malicious Packages は Apache-2.0（https://www.apache.org/licenses/LICENSE-2.0）。そのほかの情報源とライセンスは https://google.github.io/osv.dev/data/ を参照してください。';
const ja = {
  title: '受信箱',
  description:
    '対応が必要なものを、急ぐ順に並べています。侵害されたバージョン・脆弱なバージョンの検知と、使っている SaaS ベンダーの侵害です。',
  loading: '受信箱を読み込んでいます',
  noTeams:
    '所属しているチームがありません。チームに参加すると、そのチームのプロジェクトとベンダーの通知が届きます。',
  empty: '対応が必要なものはありません。',
  emptyHint:
    'GitHub の連携か CI の照合で侵害されたバージョンや脆弱なバージョンが見つかると、ここに表示されます。使っている SaaS が侵害されたときも表示されます。',
  emptyHintVendorsOff:
    'GitHub の連携か CI の照合で侵害されたバージョンや脆弱なバージョンが見つかると、ここに表示されます。',
  showDone: '確認済みも表示',
  filterLabel: '表示',
  filter: {
    all: 'すべて',
    urgent: '急ぐもの（侵害・重大・高）',
    malicious: '侵害されたバージョン',
    vulnerable: '脆弱なバージョン',
    workflow: 'workflow の指摘',
    vendor: 'ベンダーの侵害',
  },
  filterEmpty: 'この条件に当てはまるものはありません。',
  /** CI 設定の点検を、どのプロジェクトでもしていないとき: 0 件は「問題なし」ではない */
  filterEmptyWorkflow:
    'CI 設定（workflow）は、どのプロジェクトでも点検していません。',
  /** プロジェクトが 1 件も無いとき（概要と違い「はじめに」の手順は、この画面に無い） */
  nothingChecked:
    'まだ何も照合していません。プロジェクトを作ると、対応が必要なものがここに出ます。',
  nothingCheckedLink: 'プロジェクトの画面を開く',
  existingWorkflowLink: '概要でプロジェクトごとに見る',
  /** この環境で動いていないもの。概要と受信箱の上に出す（StoppedNotice） */
  off: {
    demo: {
      title: 'サンプルデータのデモです',
      body: '会社・パッケージ・アドバイザリはすべて架空で、OSV などの実在のデータベースのものではありません。外部からの取得と通知は止めてあります。本番で使うには ./ceviora setup を実行してください。',
    },
    title: '止まっているものがあります',
    notices:
      '侵害されたバージョンや脆弱なバージョンが新しく見つかっても、お知らせ（メール・画面・Slack・Webhook）は送られません。概要か受信箱を開いて確かめてください。',
    vendors:
      '使っているベンダーに、侵害を確認できていないものがあります（確認が止まっている、読む情報源が無い、または情報源を読めていません）。侵害があっても、ここに出ないことがあります。',
    operator:
      '動かすには運用者による設定が必要です（docs/docker.ja.md の「依存の照合を有効にする」）。',
    operatorSources:
      '設定済みでも表示されるときは、スーパー管理者が「管理」の「ニュースのフィード」で取得の結果を確認します。',
  },
  coverageFailed:
    '対応が必要なものは見つかっていませんが、プロジェクトの照合の状態を読めませんでした。問題が無いとは言えません。画面を読み込み直してください。',
  filterEmptyMore:
    '読み込んだ分には、この条件に当てはまるものはありません。続きを読み込むと見つかることがあります。',
  loadMore: 'さらに読み込む',
  // 一覧の前に置く。一覧が長いと「さらに読み込む」まで Tab を何百回も押すことになるため
  skipToLoadMore: '一覧を飛ばして「さらに読み込む」へ移動',
  loadingMore: '読み込んでいます',
  loadedMore: '続きを読み込みました（現在 {count} 件）',
  loadMoreFailed: '続きを読み込めませんでした。もう一度お試しください。',
  truncatedIncidents: '未確認の事案が多いため、新しいものから表示しています。',
  truncatedIncidentsDone:
    '事案が多いため、新しい {count} 件を表示しています。未確認の事案は「確認済みも表示」を外すと、新しいものから 200 件まで表示します。それより古いものは、表示中の事案を確認済みにすると表示されます。',
  kind: {
    malicious: '侵害されたバージョン',
    vulnerable: '脆弱なバージョン',
    vendorConfirmed: 'ベンダーの侵害',
    workflow: 'workflow の指摘',
    vendorSuspected: 'ベンダーの侵害の疑い',
    withdrawn: '取り下げられたアドバイザリ',
  },
  done: '確認済み',
  findingTitle: '{name}@{version}',
  inProject: 'プロジェクト「{project}」',
  /** 同じ版の同じ脆弱性を 1 枚にまとめたとき */
  inProjects: '影響するプロジェクト {count} 件',
  /** 続きのページがまだあるとき: 読み込んだ分の数 */
  inProjectsMore: '影響するプロジェクト {count} 件以上',
  openedAt: '{date} に検知',
  advisory: '{id} を開く',
  advisoryCount: 'アドバイザリ {count} 件',
  /** 勧告の要約を出すときの出典（ADR-0032 Legal、CC BY 4.0 の表示） */
  advisoryAttribution: `${ADVISORY_DATA_ATTRIBUTION_JA}要約は短くしていることがあります。`,
  /** 要約を出さない画面（概要の深刻度のラベル）の出典 */
  advisoryDataAttribution: ADVISORY_DATA_ATTRIBUTION_JA,
  advisoriesMore: '残り {count} 件を表示',
  severity: {
    label: '深刻度',
    // CI 設定の指摘（workflowSeverity）と同じ語にそろえる
    4: '重大',
    3: '高',
    2: '中',
    1: '低',
    unknown: '不明',
  },
  severityBadge: '深刻度: {severity}',
  severityWithSource: '{severity}（{source}）',
  severitySource: {
    ghsa: 'GitHub の評価',
    cvss: 'CVSS のベクトルから Ceviora が計算',
  },
  /** {name} は「CVSS 3.1」か、4.0 の基本値なら「CVSS-B」 */
  cvssScore: '{name} 基本値 {score}',
  cvssName: 'CVSS {version}',
  cvssNameV4: 'CVSS-B（CVSS 4.0）',
  /** 点数を出すときに一覧の下に 1 か所だけ置く（FIRST の帰属） */
  cvssNote:
    '点数はアドバイザリにある CVSS のベクトルから Ceviora が計算した基本値です。ほかの計算機と 0.1 違うことがあります。',
  /** FIRST が求める帰属の文。原文のまま出し、日本語の画面では lang="en" を付ける */
  cvssAttribution: 'CVSS is owned by FIRST and used by permission.',
  advisoriesOmitted: '{count} 件は省略しています。',
  newTab: '（新しいタブ）',
  todo: 'すべきこと',
  /** その版がどう入ったか（ADR-0033） */
  relation: {
    direct: '直接の依存',
    transitive: '間接の依存（ほかのパッケージを通して入ったもの）',
    /** 起点の直接の依存。viaUnchecked: 照合していない依存（private・git など）だけを通る */
    via: '間接の依存（{names} 経由）',
    viaMore: '間接の依存（{names} ほか経由）',
    viaUnchecked: '間接の依存（照合していない依存を経由）',
    separator: '、',
    unknown: '直接の依存かどうかは不明',
  },
  todoMalicious:
    'このバージョンをインストールした環境（CI と開発者の端末）にあったシークレットは盗まれたと考えてください。npm・GitHub・クラウドのトークンや SSH 鍵を失効させ、バージョンを外してから新しいシークレットを発行します。',
  todoVulnerable:
    '修正版に更新してください。lockfile が変わると、次の照合（GitHub の同期か CI）で自動的に消えます。',
  todoWithdrawn: 'このアドバイザリは取り下げられたので、対応は不要です。',
  removed:
    'このバージョンは lockfile から外れました。インストールした環境のシークレットを失効させたら「確認済みにする」を押してください。',
  stillInstalled:
    'まだ lockfile に入っています。先にバージョンを外してから確認済みにしてください（入ったままでは、その後のインストールが対象に入らないため）。',
  todoVendor:
    '{vendor} に渡している認証情報を手順に沿って無効化し、対応したら「確認済みにする」を押してください。',
  todoVendorSuspected:
    'まだ確定していない情報です。出典を読み、{vendor} に渡している認証情報に影響があるか確かめてください。影響があれば無効化し、確かめ終えたら「確認済みにする」を押してください。',
  todoVendorNoPlaybook:
    '{vendor} に渡している認証情報（API キー・OAuth の連携・トークン）を無効化し、対応したら「確認済みにする」を押してください。',
  openProject: 'プロジェクトを開く',
  openVendor: 'ベンダーの画面で手順を見る',
  acknowledge: '確認済みにする',
  acknowledgeSr: ': {title}',
  acknowledgeFailed: '更新できませんでした。もう一度お試しください。',
  workflowRule: '{title}',
  workflowSeverity: {
    low: '低',
    medium: '中',
    high: '高',
    critical: '重大',
  },
  workflowIn: 'repo {repo}',
  workflowShift:
    '行番号がずれうる: 一部だけを点検した後のため、GitHub のリンクの行が今の内容と少しずれている場合があります。',
  workflowOpenGithub: 'GitHub でその行を開く',
  workflowOpenGithubSr: ': {path}',
  workflowFixTitle: '直し方',
  workflowHint:
    '直して push すると、次の点検で自動的に消えます（確認の操作は不要です）。',
  workflowStopped: '点検を停止中',
  workflowStoppedHint:
    'この環境では workflow の点検を止めているため、workflow の指摘は出ません。',
  workflowLoadFailed:
    'workflow の指摘を読み込めませんでした。もう一度お試しください。',
  workflowTruncated:
    'workflow の指摘が多いため、先頭の {count} 件だけを表示しています。',
};

const en: typeof ja = {
  title: 'Inbox',
  description:
    'What needs action, most urgent first: compromised and vulnerable dependency versions, and breaches at the SaaS vendors you use.',
  loading: 'Loading the inbox',
  noTeams:
    'You do not belong to any team. Join a team to receive what its projects and vendors report.',
  empty: 'Nothing needs action.',
  emptyHint:
    'Compromised and vulnerable versions found by the GitHub integration or the CI check appear here. So does a breach at a SaaS vendor you use.',
  emptyHintVendorsOff:
    'Compromised and vulnerable versions found by the GitHub integration or the CI check appear here.',
  showDone: 'Show acknowledged',
  filterLabel: 'Show',
  filter: {
    all: 'Everything',
    urgent: 'Urgent (compromised, critical, high)',
    malicious: 'Compromised versions',
    vulnerable: 'Vulnerable versions',
    workflow: 'Workflow findings',
    vendor: 'Vendor breaches',
  },
  filterEmpty: 'Nothing matches this filter.',
  filterEmptyWorkflow: 'The CI settings (workflows) of no project are checked.',
  nothingChecked:
    'Nothing is being checked yet. Create a project, and what needs action appears here.',
  nothingCheckedLink: 'Open the projects screen',
  existingWorkflowLink: 'See them by project in the overview',
  off: {
    demo: {
      title: 'This is a demo with sample data',
      body: 'Every company, package and advisory here is invented; none of them comes from OSV or any other real database. Fetching and notifications are switched off. To run Ceviora for real, use ./ceviora setup.',
    },
    title: 'Some things are switched off',
    notices:
      'When a new compromised or vulnerable version is found, no notice is sent (by email, in the app, to Slack or to a webhook). Open the overview or the inbox to look.',
    vendors:
      'Breaches are not being looked for at some or all of the vendors you use (the check is off, it has no source to read, or its sources could not be read). If one happens, it may not show here.',
    operator:
      'The operator turns them on in the settings of the server (“Turn on the dependency check” in docs/docker.md).',
    operatorSources:
      'If this shows although the settings are done, a super admin looks at the result of the fetches under Admin > News feeds.',
  },
  coverageFailed:
    'Nothing is known to need action, but whether the projects are being checked could not be read, so this is not an all-clear. Reload the page.',
  filterEmptyMore:
    'Nothing that was loaded matches this filter. Loading more may find some.',
  truncatedIncidents:
    'There are many unacknowledged incidents, so the newest are shown.',
  truncatedIncidentsDone:
    'There are many incidents, so the newest {count} are shown. Turn off “Show acknowledged” to see the newest 200 unacknowledged incidents. Older ones appear as you acknowledge the ones shown.',
  loadMore: 'Load more',
  skipToLoadMore: 'Skip the list to "Load more"',
  loadingMore: 'Loading',
  loadedMore: 'Loaded more ({count} shown now)',
  loadMoreFailed: 'Could not load more. Please try again.',
  kind: {
    malicious: 'Compromised version',
    vulnerable: 'Vulnerable version',
    vendorConfirmed: 'Vendor breach',
    workflow: 'Workflow finding',
    vendorSuspected: 'Suspected vendor breach',
    withdrawn: 'Withdrawn advisory',
  },
  done: 'Acknowledged',
  findingTitle: '{name}@{version}',
  inProject: 'Project “{project}”',
  inProjects: 'Affects {count} projects',
  inProjectsMore: 'Affects {count} or more projects',
  openedAt: 'Detected {date}',
  advisory: 'Open {id}',
  advisoryCount: '{count} advisories',
  advisoryAttribution: ADVISORY_ATTRIBUTION,
  advisoryDataAttribution: ADVISORY_DATA_ATTRIBUTION,
  advisoriesMore: 'Show {count} more',
  severity: {
    label: 'Severity',
    4: 'Critical',
    3: 'High',
    2: 'Moderate',
    1: 'Low',
    unknown: 'Unknown',
  },
  severityBadge: 'Severity: {severity}',
  severityWithSource: '{severity} ({source})',
  severitySource: {
    ghsa: 'rated by GitHub',
    cvss: 'computed by Ceviora from the CVSS vector',
  },
  cvssScore: '{name} base score {score}',
  cvssName: 'CVSS {version}',
  cvssNameV4: 'CVSS-B (CVSS 4.0)',
  cvssNote:
    'Scores are base scores Ceviora computed from the CVSS vectors of the advisories. They can differ by 0.1 from other calculators.',
  cvssAttribution: 'CVSS is owned by FIRST and used by permission.',
  advisoriesOmitted: '{count} more are not shown.',
  newTab: '(opens in a new tab)',
  todo: 'What to do',
  relation: {
    direct: 'Direct dependency',
    transitive: 'Transitive dependency (comes in through another package)',
    via: 'Transitive dependency (via {names})',
    viaMore: 'Transitive dependency (via {names} and others)',
    viaUnchecked:
      'Transitive dependency (only via dependencies that are not checked)',
    separator: ', ',
    unknown: 'Not known whether it is a direct dependency',
  },
  todoMalicious:
    'Treat every secret in an environment that installed this version (CI and developer machines) as stolen. Revoke npm, GitHub and cloud tokens and SSH keys, remove the version, then issue new secrets.',
  todoVulnerable:
    'Upgrade to a fixed version. Once the lockfile changes, the next check (GitHub sync or CI) clears this automatically.',
  todoWithdrawn: 'This advisory was withdrawn, so nothing needs doing.',
  removed:
    'This version has left the lockfiles. Once the secrets of the environments that installed it are revoked, press “Mark as acknowledged”.',
  stillInstalled:
    'It is still in a lockfile. Remove the version first, then mark it as acknowledged (while it is installed, later installs would not be covered).',
  todoVendor:
    'Revoke the credentials you gave {vendor} by following the steps, then press “Mark as acknowledged”.',
  todoVendorSuspected:
    'This is not confirmed yet. Read the source to see whether the credentials you gave {vendor} are affected, and revoke them if they are. Then press “Mark as acknowledged”.',
  todoVendorNoPlaybook:
    'Revoke the credentials you gave {vendor} (API keys, OAuth connections, tokens), then press “Mark as acknowledged”.',
  openProject: 'Open the project',
  openVendor: 'See the steps on the Vendors page',
  acknowledge: 'Mark as acknowledged',
  acknowledgeSr: ': {title}',
  acknowledgeFailed: 'Could not update. Please try again.',
  workflowRule: '{title}',
  // One scale with the advisory severity (`severity`): the same words, capitalised
  workflowSeverity: {
    low: 'Low',
    medium: 'Moderate',
    high: 'High',
    critical: 'Critical',
  },
  workflowIn: 'Repository {repo}',
  workflowShift:
    'Line numbers may have moved: the last check read only some of the files, so the line the GitHub link points to can differ a little from the current content.',
  workflowOpenGithub: 'Open the line on GitHub',
  workflowOpenGithubSr: ': {path}',
  workflowFixTitle: 'How to fix',
  workflowHint:
    'Fix it and push: the next check closes it by itself (there is nothing to acknowledge).',
  workflowStopped: 'Check stopped',
  workflowStoppedHint:
    'The workflow check is stopped in this environment, so no workflow findings are shown.',
  workflowLoadFailed: 'Could not load the workflow findings. Please try again.',
  workflowTruncated:
    'There are many workflow findings, so only the first {count} are shown.',
};

const inbox = { ja, en };
export default inbox;
