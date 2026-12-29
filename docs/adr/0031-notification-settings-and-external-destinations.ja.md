[English](./0031-notification-settings-and-external-destinations.md) | 日本語

# ADR-0031: 実際に効く通知の設定と、外部の宛先（Slack・Webhook）

- 状態: **提案**（2026-12-04）。段階 1（PR-A: 設定画面の約束・テスト送信・メッセージの形）は、この ADR を足す変更で実装する。段階 2（PR-B: outbox を経由して Slack・Webhook へ実際の通知を送る）は `feature/external-notify-outbox`（2026-12-05）で実装し、`EXTERNAL_NOTIFY_ENABLED` で既定は off。旧い通知のコードの整理は PR-C として後に続く。
- 関連: ADR-0023（柱 1、依存の照合）、ADR-0024（柱 2、ベンダーの事案、メールの宛先の規則）、ADR-0026（GitHub App）

## 背景

通知の設定画面は、製品が実際にやることより多くを約束していた。確定したベンダーの事案や malicious の照合のメールを止められないメールのスイッチ。何も読まない「宛先のアドレス」とダイジェスト。テスト送信のボタンだけが使う Slack と Webhook の宛先。行が無い人には画面がメールを「オフ」と見せながら、その人にメールを送っていた。テスト送信が失敗すると素の 500 が返り、テストのメールは別のメール送信の実装が作り、今は無い画面へのリンクを持つ HTML だった。

この ADR が置く規則は、画面にある設定はすべて効くこと、効かせられない設定は画面から外すこと。製品がまだやらないことは、画面にそう書く。

## 決定

### 1. 効く設定（段階 1）

- メールのオン・オフ: 確定したベンダーの事案（ADR-0024）と malicious の照合（ADR-0023）のメールは、保存されたメールの行が `isEnabled = false` の人には送らない。行が無い人は「オン」。設定は事案ごと・束ごとに 1 回だけ読む（`app/lib/notifications/delivery-preferences.ts`）。読めないときはメールを送る。これはセキュリティの通知で、読み取りの失敗で止めてはならないため。不審な送信のメールは設定にかかわらず送る（ADR-0023 のこの判断は変えない）。画面にもそう書く。アプリ内の通知はメールのスイッチの影響を受けない。
- 行が無い人のメールの既定は、画面でも `GET /api/notifications/preferences` でも「オン」。Slack と Webhook は「オフ」のまま。
- 画面から外すもの: メールの別のアドレス（確認の仕組みが無く、誰も確かめていないアドレスにメールを送る手段になるため）とダイジェスト（読む job が無い）。メールの欄はスイッチだけを送る。保存済みのメールの行の `settings` はそのまま残り、その key（`email`・`digestEnabled`・`digestFrequency`）は、後の整理で schema・既定の設定・伏せ字の処理から外した。
- 効かせず、画面にも出さないもの: `severityFilter` と `schedule`。保存された値は無視する（通知が多い側に倒れる）。
- この段階で触らないもの: Slack の `channel`・`username`・`iconEmoji` の欄。送っておらず、Incoming Webhook は無視する。PR-C で外す。
- SMS とアプリ内は設定を持たない: SMS は送らず、アプリ内の設定を読むものも無い。両方の schema（とメールの schema）は空の object だけを受け付け（`phoneNumber` などのキーを送ると 400）、片付けの script（`notifications:legacy-settings-cleanup`）が、保存済みのメール・SMS・アプリ内のすべての行の `settings` を空にし、旧版が電話番号を書いた `notification_logs` の SMS の行を消す。

### 2. テスト送信は失敗の理由を返す

失敗したテストは、閉じた語彙のコードで答える。相手の側の文面や、error の文面は返さない。

| 状態       | HTTP status | コード                                                                                                                                                     |
| ---------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本人の設定 | 400         | CHANNEL_NOT_ENABLED、DESTINATION_MISSING、CHANNEL_NOT_SUPPORTED（SMS、IN_APP）、WEBHOOK_URL_IS_SLACK、TEST_EMAIL_NOT_VERIFIED、TEST_EMAIL_OWN_ADDRESS_ONLY |
| 宛先       | 422         | DESTINATION_NOT_ALLOWED、DESTINATION_REJECTED、DESTINATION_RATE_LIMITED、DESTINATION_UNAVAILABLE                                                           |
| それ以外   | 500         | なし（固定の文）                                                                                                                                           |

