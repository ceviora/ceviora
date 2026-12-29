// workflow の点検の規則（cli/lib/workflow-rules.mjs の RULES）の title と fix の日本語訳。規則の id から引く。
// 英語の原文は CLI の RULES が正で、画面は原文を lang="en" のまま残し、訳を併記する（CLI の出力と同じ文字列で
// 突き合わせられるように。tracked TPA-6、TPA の判断 2026-11-16）。en は RULES の原文の写しで、画面は原文と
// 違うときだけ併記するので、英語の画面では二重に出ない。写しにするのは、client の bundle に CLI の module を
// 入れないため。RULES の規則の過不足・原文の変化（訳し直しが要る）・写しのずれは
// tests/unit/i18n/workflow-rules-messages.test.ts が知らせる。

export interface RuleCopy {
  title: string;
  fix: string;
}

const ja: { rules: Record<string, RuleCopy> } = {
  rules: {
    'pwn-request': {
      title: '権限のある workflow で pull request のコードを checkout している',
      fix: 'この workflow では pull request の head を checkout しないでください。信頼できないコードは pull_request の workflow で動かし、権限のある workflow には結果を artifact として渡して、データとして読むだけにしてください（実行しない）。',
    },
    'unpinned-action': {
      title: 'action が commit の完全な SHA で固定されていない',
      fix: 'action を 40 文字の commit SHA で固定し、tag はコメントに残してください（Dependabot で更新できます）。',
    },
    permissions: {
      title: 'workflow の token の権限が絞られていない',
      fix: 'トップレベルに `permissions: {}` か `contents: read` を書き、書き込みの権限は必要な job にだけ与えてください。',
    },
    'script-injection': {
      title: '信頼できない値が script に展開される',
      fix: '値は環境変数で渡し（env: TITLE: ${{ ... }}）、script の中では "$TITLE" を使ってください。actions/github-script では、script の中の式ではなく process.env を使ってください。',
    },
    'secrets-exposure': {
      title: 'secrets を必要以上に広く渡している',
      fix: '必要な secret だけを名前で指定し、必要な step にだけ渡してください。',
    },
    'checkout-credentials': {
      title: 'actions/checkout が token を .git/config に残す',
      fix: 'checkout の step に `persist-credentials: false` を足してください。',
    },
    'self-hosted-runner': {
      title: 'self-hosted runner を使っている',
      fix: '公開リポジトリでは GitHub-hosted runner を使うか、隔離したネットワークの使い捨ての runner を使ってください。',
    },
    'pr-target-cache': {
      title: 'pull_request_target の workflow で cache を使っている',
      fix: 'pull_request_target の workflow では、actions/cache や setup-* の cache を使わないでください。',
    },
    'install-scripts': {
      title: 'lifecycle script を有効にしたまま依存を入れている',
      fix: '`npm ci --ignore-scripts` を使う（必要な script は明示して実行する）か、pnpm 10 を使ってください。',
    },
    'npmrc-token': {
      title: 'npm / yarn の設定に平文の token がある',
      fix: 'その token を失効させ、環境変数から読むようにしてください（_authToken=${NPM_TOKEN}）。',
    },
  },
};

const en: typeof ja = {
  rules: {
    'pwn-request': {
      title: 'Pull request code is checked out in a privileged workflow',
      fix: 'Do not check out the pull request head in these workflows. Run untrusted code in a pull_request workflow, and pass results to a privileged workflow as an artifact that is only read as data, never run.',
    },
    'unpinned-action': {
      title: 'Action is not pinned to a full commit SHA',
      fix: 'Pin the action to the full 40 character commit SHA and keep the tag in a comment (Dependabot can update it).',
    },
    permissions: {
      title: 'Workflow token permissions are not restricted',
      fix: 'Set `permissions: {}` or `contents: read` at the top level, and grant write scopes per job where needed.',
    },
    'script-injection': {
      title: 'Untrusted value is expanded into a script',
      fix: 'Pass the value through an environment variable (env: TITLE: ${{ ... }}) and use "$TITLE" in the script. In actions/github-script use process.env instead of an expression in the script.',
    },
    'secrets-exposure': {
      title: 'Secrets are passed on too broadly',
      fix: 'Pass only the secrets that are needed, by name, and only to the steps that need them.',
    },
    'checkout-credentials': {
      title: 'actions/checkout keeps the token in .git/config',
      fix: 'Add `persist-credentials: false` to the checkout step.',
    },
    'self-hosted-runner': {
      title: 'Self-hosted runner',
      fix: 'Use GitHub-hosted runners for public repositories, or ephemeral runners in an isolated network.',
    },
    'pr-target-cache': {
      title: 'Cache used in a pull_request_target workflow',
      fix: 'Do not use actions/cache or setup-* caching in pull_request_target workflows.',
    },
    'install-scripts': {
      title: 'Dependencies are installed with lifecycle scripts enabled',
      fix: 'Use `npm ci --ignore-scripts` (then run the scripts you need explicitly), or pnpm 10.',
    },
    'npmrc-token': {
      title: 'Plain text token in the npm / yarn configuration',
      fix: 'Revoke the token, and read it from an environment variable instead (_authToken=${NPM_TOKEN}).',
    },
  },
};

const workflowRules = { ja, en };
export default workflowRules;
