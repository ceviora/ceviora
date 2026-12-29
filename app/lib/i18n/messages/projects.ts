// プロジェクトの画面（app/dashboard/projects/**）の文言。
// `<code>` と `<strong>` は画面側の Rich が要素にする（静的な文言だけに使う）。`{name}` は format() か Rich の slots で埋める。
const ja = {
  title: 'プロジェクト',
  back: 'プロジェクト',
  create: '作成',
  loadingProjects: 'プロジェクトを読み込んでいます',
  loadingProject: 'プロジェクトを読み込んでいます',
  emptyTitle: 'まだプロジェクトがありません',
  emptyBody:
    'プロジェクトは、依存関係を確認したいリポジトリ 1 つに対応します。CI から lockfile を照合し、侵害されたパッケージのバージョン（判明しているもの）が含まれていたらビルドを止めます。',
  emptyNoPermission:
    'プロジェクトを作成できるのは、チームのオーナーまたは管理者です。',
  emptyGithub:
    'GitHub を接続してリポジトリを選ぶと、リポジトリごとにプロジェクトが作られ、lockfile が照合されます。CI の設定は不要です。',
  emptyGithubLink: 'GitHub を接続する',
  emptyCliAlt:
    'Ceviora にリポジトリの読み取り権限を渡したくない場合は CI から CLI で照合できます。',
  githubBound:
    'このプロジェクトは GitHub の接続（{repo}）から同期しています。CI の設定は不要です。',
  githubBoundLink: 'GitHub 連携を開く',
  coverageLabel: '照合の状態',
  /** 照合できているか。指摘が 0 件でも、照合できていなければ「問題なし」とは書かない（ADR-0023 §5、ADR-0026 §4） */
  coverage: {
    lastChecked: '最後の照合: {time}',
    state: {
      partial: '一部の依存を照合していません',
      unmatched: '新しいアドバイザリの再照合が無効です',
      outdated: '脆弱性データの更新が止まっています',
      waiting: '次の同期を待っています',
      never: '照合の記録がありません',
      stale: '最後の照合から 30 日を過ぎています',
      stopped: 'GitHub の同期が止まっています',
      unread: 'lockfile を読めていません',
    },
    hint: {
      partial:
        '照合に対応していない lockfile があるか、依存が多く照合が途中で止まりました。指摘が無いのは、問題が無いという意味ではありません。',
      unmatched:
        '最後の照合より後に公表された侵害や脆弱性は、このプロジェクトでは照合されません。運用者が SUPPLY_CHAIN_REMATCH_ENABLED を true にすると照合します。',
      outdated:
        'この環境が取り込んでいる侵害・脆弱性のデータが古いか、まだ取り込みが終わっていません。最近公表されたものはここに表示されません。運用者に OSV の同期の状態の確認を依頼してください。',
      waiting:
        '接続し直したリポジトリの最初の同期がまだ終わっていません。以下は前回の照合の結果です。',
      never:
        '依存を一度も照合していません。指摘が無いのは、問題が無いという意味ではありません。',
      stale:
        '新しく公表された侵害や脆弱性を、このプロジェクトではまだ照合していません。もう一度照合してください（CI の実行か、GitHub の同期）。',
      stopped:
        'GitHub 側で接続が外されたか、同期が無効になっています。以下は最後に読んだ lockfile の結果で、その後に変わった依存は反映されていません。',
      unread:
        '最後の同期で lockfile を照合できませんでした。以下はそれより前の照合の結果です。',
    },
    githubLink: 'GitHub 連携で状態を確かめる',
    /** 同期が止まった理由ごとの案内。body は何が起きたか、keep は続けるとき、leave は放っておくとき */
    stopped: {
      removed: {
        state: 'GitHub でアプリが外されています',
        body: 'GitHub の {account} から Ceviora のアプリが外されたので、同期していません。',
        keep: '監視を続ける場合: GitHub の {account} を管理できる人がアプリを入れ直し、このリポジトリを対象に含めてください。同じチームなら、このプロジェクトと記録を引き継ぎます。',
        leave: '監視をやめる場合: 削除の操作は不要です。',
        link: 'GitHub 連携でアプリを入れ直す',
      },
      suspended: {
        state: 'GitHub でアプリが一時停止されています',
        body: 'GitHub の {account} で Ceviora のアプリが一時停止されているので、同期していません。',
        keep: '監視を続ける場合: GitHub の {account} を管理できる人がアプリの停止を解除してください。GitHub 連携の画面で有効になっていれば同期が再開します。',
        leave:
          '監視をやめる場合: 下の「設定」タブからこのプロジェクトを削除してください。自動では削除されません。',
        link: 'GitHub 連携で接続を開く',
      },
      dropped: {
        state: 'GitHub でリポジトリが対象から外れています',
        body: 'アプリの対象からこのリポジトリが外されたか、リポジトリが削除・移動されたので、同期していません。',
        keep: '監視を続ける場合: GitHub の {account} を管理できる人がアプリの対象にこのリポジトリを加え直してください。アプリが一時停止されているときは、停止の解除も必要です。',
        leave: '監視をやめる場合: 削除の操作は不要です。',
        link: 'GitHub 連携で対象のリポジトリを確かめる',
      },
      off: {
        state: '同期を無効にしています',
        body: 'Ceviora の GitHub 連携の画面で、このリポジトリの同期が無効になっています。',
        keep: '監視を続ける場合: GitHub 連携の画面で有効にしてください。',
        leave:
          '監視をやめる場合: 下の「設定」タブからこのプロジェクトを削除してください。自動では削除されません。',
        link: 'GitHub 連携で有効にする',
      },
    },
    stoppedLastRead:
      '下の指摘は、最後に読んだ lockfile（{time}）の結果です。その後の変更は反映されていません。',
    stoppedMalicious:
      '下に侵害されたバージョンの指摘があるときは、監視をやめる場合もその環境にあったシークレットの失効が必要です。',
    stoppedViewer:
      'Ceviora 側の操作ができるのは、チームのオーナーか管理者です。',
    deletesAfter: '{date} 以降に、このプロジェクトは削除されます',
  },
  tokenBoundToGithub:
    'このプロジェクトは GitHub の接続に結び付いているため、CI のトークンは発行できません。',

  // コピーの部品
  copy: 'コピー',
  copied: 'コピーしました',
  copiedAnnounce: 'クリップボードにコピーしました',
  copyFailedAnnounce: 'コピーできませんでした。手動で選択してください',
  copyFailed: 'コピーできませんでした',

  // 詳細
  notFoundTitle: '見つかりません',
  notFoundBody: 'このプロジェクトは存在しないか、表示できません。',
  detailHeading: 'プロジェクト',
  // 画面の title（ブラウザのタブ）。見出しはプロジェクトの名前なので、名前を読む前の固定の文にする
  detailTitle: 'プロジェクトの詳細',
  tabsLabel: 'プロジェクトの設定',
  // 指摘の一覧を飛ばすリンク（一覧が長いと、タブまで Tab を何十回も押すことになるため）
  skipToTabs: '指摘を飛ばして、セットアップ・トークン・設定へ移動',
  skipToSetup: '指摘を飛ばして、セットアップへ移動',
  tabSetup: 'セットアップ',
  tabTokens: 'トークン',
  tabSettings: '設定',
  roles: {
    OWNER: 'オーナー',
    ADMIN: '管理者',
    MEMBER: 'メンバー',
    VIEWER: '閲覧者',
  },

  // 作成フォーム
  createTitle: 'プロジェクトを作成',
  fieldTeam: 'チーム',
  fieldName: 'プロジェクト名',
  fieldSlug: 'slug',
  selectPlaceholder: '選択してください',
  slugHint: 'チームの中で一意です。小文字の英数字とハイフン（例: web-app）。',
  creating: '作成しています…',
  cancel: 'キャンセル',
  slugTaken:
    'この slug は、このチームの別のプロジェクトが使っています。別の slug にしてください',
  createNotAllowed: 'このチームではプロジェクトを作成できません',
  checkInput: '入力内容を確認してください',
  tooMany:
    '短い時間に操作が多すぎます。しばらく待ってからもう一度お試しください',
  createFailed: '作成できませんでした。時間をおいてもう一度お試しください',

  // 入力の検証
  errTeam: 'チームを選んでください',
  errNameRequired: 'プロジェクト名を入力してください',
  errNameMax: 'プロジェクト名は {max} 文字までです',
  errSlugRequired: 'slug を入力してください',
  errSlugMax: 'slug は {max} 文字までです',
  errSlugFormat:
    'slug は小文字の英数字とハイフンだけで、ハイフンで始めたり終えたりできません（例: web-app）',
  errTokenNameRequired: 'トークンの名前を入力してください',
  errTokenNameMax: '名前は {max} 文字までです',
  errDays: '{min} から {max} の整数で入力してください',

  // 設定（削除）
  deleteTitle: 'プロジェクトを削除',
  deleteWarn:
    'このプロジェクトを削除すると、発行済みのトークンはすべて失効し、このプロジェクトを使っている CI は確認できなくなります。検知と対応の履歴は、30 日後に消えることがあります。元に戻せません。',
  deleteConfirmLabel: '確認のため、プロジェクト名「{name}」を入力してください',
  deleteHint: '名前が一致するまで、削除のボタンは押せません。',
  deleteNotFound:
    'このプロジェクトは見つかりません（すでに削除されたか、削除する権限がありません）',
  deleteFailed: '削除できませんでした。時間をおいてもう一度お試しください',
  deleting: '削除しています…',
  deleteButton: 'このプロジェクトを削除',
  // 削除の後に移る一覧で出す
  deletedNotice: 'プロジェクト「{name}」を削除しました。',

  // セットアップ
  setupIntro:
    'CI で lockfile（npm の <code>pnpm-lock.yaml</code>・<code>package-lock.json</code>・<code>yarn.lock</code>、Python の <code>uv.lock</code>・<code>poetry.lock</code>、Rust の <code>Cargo.lock</code>）を Ceviora で照合し、侵害されたパッケージのバージョン（判明しているもの）が含まれていたらジョブを失敗させます。送るのは公開 registry のパッケージの名前とバージョン、直接の依存かどうか、どの直接の依存から来たか、そのほかブランチ名やコミットなどで、lockfile そのものは送りません。pnpm と yarn 3・4 では、社内のパッケージを registry の設定（<code>.npmrc</code>・<code>.yarnrc.yml</code>）で見分け、設定に無いものは名前とバージョンを送ります。設定に無い scope は <code>--exclude-scope</code> で指定し、<code>--dry-run</code> で送る内容を確かめてください。',
  setupStepManager: '「{tab}」タブでトークンを発行します。',
  setupStepMember:
    'チームのオーナーまたは管理者に、このプロジェクトのトークンの発行を依頼します。',
  setupStepSecret:
    'GitHub のリポジトリの Settings > Secrets and variables > Actions で、<code>CEVIORA_TOKEN</code> を <strong>secret</strong> として、トークンの値を登録します。<code>CEVIORA_URL</code> は variable として、この Ceviora の URL（https）を登録します。',
  setupStepWorkflow: '下の step を workflow に追加します。',
  setupWorkflowTitle: 'GitHub Actions',
  setupWorkflowCode: 'workflow の step（YAML）',
  setupCopyWorkflow: 'workflow をコピー',
  setupNoteRef:
    'ref と commit は GitHub Actions の <code>GITHUB_REF_NAME</code> / <code>GITHUB_SHA</code> を使います。',
  setupNoteExit:
    '終了コードは、0 が合格、1 が侵害されたバージョンの検出、2 が「確認できなかった」です。確認できないとき（Ceviora に届かない、データが古い）も、既定でジョブを失敗させます。',
  setupNoteFlags:
    '既知の脆弱性でも失敗させるには <code>--fail-on-vulnerable</code>、何を送るかだけ確かめるには <code>--dry-run</code> を付けます。',
  setupNoteTrigger:
    'この job を <code>pull_request_target</code> で動かさないでください（PR の head を checkout する場合は特に）。<code>pull_request</code> で動かせば、fork の PR には secret が渡りません。',
  setupNoteCli:
    '<strong>CLI は、自分のリポジトリに置かないでください。</strong>PR で変わる場所から実行すると、PR を書いた人がトークンを読めます。上の例は、Ceviora の配布元を commit SHA で固定して取得します。',
  setupNotePlaceholders:
    '<code><40-char-sha></code> は仮の値です。使うバージョンの commit を確かめ、その SHA（40 桁）に置き換えてください。SHA は、そのリポジトリの main の履歴かリリースのページから取り、ほかの場所で案内された SHA は使わないでください（fork にしか無い commit も取得できてしまいます）。tag や branch の名前は後から指す先を変えられるので、使わないでください。変更を加えた Ceviora を動かしているときは、<code>ceviora/ceviora</code> をその配布元のリポジトリに置き換えてください。',

  // トークン
  issueTitle: 'トークンを発行',
  fieldTokenName: '名前',
  tokenNamePlaceholder: '例: github-actions',
  fieldDays: '有効期間（日）',
  daysHint: '{min} から {max} 日',
  activeLimitHint:
    '有効なトークンは 2 本までです（入れ替えの間だけ 2 本にできます）。',
  issuanceDisabled:
    'この環境ではトークンの発行が無効です（管理者が有効化するまで）',
  tooManyActive: '有効なトークンは 2 本までです。古いものを失効させてください',
  issueNotFound: 'このプロジェクトのトークンは発行できません（見つかりません）',
  issueFailed: '発行できませんでした。時間をおいてもう一度お試しください',
  issue: '発行',
  issuing: '発行しています…',
  issuedListTitle: '発行済みのトークン',
  loadingTokens: 'トークンを読み込んでいます',
  tokensEmpty: 'まだトークンがありません。',
  revokeAria: '{name} を失効',
  revoke: '失効',
  fieldExpires: '期限',
  fieldLastUsed: '最終使用',
  neverUsed: '未使用',
  issuerLeft:
    '発行した人がチームを抜けています。このトークンが今も必要か確認してください。',
  status: {
    active: '有効',
    revoked: '失効',
    expired: '期限切れ',
  },
  issuedTitle: 'トークンを発行しました',
  issuedOnce:
    'この画面を閉じると二度と表示できません。今コピーして、CI の secret に保存してください。',
  issuedSecretLabel: '{name} のトークン',
  copyToken: 'トークンをコピー',
  close: '閉じる',
  revokeTitle: 'トークンを失効させますか',
  revokeBody:
    '「{name}」（{prefix}）を失効させます。このトークンを使っている CI は、すぐに確認できなくなります。元に戻せません。',
  revokeNow: '失効させる',
  revoking: '失効しています…',
  revokeNotFound: 'このトークンは見つかりません',
  revokeFailed: '失効できませんでした。時間をおいてもう一度お試しください',
  findings: {
    title: '事案',
    loading: '事案を読み込んでいます',
    failed: '事案を読み込めませんでした。',
    retry: 'もう一度読み込む',
    empty: 'このプロジェクトに、対応が必要な事案は記録されていません。',
    count:
      '侵害されたバージョン {malicious} 件・脆弱なバージョン {vulnerable} 件',
    /** 照合が止まっているとき: 今の件数とは言わない */
    countLastRead:
      '最後に読んだ lockfile では、侵害されたバージョン {malicious} 件・脆弱なバージョン {vulnerable} 件',
    emptyLastRead:
      '記録されている事案はありません。照合が十分ではないので、問題が無いという意味ではありません。',
  },
  dependencies: {
    title: '確かめている依存',
    titleCount: '確かめている依存（{count} 件）',
    /** 照合が止まっているとき: 確かめているとは言わない */
    titleLastRead: '最後に読んだ依存',
    titleCountLastRead: '最後に読んだ依存（{count} 件）',
    listLabel: '依存の一覧',
    /** 一覧の絞り込み。unknown: どれが直接の依存かが分からない lockfile のもの */
    filterLabel: '表示する依存',
    filter: {
      all: 'すべて',
      direct: '直接',
      transitive: '間接',
      unknown: '不明',
    },
    filterCount: '{kind}（{count}）',
    filtered: '{kind}: {count} 件',
    emptyFiltered: 'この種類の依存はありません。',
    loading: '依存の一覧を読み込んでいます',
    failed: '依存の一覧を読み込めませんでした。',
    retry: 'もう一度読み込む',
    never:
      'まだ lockfile を読んでいません。読むと、確かめている依存がここに並びます。',
    source: '{file}（{ref}）: {count} 件。最後に読んだ日時 {time}',
    hint: '公開 registry のものとして読んだパッケージを、既知の侵害と脆弱性に照らします。手元のもの、git から直接取るもの、private の registry のものと分かるものは含みません。pnpm と yarn 3・4 の lockfile には取得元が書かれていないので、社内のパッケージが入ることがあります。ほかのブランチの lockfile は、この一覧には出しません。',
    hintLastRead:
      '照合が十分ではないので、印が無くても、問題が無いという意味ではありません。並ぶのは公開 registry のものとして読んだパッケージです。手元のもの、git から直接取るもの、private の registry のものと分かるものは含みません。pnpm と yarn 3・4 では、社内のパッケージが入ることがあります。',
    empty: 'この lockfile に、公開 registry のパッケージはありません。',
    malicious: '侵害されたバージョン',
    vulnerable: '脆弱なバージョン',
    direct: '直接',
    transitive: '間接',
    /** 起点の直接の依存。viaUnchecked: 照合していない依存（private・git など）だけを通る */
    via: '間接（{names} 経由）',
    viaMore: '間接（{names} ほか経由）',
    viaUnchecked: '間接（照合していない依存を経由）',
    separator: '、',
    /** この lockfile では、どれが直接の依存かを判定できない */
    directUnknown: 'この lockfile では、どれが直接の依存かは分かりません。',
    loadMore: 'もっと見る（{total} 件中 {shown} 件を表示）',
    loadingMore: '読み込んでいます',
    moreFailed: '続きを読み込めませんでした。もう一度お試しください。',
    loadedMore: '{count} 件を追加で読み込みました',
  },
  history: {
    title: '依存の対応の履歴',
    hint: '解決は、そのバージョンが読み取った lockfile から無くなったか、アドバイザリが当たらなくなったことを指します。',
    loading: '履歴を読み込んでいます',
    failed: '履歴を読み込めませんでした。',
    retry: 'もう一度読み込む',
    empty: '解決した依存の記録はありません。',
    malicious: '侵害されたバージョン',
    vulnerable: '脆弱なバージョン',
    detected: '検知 {date}',
    firstSeen: '最初の検知 {date}',
    resolved: '解決 {date}',
    autoResolved: '自動で解消',
    recurred: 'この後に再発',
    recurredUnconfirmed: '確認されないまま再発',
    confirmedBy: '{who}が確認（{date}）',
    confirmedUnlinked:
      '確認済み（{date}、確認した人はこの履歴に残っていません）',
    nameless: '名前未設定のメンバー',
    deletedUser: '削除された利用者',
    former: '{who}（元メンバー）',
    advisories: 'アドバイザリ {count} 件',
    advisoriesCut: 'アドバイザリ {count} 件（先頭 {shown} 件を表示）',
    withdrawn: '取り下げ済み',
    loadMore: 'もっと見る',
    loadingMore: '読み込んでいます',
    moreFailed: '続きを読み込めませんでした。もう一度お試しください。',
    loadedMore: '{count} 件を追加で読み込みました',
  },
  workflow: {
    title: 'workflow の点検',
    loading: 'workflow の点検の結果を読み込んでいます',
    failed: 'workflow の点検の結果を読み込めませんでした。',
    retry: 'もう一度読み込む',
    stopped: '点検を停止中',
    stoppedHint:
      'この環境では workflow の点検を止めています。指摘は出ません。点検をしていないので、問題が無いという意味ではありません。',
    notEnabled: 'workflow の点検は有効になっていません',
    notEnabledHint:
      'チームのオーナーか管理者が、GitHub 連携の画面で有効にできます。有効にするまで、点検していません。',
    openGithubSettings: 'GitHub 連携の画面を開く',
    repositoryOff:
      'このリポジトリの同期が止まっているため、点検していません。再開の方法は、この画面の上の案内を確かめてください。',
    installationSuspended:
      'GitHub 側で停止されているため、点検は止まっています。',
    installationRemoved:
      'GitHub 側で削除されたため、点検は止まっています。以下は最後の結果です。',
    statusLabel: '点検の状態',
    lastScan: '最後の点検: {date}',
    shift:
      '行番号がずれうる: 一部だけを点検した後のため、GitHub のリンクの行が今の内容と少しずれている場合があります。',
    findingsTitle: '指摘（{count} 件）',
    noneComplete:
      '指摘は見つかりませんでした。この点検が見る範囲は限られており、問題が無いことを保証するものではありません。',
    noneIncomplete:
      '見つかった指摘はありません。ただし、点検は完了していないので、問題なしとは言えません。',
    truncated: '指摘が多いため、先頭の {count} 件だけを表示しています。',
    location: '{path}:{line}',
    job: 'job {job}',
    step: 'step {step}',
    openGithub: 'GitHub でその行を開く',
    openGithubSr: ': {path}',
    fixTitle: '直し方',
    cliOnlyTitle: 'CLI でだけ検査する規則',
    cliOnly:
      '{rules} は、サーバーでは検査しません（シークレットの名前を保存せず、.npmrc を読まないため）。CLI の ceviora-workflows でだけ検査します。指摘が無くても、この 2 つの規則は検査していません。',
  },
};