- 宛先の側の失敗を 422 にするのは、自分のエラー（エラー率の目標）に数えないため。
- DESTINATION_NOT_ALLOWED は、アドレスを拒否した理由を言わない。名前から内部のネットワークを探れないようにするため。相手の status と本文は返さない。`notification_logs.errorMessage` にはコードだけを書く。
- `classifySendFailure`（`app/lib/notifications/send-failure.ts`）は channel が投げたものを読むだけで、変えない。`UnsafeOutboundUrlError` や Slack のライブラリの error を調べる呼び出し側は、そのまま動く。
- Slack の Incoming Webhook の host の URL を Webhook に登録することは、保存のときに拒否し（WEBHOOK_URL_IS_SLACK）、送るときにも拒否する。Webhook の body は Slack が受け付ける形ではなく、必ず失敗するため。画面は Slack の欄に登録するよう案内する。外向きの URL の安全の境界（`lib/security/outbound-url.ts`）は変えない。
- テストのメールは、実際のメールと同じ送信の実装を通り、確認済みのアカウントのアドレスにだけ送る。

### 3. メッセージの中身

`app/lib/notifications/outbound-message.ts` の純関数。

- 言葉は、アプリ内の通知の題名と本文（秘密・hash・メールアドレスを含まない形で作られている）。ほかは足さない。メールアドレス・氏名・user id は入れない。`data` は id だけ（team・project・事案）。
- Slack: 最上位の `text` は題名で、`&`・`<`・`>` を escape し、150 字まで。payload は `mrkdwn: false` を持ち、mrkdwn として読まれない。header と section は `plain_text`（150 と 2900 code point。切ったときは省略記号。空のときは固定の文）。外から来た文字列は mrkdwn に入れない（ADR-0024 の「mrkdwn を使わない」を、より厳しい「Ceviora が作るリンクだけ mrkdwn」に置き換える）。リンク `<url|Open in Ceviora>` は、アプリの origin が検証を通り（`validatedAppBaseUrl`。招待のリンクがすでに使う検査）、path が `isSafeNotificationLink` を通り、URL に `|`・`<`・`>`・空白が無いときだけ付ける。ボタンは使わない。Incoming Webhook には interactivity が無いため。
- Webhook の version 1: JSON の body は `schema`（`ceviora.notification.v1`）・`id`・`type`・`severity`・`title`・`text`（8000 code point まで）・`url`（または null）・`createdAt`・`data`。header は `User-Agent: Ceviora-Notify/1` と `X-Ceviora-Delivery: <id>`。テスト送信だけが使っていた以前の body を置き換える。
- メールのリンク（ベンダーの事案・照合・不審な送信）も同じ検証済みの origin を使う。未設定、または https の素の origin でないときは、メールに URL を入れず（場所は言葉で書き、API の path は origin なしで書く）、メールは送り、設定の誤りはプロセスで 1 回だけログに出す。アプリ内通知の path は変えない。
- この版に署名は付けない。URL が秘密という扱い。宛先ごとの署名の秘密（発行・一度だけ表示・入れ替え）は段階 2 以降の作業で、2026-12-31 に見直す。

### 4. Slack・Webhook への実際の通知（段階 2、PR-B）

- 宛先: 事案の team の、有効な OWNER と ADMIN が保存した、有効な Slack と Webhook の設定（メールと同じ人）。MEMBER の設定は使わない。送る事案は、すでにアプリ内の通知を作るもの。設定は user ごとのままで、この ADR ではチーム単位の宛先は作らない。
- 直接呼ばずに outbox を使う: 本人が入れた宛先への送信は、遅いことも、何日も失敗することもある。ベンダーの配送は全体の lock の中の直列のループで、照合の配送は project の lock の中で動くので、遅い宛先がどちらも握ってはならず、失敗する宛先が事案を未配送のままにしてはならない。決定的な id を持つ `notification_logs` の行が outbox になる（id は事案の key・channel・正規化した URL から作る。同じ URL を 2 人の管理者が保存しても送信は 1 回で、再実行しても増えない）。行には伏せた宛先・題名・strict な version 1 の body を入れ、URL は送るときに設定から読み直す。行にも job にも URL は入れない。
- 新しいキューと worker が行を送る（concurrency 4、timeout 10 秒、指数 back-off で 6 回）。60 秒ごとの sweep が、24 時間を過ぎた行を期限切れ（FAILED）にし、PENDING の行の job を 200 行ずつ、1 回に `EXTERNAL_NOTIFY_SWEEP_MAX` 行（既定 10,000）まで足し直す。一時的な失敗（429・408・5xx・網）は再試行し、それ以外の 4xx・拒否されたアドレス・Slack の host の Webhook は 1 回で失敗にする。既存の配送の経路は、必須の送信の後・完了の印の前に行を足すだけで、キューを待たない。保証は at-least-once。
- flag（`EXTERNAL_NOTIFY_ENABLED`、既定 off）で有効にする。schema は変えない。
- 段階 2 で受け入れる代償: 送るときの権限の再確認をしない（行を足す時点で判定するので、管理者でなくなった直後の人にも、約 15 分、最長 24 時間は届きうる）。チーム単位の宛先を持たない（複数 team の管理者には全 team の通知が 1 か所に届く）。署名が無い。恒久的な失敗は、画面の仕様が決まるまで worker のログでしか見えない（counter `ceviora_external_notify_total` は scrape されない worker の中で増える。`/api/metrics` が DB から読んで出すのは PENDING の行の数と最古の経過秒だけ。FAILED と EXPIRED の行を同じく DB から読む gauge と alert は、本番で flag を on にする前に要る）。同じ URL を保存した複数の管理者は、最初の設定に結び付いた 1 行を共有するので、送る前にその管理者が設定を切る・変えると、ほかの管理者にも届かない。同時に送る 4 本はすべての宛先で共有する（宛先ごとの上限は無い）。配送は at least once なので、受け取ったが応答を読めなかった宛先には、同じものが再び届くことがある。

## 結果

- メールをオフで保存した人は、画面が既定をオフと見せていた間に意図せず保存した場合も含め、段階 1 の deploy からその 2 種類のメールが届かなくなる。deploy の前に、channel が EMAIL で `isEnabled` が false の行の件数を数える。
- テスト送信の応答は、上の場合に 500 から 400 または 422 + コードに変わる。利用者は設定画面だけ。
- アプリの origin が https の素の origin として有効でない環境（`APP_URL` が未設定、または素でない）では、メールからリンクが消える。メールは場所を言葉で書き、設定の誤りはプロセスで 1 回だけログに出す。
- ある team の OWNER と ADMIN の全員がメールをオフにした場合、malicious の照合はその team にアプリ内だけで届く（段階 2 を有効にすれば Slack にも）。
- 段階 1 の rollback は revert。段階 2 は flag で止める。

## 検討した代替案

- 既存の 3 つの配送の経路から Slack と Webhook を直接呼ぶ: 遅い宛先がベンダーの全体の lock と project の lock を握り、恒久的に失敗する宛先が事案を寿命のあいだ未配送のままにする。
- 既存の必須の通知のキューを共有する: 任意の宛先と試行の枠と dead-letter queue を共有し、rollback で未知の job 名がそこで失敗し続ける。
- メールを必須のままにしてスイッチを消す: 画面は正直になるが、製品が与えられる選択肢を本人から取り上げる。
- OWNER と ADMIN だけでなく MEMBER にも送る: 各 member が事案の情報を team の外へ持ち出す口を持つ。
- Webhook に保存された Slack の URL を警告にとどめる: 必ず失敗する設定なので、保存できるべきではない。
- ダイジェスト・別のアドレス・`severityFilter` を今実装する: 仕様が未定義で、別のアドレスは確認の流れが要る。