const en: typeof ja = {
  title: 'Projects',
  back: 'Projects',
  create: 'Create',
  loadingProjects: 'Loading projects',
  loadingProject: 'Loading project',
  emptyTitle: 'No projects yet',
  emptyBody:
    'A project corresponds to one repository whose dependencies you want to check. CI matches its lockfile against Ceviora and stops the build if it contains a package version known to be compromised.',
  emptyNoPermission: 'Only a team Owner or Admin can create a project.',
  emptyGithub:
    'Connect GitHub and pick repositories. A project is made for each, and its lockfile is matched. No CI setup is needed.',
  emptyGithubLink: 'Connect GitHub',
  emptyCliAlt:
    'If you would rather not give Ceviora read access to your repositories, match from CI with the CLI.',
  githubBound:
    'This project is synced from a GitHub connection ({repo}). No CI setup is needed.',
  githubBoundLink: 'Open GitHub integration',
  coverageLabel: 'Check status',
  coverage: {
    lastChecked: 'Last checked: {time}',
    state: {
      partial: 'Some dependencies are not checked',
      unmatched: 'Re-matching of new advisories is off',
      outdated: 'The advisory data is out of date',
      waiting: 'Waiting for the next sync',
      never: 'No check on record',
      stale: 'Last checked more than 30 days ago',
      stopped: 'GitHub sync has stopped',
      unread: 'The lockfile could not be read',
    },
    hint: {
      partial:
        'There is a lockfile that Ceviora does not check, or the match stopped at its limit because of the number of dependencies. No finding here does not mean there is no problem.',
      unmatched:
        'Compromises and vulnerabilities published after the last check are not matched against this project. They are once the operator sets SUPPLY_CHAIN_REMATCH_ENABLED to true.',
      outdated:
        'The advisory data of this environment is old, or its first sync has not finished. What was published recently does not appear here. Ask the operator to check the OSV sync.',
      waiting:
        'The first sync since the repository was connected again has not finished. What is below is the result of the check before that.',
      never:
        'The dependencies have never been checked. No finding here does not mean there is no problem.',
      stale:
        'Newly published compromises and vulnerabilities are not matched against this project. Check it again (run CI, or sync from GitHub).',
      stopped:
        'The connection was removed on GitHub, or syncing is turned off. What follows is for the lockfile that was read last; dependencies changed since then are not reflected.',
      unread:
        'The last sync could not match a lockfile. What follows is the result of an earlier check.',
    },
    githubLink: 'See the state in GitHub integration',
    stopped: {
      removed: {
        state: 'The app was removed on GitHub',
        body: 'The Ceviora app was removed from {account} on GitHub, so this project is not synced.',
        keep: 'To keep watching it: someone who manages {account} on GitHub installs the app again and includes this repository. The same team gets this project and its records back.',
        leave: 'If you no longer need it: you do not have to delete it.',
        link: 'Install the app again in GitHub integration',
      },
      suspended: {
        state: 'The app is suspended on GitHub',
        body: 'The Ceviora app is suspended for {account} on GitHub, so this project is not synced.',
        keep: 'To keep watching it: someone who manages {account} on GitHub unsuspends the app. The sync resumes if it is on in GitHub integration.',
        leave:
          'If you no longer need it: delete this project under the Settings tab below. It is not deleted by itself.',
        link: 'Open the connection in GitHub integration',
      },
      dropped: {
        state: 'The repository is no longer selected on GitHub',
        body: 'This repository was taken out of the app’s selection, or was deleted or moved, so it is not synced.',
        keep: 'To keep watching it: someone who manages {account} on GitHub adds this repository to the app’s selection again. If the app is suspended, it has to be unsuspended too.',
        leave: 'If you no longer need it: you do not have to delete it.',
        link: 'Check the selected repositories in GitHub integration',
      },
      off: {
        state: 'The sync is switched off',
        body: 'The sync of this repository is switched off on the GitHub integration screen of Ceviora.',
        keep: 'To keep watching it: switch it on there.',
        leave:
          'If you no longer need it: delete this project under the Settings tab below. It is not deleted by itself.',
        link: 'Switch it on in GitHub integration',
      },
    },
    stoppedLastRead:
      'The findings below are from the lockfile that was read last ({time}). Later changes are not reflected.',
    stoppedMalicious:
      'If a compromised version is listed below, the secrets of that environment have to be revoked even if you stop watching.',
    stoppedViewer:
      'What is done in Ceviora takes an owner or an admin of the team.',
    deletesAfter: 'This project is deleted on or after {date}',
  },
  tokenBoundToGithub:
    'This project is tied to a GitHub connection, so a CI token cannot be issued for it.',

  copy: 'Copy',
  copied: 'Copied',
  copiedAnnounce: 'Copied to the clipboard',
  copyFailedAnnounce: 'Could not copy. Please select the text manually',
  copyFailed: 'Could not copy',

  notFoundTitle: 'Not found',
  notFoundBody: 'This project does not exist or cannot be shown.',
  detailHeading: 'Project',
  detailTitle: 'Project details',
  tabsLabel: 'Project settings',
  skipToTabs: 'Skip the findings to setup, tokens and settings',
  skipToSetup: 'Skip the findings to setup',
  tabSetup: 'Setup',
  tabTokens: 'Tokens',
  tabSettings: 'Settings',
  roles: {
    OWNER: 'Owner',
    ADMIN: 'Admin',
    MEMBER: 'Member',
    VIEWER: 'Viewer',
  },

  createTitle: 'Create a project',
  fieldTeam: 'Team',
  fieldName: 'Project name',
  fieldSlug: 'Slug',
  selectPlaceholder: 'Select',
  slugHint:
    'Unique within the team. Lowercase letters, digits and hyphens (e.g. web-app).',
  creating: 'Creating…',
  cancel: 'Cancel',
  slugTaken:
    'Another project in this team already uses this slug. Please choose a different one',
  createNotAllowed: 'You cannot create a project in this team',
  checkInput: 'Please check your input',
  tooMany: 'Too many requests. Please wait a while and try again',
  createFailed:
    'Could not create the project. Please wait a moment and try again',

  errTeam: 'Select a team',
  errNameRequired: 'Enter a project name',
  errNameMax: 'The project name must be at most {max} characters',
  errSlugRequired: 'Enter a slug',
  errSlugMax: 'The slug must be at most {max} characters',
  errSlugFormat:
    'The slug may contain only lowercase letters, digits and hyphens, and cannot start or end with a hyphen (e.g. web-app)',
  errTokenNameRequired: 'Enter a name for the token',
  errTokenNameMax: 'The name must be at most {max} characters',
  errDays: 'Enter a whole number from {min} to {max}',

  deleteTitle: 'Delete project',
  deleteWarn:
    'Deleting this project revokes every token issued for it, and CI that uses this project can no longer run its check. Its findings and the history of the responses can be removed after 30 days. This cannot be undone.',
  deleteConfirmLabel: 'To confirm, type the project name "{name}"',
  deleteHint: 'The delete button stays disabled until the name matches.',
  deleteNotFound:
    'This project was not found (it may already be deleted, or you may not have permission to delete it)',
  deleteFailed:
    'Could not delete the project. Please wait a moment and try again',
  deleting: 'Deleting…',
  deleteButton: 'Delete this project',
  deletedNotice: 'Deleted the project "{name}".',

  setupIntro:
    'In CI, the lockfile (<code>pnpm-lock.yaml</code>, <code>package-lock.json</code> or <code>yarn.lock</code> for npm, <code>uv.lock</code> or <code>poetry.lock</code> for Python, <code>Cargo.lock</code> for Rust) is matched against Ceviora, and the job fails if it contains a package version known to be compromised. What is sent is the names and versions of packages from the public registry, whether each is a direct dependency, which direct ones it comes from, and the branch name, the commit and the like, never the lockfile itself. With pnpm and yarn 3 and 4, internal packages are recognized by the registry settings (<code>.npmrc</code>, <code>.yarnrc.yml</code>), and one that is not covered there is sent by name and version: name such a scope with <code>--exclude-scope</code>, and see what would be sent with <code>--dry-run</code>.',
  setupStepManager: 'Issue a token on the "{tab}" tab.',
  setupStepMember:
    'Ask a team Owner or Admin to issue a token for this project.',
  setupStepSecret:
    'In your GitHub repository, go to Settings > Secrets and variables > Actions. Register the token value as a <strong>secret</strong> named <code>CEVIORA_TOKEN</code>, and the URL (https) of this Ceviora as a variable named <code>CEVIORA_URL</code>.',
  setupStepWorkflow: 'Add the step below to your workflow.',
  setupWorkflowTitle: 'GitHub Actions',
  setupWorkflowCode: 'Workflow step (YAML)',
  setupCopyWorkflow: 'Copy workflow',
  setupNoteRef:
    'The ref and the commit are taken from <code>GITHUB_REF_NAME</code> / <code>GITHUB_SHA</code> in GitHub Actions.',
  setupNoteExit:
    'The exit code is 0 for a pass, 1 when a compromised version is found, and 2 when the check could not be made. When it cannot be made (Ceviora is unreachable, or the data is stale), the job fails by default.',
  setupNoteFlags:
    'Add <code>--fail-on-vulnerable</code> to fail on known vulnerabilities too, or <code>--dry-run</code> to only check what would be sent.',
  setupNoteTrigger:
    'Do not run this job on <code>pull_request_target</code> (especially if it checks out the head of the PR). Run on <code>pull_request</code> and fork PRs do not receive the secret.',
  setupNoteCli:
    "<strong>Do not keep the CLI in your own repository.</strong> If it runs from a place a PR can change, the author of the PR can read the token. The example above fetches Ceviora's distribution repository pinned to a commit SHA.",
  setupNotePlaceholders:
    '<code><40-char-sha></code> is a placeholder. Review the commit you want to use and put its full 40-character SHA there. Take the SHA from the history of main or the releases page of that repository, never from somewhere else: a commit that exists only in a fork can be fetched too. Do not use a tag or a branch name: what it points to can change later. If you run a modified Ceviora, replace <code>ceviora/ceviora</code> with the repository it comes from.',

  issueTitle: 'Issue a token',
  fieldTokenName: 'Name',
  tokenNamePlaceholder: 'e.g. github-actions',
  fieldDays: 'Validity (days)',
  daysHint: '{min} to {max} days',
  activeLimitHint:
    'You can have at most 2 active tokens (2 only while you rotate them).',
  issuanceDisabled:
    'Token issuance is disabled in this environment (until an administrator enables it)',
  tooManyActive:
    'You can have at most 2 active tokens. Revoke an old one first',
  issueNotFound: 'A token cannot be issued for this project (not found)',
  issueFailed: 'Could not issue the token. Please wait a moment and try again',
  issue: 'Issue',
  issuing: 'Issuing…',
  issuedListTitle: 'Issued tokens',
  loadingTokens: 'Loading tokens',
  tokensEmpty: 'No tokens yet.',
  revokeAria: 'Revoke {name}',
  revoke: 'Revoke',
  fieldExpires: 'Expires',
  fieldLastUsed: 'Last used',
  neverUsed: 'Never used',
  issuerLeft:
    'The person who issued this token has left the team. Check whether the token is still needed.',
  status: {
    active: 'Active',
    revoked: 'Revoked',
    expired: 'Expired',
  },
  issuedTitle: 'Token issued',
  issuedOnce:
    'It cannot be shown again once you close this dialog. Copy it now and store it as a secret in your CI.',
  issuedSecretLabel: 'Token for {name}',
  copyToken: 'Copy token',
  close: 'Close',
  revokeTitle: 'Revoke this token?',
  revokeBody:
    'This revokes "{name}" ({prefix}). CI that uses this token can no longer run its check right away. This cannot be undone.',
  revokeNow: 'Revoke',
  revoking: 'Revoking…',
  revokeNotFound: 'This token was not found',
  revokeFailed:
    'Could not revoke the token. Please wait a moment and try again',
  findings: {
    title: 'Findings',
    loading: 'Loading the findings',
    failed: 'Could not load the findings.',
    retry: 'Load again',
    empty: 'No findings that need action are recorded for this project.',
    count: '{malicious} compromised, {vulnerable} vulnerable',
    countLastRead:
      'In the lockfile that was read last: {malicious} compromised, {vulnerable} vulnerable',
    emptyLastRead:
      'No finding is recorded. The project is not fully checked, so this does not mean there is no problem.',
  },
  dependencies: {
    title: 'Checked dependencies',
    titleCount: 'Checked dependencies ({count})',
    titleLastRead: 'Dependencies read last',
    titleCountLastRead: 'Dependencies read last ({count})',
    listLabel: 'List of dependencies',
    filterLabel: 'Dependencies to show',
    filter: {
      all: 'All',
      direct: 'Direct',
      transitive: 'Transitive',
      unknown: 'Not known',
    },
    filterCount: '{kind} ({count})',
    filtered: '{kind}: {count}',
    emptyFiltered: 'There is no dependency of this kind.',
    loading: 'Loading the dependencies',
    failed: 'Could not load the dependencies.',
    retry: 'Load again',
    never:
      'No lockfile was read yet. The dependencies that are checked are listed here after that.',
    source: '{file} ({ref}): {count}. Last read {time}',
    hint: 'Packages read as ones of the public registry are compared with known compromises and vulnerabilities. Local packages, those taken straight from git, and those known to come from a private registry are not included. The lockfiles of pnpm and of yarn 3 and 4 do not say where a package comes from, so your internal packages can appear. The lockfiles of other branches are not listed here.',
    hintLastRead:
      'The project is not fully checked, so a package without a mark is not one without a problem. Packages read as ones of the public registry are listed: local packages, those taken straight from git, and those known to come from a private registry are not included. With pnpm and yarn 3 and 4, your internal packages can appear.',
    empty: 'This lockfile has no package of a public registry.',
    malicious: 'Compromised version',
    vulnerable: 'Vulnerable version',
    direct: 'direct',
    transitive: 'transitive',
    via: 'transitive, via {names}',
    viaMore: 'transitive, via {names} and others',
    viaUnchecked: 'transitive, only via dependencies that are not checked',
    separator: ', ',
    directUnknown:
      'This lockfile does not tell which packages are direct dependencies.',
    loadMore: 'Show more ({shown} of {total} shown)',
    loadingMore: 'Loading',
    moreFailed: 'Could not load more. Please try again.',
    loadedMore: '{count} more loaded',
  },
  history: {
    title: 'Dependency response history',
    hint: 'Resolved means the version is no longer in the lockfile that was read, or the advisory no longer applies.',
    loading: 'Loading the history',
    failed: 'Could not load the history.',
    retry: 'Load again',
    empty: 'No resolved findings are recorded.',
    malicious: 'Compromised version',
    vulnerable: 'Vulnerable version',
    detected: 'Detected {date}',
    firstSeen: 'First detected {date}',
    resolved: 'Resolved {date}',
    autoResolved: 'Resolved automatically',
    recurred: 'Came back afterwards',
    recurredUnconfirmed: 'Came back without being confirmed',
    confirmedBy: 'Confirmed by {who} ({date})',
    confirmedUnlinked:
      'Confirmed on {date} (this history no longer records who confirmed it)',
    nameless: 'a member without a name',
    deletedUser: 'a deleted user',
    former: '{who} (former member)',
    advisories: 'Advisories: {count}',
    advisoriesCut: 'Advisories: {count} (the first {shown} are listed)',
    withdrawn: 'withdrawn',
    loadMore: 'Show more',
    loadingMore: 'Loading',
    moreFailed: 'Could not load more. Please try again.',
    loadedMore: '{count} more loaded',
  },
  workflow: {
    title: 'Workflow check',
    loading: 'Loading the workflow check',
    failed: 'Could not load the workflow check.',
    retry: 'Load again',
    stopped: 'Check stopped',
    stoppedHint:
      'The workflow check is stopped in this environment. No findings are shown. Nothing is being checked, so this does not mean there is no problem.',
    notEnabled: 'The workflow check is not turned on',
    notEnabledHint:
      'A team owner or admin can turn it on on the GitHub integration screen. Nothing is checked until then.',
    openGithubSettings: 'Open the GitHub integration screen',
    repositoryOff:
      'This repository is not being synced, so it is not checked. See the guidance at the top of this page for how to resume.',
    installationSuspended:
      'The installation is suspended on GitHub, so the check is paused.',
    installationRemoved:
      'The installation was removed on GitHub, so the check is stopped. What follows is the last result.',
    statusLabel: 'State of the check',
    lastScan: 'Last checked: {date}',
    shift:
      'Line numbers may have moved: the last check read only some of the files, so the line the GitHub link points to can differ a little from the current content.',
    findingsTitle: 'Findings ({count})',
    noneComplete:
      'No findings were found. What this check looks at is limited, so this does not guarantee that nothing is wrong.',
    noneIncomplete:
      'No findings were found, but the check is not complete, so this is not “no problem”.',
    truncated: 'There are many findings, so only the first {count} are shown.',
    location: '{path}:{line}',
    job: 'job {job}',
    step: 'step {step}',
    openGithub: 'Open the line on GitHub',
    openGithubSr: ': {path}',
    fixTitle: 'How to fix',
    cliOnlyTitle: 'Rules checked only by the CLI',
    cliOnly:
      '{rules} are not checked on the server (it keeps no secret names and does not read .npmrc). Only the CLI, ceviora-workflows, checks them. Even with no findings, these two rules have not been checked.',
  },
};

const projects = { ja, en };
export default projects;
