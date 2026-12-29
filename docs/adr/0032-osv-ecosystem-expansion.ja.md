[English](./0032-osv-ecosystem-expansion.md) | 日本語

# ADR-0032: OSV のデータの対象を PyPI から広げる

- 状態: 採用（2026-12-04。波 0 は #372 と #373 で merge 済み）。同期の PR（波 1 の PR-2）が `osv_advisory_ecosystems` を書き、読む（登録簿・対応表の行・backfill・`OSV_SYNC_ECOSYSTEMS`・時間の予算・`resync --ecosystem`）。照合・契約・ecosystem ごとの鮮度（PR-3）で、PyPI の要求（`uv-lock` / `poetry-lock`）を受け付けて照合する。PR-4a で、CLI が PyPI の range の理由・応答の上限の key・拒否のサーバーの理由を読む。その lockfile を読む CLI（PR-4b）は 6 に書く。
- 関連: ADR-0023（柱 1。§1 と §3 の「最初の ecosystem は npm」「SEMVER だけ」から、ここを参照する）、柱 1 の tracked の PTL-8（鮮度を ecosystem ごとに）と PTL-10（ecosystem で絞らない保存）

## 背景

ADR-0023 は npm だけの OSV を複製する。2026-12-04 の OSV の `modified_id.csv` の悪意のあるパッケージ（`MAL-`）の件数は、npm 225,381、PyPI 12,151、RubyGems 4,356、NuGet 786、crates.io 26、Go 21、Maven 2、Packagist 1。PyPI の 200 件の標本では、`MAL-` の 90 件のうち 61 件は版の一覧が無く、`introduced` が 0 の `ECOSYSTEM` の range だけ。脆弱性の 110 件のうち 106 件は版の一覧があり（平均 118 版）、一覧の 2% は正規形でない。npm と PyPI で共有される id は 54 件あり、どちらの経路でも同じ record が返る。

今のコードに 2 つ目の ecosystem を足すと、次が壊れる。

- 2 つの ecosystem の bucket に載る record は 1 行しか保存されないので、2 つ目の bucket の行が入らず、もう一方の同期に消されうる（id だけが key。PTL-10）。
- 保存済みの件数が全体なので、PyPI の索引が縮んだ索引に見えて拒否される。
- 同期と照合で ecosystem の名前の大小が違うので、全部品が clean になる。
- ecosystem の一覧が 2 か所にあり、メトリクスは知らない ecosystem を `npm` に落とす。
- 照合が `semver.valid` を使うので、PyPI の版のほとんどが「判定できない」になる。
- 鮮度（`dataSyncedAt`）が npm だけで読まれる（PTL-8、鮮度を ecosystem ごとに）。

## 決定

### 1. ecosystem の登録簿と、境界での正規化

- 対応する ecosystem をコードの 1 か所の登録簿で定義する。OSV の bucket 名、内部キー、名前と版の正規化、照合の方式を持つ。今ある 2 つの一覧は、これに置き換える。
- 内部キーは小文字（`npm`、`pypi`）。OSV の名前（`PyPI`）は、同期の境界で写す。CI の入力は内部キーだけを受け、それ以外の綴り（`PyPI` を含む）は 400 とする。パッケージ名（PyPI は PEP 503）と版（PEP 440 の正規形）は、保存と受信のときに正規化し、照合の中では行わない。
- 知らない ecosystem は境界で拒否する。`npm` に落とさない。

### 2. 対応表 `osv_advisory_ecosystems`

```prisma
model OsvAdvisoryEcosystem {
  ecosystem  String      @db.VarChar(64)
  advisoryId String      @db.VarChar(64)
  modified   DateTime
  advisory   OsvAdvisory @relation(fields: [advisoryId], references: [id], onDelete: Cascade)

  @@id([ecosystem, advisoryId])
  @@index([advisoryId])
  @@map("osv_advisory_ecosystems")
}
```

- 1 行は「この ecosystem の同期がこの advisory を持っていて、保存した写しの `modified` はこれ」を表す。ecosystem で絞るのは 2 つ: pending と保存済みの件数（この表）と、ranges / versions の置き換え（各表の `ecosystem` の列）。これで PTL-10（ecosystem で絞らない保存）を閉じる。
- 主キーを `ecosystem` から始めるのは、同期が 1 つの ecosystem の `(advisoryId, modified)` を全件読み、件数が同じ索引の前方一致の範囲になるため。小さい ecosystem の件数は index-only scan で、npm（表の 89%）はプランナーが Seq Scan を選び、26.5 万行で約 20 ms。`advisoryId` の索引は外部キーの Cascade 用で、advisory から引く削除の経路は無い（本番では advisory を消さない）。
- 追加だけの変更で、既存の表と列は変えない。埋め戻しは、どの ecosystem の run でも最初に、表が空のときだけ 1 文（`INSERT ... SELECT ... ON CONFLICT DO NOTHING`、23.5 万行で約 7 秒）で行い、2 リリース後に消す。ecosystem の違う run は同時に走りうるので、空の条件は INSERT の文そのものに入れ（`INSERT ... SELECT ... WHERE NOT EXISTS (SELECT 1 FROM osv_advisory_ecosystems) ON CONFLICT DO NOTHING`）、先に `LOCK TABLE ... IN SHARE ROW EXCLUSIVE MODE` を取る transaction の中で行う。確認と INSERT を別の文にするのでは足りない。transaction 単位の advisory lock は同期の書き込みを止めず、2 つの文の間に commit された PyPI の id が npm として入る。条件は「表が空のとき」で、「npm の行が無い」ではない。後者だと PyPI の id が npm として入り、縮んだ索引の判定で npm の同期が止まり続ける。
- schema の PR の rollback は、表を使わないままにし、2 リリースの猶予の後の別の PR で削除すること。行が入った後に model の無い schema で `db push` するときは、`--accept-data-loss` を付けない。
- 同期・照合の PR への約束: (a) advisory 側の版は、正規化できれば正規形で、できなければ原文のまま保存する。record も range も捨てない。照合は npm の既存の規則（`match.ts:71`「解釈できない境界は範囲外を証明できないので該当」）を PyPI にも当てる。(b) 対応表の行は、その ecosystem の ranges / versions の置き換えと同じ transaction で書く。置き換えはその ecosystem の行だけに限る。古い写しの判定は、対応表の `modified` で行う。(c) npm の保存済みの名前・版・digest・finding の key は変えない。

### 3. ecosystem ごとの照合

- npm は `SEMVER` の range と `semver` パッケージのまま。PyPI は `ECOSYSTEM` の range を PEP 440 の順序で比べる。`introduced` が 0 だけのものは、比較なしで該当とする。解釈できない版は「判定できない」で、CLI は fail-closed で失敗する。local の版（`+cu118`）は public の版として比べる。`packaging`・osv.dev の順序と違うのは local を持つ組だけである。local を持つのが入っている版か、`introduced` / `last_affected` の境界なら安全側で、そこでは受容する。`fixed` か `limit` の境界が local を持つと該当が非該当に変わるので、その境界は解釈できない境界と同じく扱い、該当とする。同じ版かどうかは、比較の 0 ではなく正規形の一致で決める。列挙された版（`versions`）が local を持たないときは、入っている版の public の部分と比べる（PEP 440 の `==` と同じ。`1.0+cu118` は列挙の `1.0` に一致する）。列挙された版が local を持つときは、完全な正規形で比べる。
- PEP 440 は新しい依存を足さず、リポジトリの中で実装する。pip が同梱する `packaging` を oracle にして作った fixture で検証する。
- 列挙された版のどれが入っている版を指すかは、登録簿の 1 つの規則（`listedNames`）で決め、候補のクエリと照合が同じ規則を読む。そのため、クエリが照合に要る行より少なく読むことはない。列挙された版は保存した文字で比べる。PEP 440 の `==` は release を 0 で埋めて比べるが、列挙の `1.0` は入っている `1.0.0` を指さない。どちらも PyPI の release の文字から来る（OSV は PyPI が公開する版を並べ、uv と Poetry は公開されたとおりに書く）ので、食い違うのは lockfile が release を別の綴りで書くときだけである。range は `1.0` と `1.0.0` を同じとして比べる。公開版の local build（`1.0+a`、`1.0+b`）はどれも列挙の `1.0` 1 行に指され、そのパッケージのすべての range と比べられるので、照合の仕事量はこうした変種の数に比例して増える。1 回の照合の上限は ADR-0023 §7 に置く。
- PyPI の range で該当した finding の理由は `ecosystem-range` とし、npm は `semver-range` のままにする。理由は保存せず、この値を知らない CLI は npm しか送らないので、契約の版は 1 のままである。
- サーバーは PyPI の部品を、sync が advisory を保存するのと同じ関数で境界で正規化する（PEP 503 の名前、PEP 440 の正規形の版、解釈できなければ送られた文字のまま）。重複をまとめるのはその後である。保存する集合・digest・finding・応答は正規化した形を持つので、再照合と finding を閉じる処理は同じ文字を比べる。保存した形がそれ自身の正規形でない版は「判定できない」とする。侵害の判定の対処の案内は、PyPI では npm ではなく PyPI の token を挙げる。

### 4. 1 project は 1 lockfile、1 ecosystem

- project は 1 つの ecosystem の部品だけを送る。混在した要求は 400 で拒否する。契約の版は 1 のまま（部品ごとに `ecosystem` がすでにある）。
- 鮮度は、送られた ecosystem で読む。npm の同期が古いことが、新しい PyPI の同期に隠れず、逆も同じ（PTL-8、鮮度を ecosystem ごとに）。
- ecosystem は lockfile の種類で決まる。`pnpm-lock`・`package-lock`・`yarn-lock` は npm、`uv-lock` と `poetry-lock` は PyPI、`cargo-lock` は crates.io である。種類と違う ecosystem の部品は 400 とし（混在した要求もこれに当たる）、部品の無い要求は、種類の ecosystem の鮮度を読む。
- ref は head の ecosystem を保つ。ref の head と違う ecosystem の lockfile の提出は、何も保存する前に 422 で拒否する（別の npm の lockfile は受け付ける）。それを head にすると、その ref の他方の ecosystem の open な finding がすべて resolve され、減ったことが不審な提出として通知され、最初の lockfile の次の提出で reopen して再び通知される。npm と Python を持つリポジトリは、2 つの project か、2 つの ref で送る。
- 拒否からの戻し方（ref の head を消す呼び出しは無い。消すと ref の finding が resolve され、減ったことが不審として通知されるため）: 別の lockfile は、別の project（推奨）か別の `--ref` で送る。送らなくなった ref は、retention の job が有効なとき（`SUPPLY_CHAIN_RETENTION_ENABLED=true`。既定は off。ADR-0023 §2）、7 日（PR の ref）か 30 日（それ以外）で消える。ただし project の最新の PR でない head は残る（PR の ref しか無い project も最新の head が残る）。その場合と job が off のときは、project を削除して作り直す。GitHub App を結び付けた project に、CLI から別の ecosystem の lockfile を送らない。CLI は拒否とともにサーバーの理由を表示する（PR-4a）。GitHub App は blob を取得する前に ref の head（その lockfile の種類）を読み、head の ecosystem の lockfile だけを取る（知らない種類は何にも一致しない）。残るものが無いときは `unsupported-lockfile` と理由 `ecosystem-mismatch` を記録し（ADR-0026 §11）、照合が投げた拒否（その間に head が動いた）も同じ結果にする。画面で理由を見せるのは、続きの PR（P5b）。
- 同期していない ecosystem（`OSV_SYNC_ECOSYSTEMS` に無いもの）には成功した run が無いので、その照合は `stale` で失敗する。web のプロセスはこの変数を読まず（worker の設定である）、提出は保存するので、後の同期の再照合がそれを拾う。GitHub App は、そうした ecosystem の lockfile を読まない（何とも照合されず、失敗する）。GitHub App の同期と OSV の同期は同じ worker で動き、`OSV_SYNC_ECOSYSTEMS` を共有する。worker は起動時に 1 度だけ読み（未設定・空・知っているものが無いときは `npm`）、App は `ecosystem-off` を記録する（ADR-0026 §11）。web のプロセスは、この用途では変数を読まず、保存された列を表示する。OSV の同期の管理画面だけは、ecosystem を並べるために読む。

### 5. 同期の対象と時間の予算

- 環境変数 `OSV_SYNC_ECOSYSTEMS` に、同期する ecosystem を並べる。既定は `npm`。設定するまで何も変わらない。この一覧は npm を置き換え、npm に足すのではない。`npm,pypi` で PyPI を足し、`pypi` だけだと npm の同期が止まる（worker が起動時に警告する）。
- 1 回の run の時間の予算は 20 分。届いた run はきれいに止まり、次の run が pending の続きを処理する。
- rollout の script に `resync --ecosystem <key>` を足す。対応表の行は残し、`modified` を epoch に動かすので、その ecosystem の advisory はすべて pending に戻る（行を消すと表が空になりえて、空の表は npm として backfill される）。追いつくまで（1 回の run は 25,000 件か 20 分までなので、npm では約 10 run）その ecosystem の run は成功せず、CI チェックは `SUPPLY_CHAIN_STALE_AFTER_MS` を過ぎると `stale` を返す。コマンドが見込みを出す。
- 戻し方: まず `OSV_SYNC_ECOSYSTEMS` から `pypi` を外す。コードの revert は、PyPI の advisory が 1 件も保存されていないあいだだけにする。この PR の前のコードは保存済みの件数を全 ecosystem で数えるので、PyPI を取り込んだ後では npm の索引を縮んだとみなして拒み、npm の CI チェックが stale になる。また、共有の id の PyPI の行を消す。revert して戻した後は `resync --ecosystem pypi --apply` を流す。
- 照合（PR-3）の戻し方: `OSV_SYNC_ECOSYSTEMS` から `pypi` を外し、PyPI のすべての run に `rematchedAt` が入るのを待ってから revert する。その前のコードは ECOSYSTEM の range を読まないので、revert の後に走る再照合は、range で開いた PyPI の finding を閉じる（npm と PyPI が共有する advisory の id は、npm の run でも再照合されうる）。戻した後は `resync --ecosystem pypi --apply` を流す。

### 6. CLI が `uv.lock` と `poetry.lock` を読む方法（PR-4b）

- `ceviora-check` は、名前が `uv.lock` か `poetry.lock` のファイルを TOML として読み、`lockfileKind: 'uv-lock'` か `'poetry-lock'` で PyPI の component を送る。既定の探索は `pnpm-lock.yaml`、`package-lock.json`、`uv.lock`、`poetry.lock` の順（その後ろに `Cargo.lock`、`yarn.lock` が続く。ADR-0033 の 3 節）。npm と Python の lockfile が両方あって `--lockfile` が無いときは、今までどおり npm を点検し、点検していない lockfile の名前を stderr に 1 行出す。
- TOML の reader は `cli/lib/lockfile.mjs` の中の厳格な部分集合である（CLI は `ceviora-check.mjs` と、それが import する `lib/` の module の写しで、依存なしに動くので、reader に専用の module は要らない）。受け付けた構文は TOML 1.0 と同じ意味に読み、生成器が書かない構文は推測せずに誤りにする: 複数行 string、`key = value` の dotted key、float、日時、10 進以外と `_` 入りの整数、表の再定義、重複した key、BOM、単独の CR、string の中の制御文字、surrogate の escape、深さ 16 を超える入れ子。1 パスの線形で、長さの決まらない入力に正規表現を当てず、エラーは行番号と固定の種類だけで、入力は引用しない。テストは `pip._vendor.tomli`（参照用の reader）と、記録した一連の文で突き合わせる: 受け付けたものは参照と同じに読む。
- uv: `version = 1` だけ（`revision` は問わない）。root は `[manifest].members`、無ければ source が `editable = "."` か `virtual = "."` のただ 1 つの package で、複数は誤り、0 個は `[manifest.dependency-groups]`（package でない workspace root に uv が書く表）に entry があるときだけ受け付ける。`direct` は root の dependencies・optional dependencies・dev dependencies と、その manifest の group が挙げる package（どちらも dev dependencies と同じに扱い、本番には数えない。lock に package の無い manifest の group の entry は、marker の有無によらず読み飛ばす（uv は marker や `tool.uv.environments` で外れるものを書かない。この entry が決めるのは `direct` だけで、送るものは変わらない）。`[[package]]` の依存は厳格なまま）、`dev` は root の dependencies と optional dependencies から辿れないもの。どちらもこの 1 ファイルだけから決める（サーバーが比べる digest に入るため）。
- poetry: `[metadata].lock-version` が 1.1・2.0・2.1 のものだけ。`pyproject.toml` は読まないので `direct` は常に false で、Poetry の project の Issue には、直接の依存かどうかは分からないと出る（ADR-0033 の 1 節）。`dev` は 1.1 と 2.0 が `category == "dev"`、2.1 が `main` を含まない `groups`。2.0 で dev が分かるのは `category` のある lock（Poetry 1.3・1.4 が書く）だけで、`category` の無い 2.0 の lock（その後の 1.x が書く）には dev の package が無く、すべて本番の依存として読む。python-poetry/poetry のリポジトリの tag 1.1.15（1.1）・1.5.1（2.0、Poetry 1.4.2 が書いたもの）・2.1.3（2.1）の `poetry.lock` で確かめた。package の数は TOML の parser と一致し、dev の数もファイルの中身と一致する。
- 送るのは、公開の index（`https://pypi.org/simple`。URL を正規化して比べる）か `--index-mirror`（繰り返し可。http(s)・認証情報なし）で宣言した index の package だけ。ほかの index は `privateRegistry`、path と directory は `local`、`git` と `url` は `git` と `tarball` に数える。source はちょうど 1 種類の key を持つ必要があり、`url` の source だけは uv が一緒に書く `subdirectory` を持てる。それ以外の key、種類が 0 個・2 個・知らないものは誤り。`uv.lock` の registry の package は、`sdist` と `wheels` が `https://files.pythonhosted.org`（宣言した mirror も可）にあり、package の名前で始まる（PEP 503 で比べ、続きは `-` と数字）ことを要る。npm の tarball が名前の package であることを要るのと同じで、違えば誤り。検査は、ファイル名の中の project 名と、ファイル名の版（wheel は次の `-` まで、sdist は拡張子の前の残り全体）の PEP 440 の公開部分を、lock の版と正規化して比べる。比べるのは epoch・release（先頭の 0 と末尾の 0 の部分を除く）・pre・post・dev。lock の版は lock を書いた者が選べるので、lock にだけ書いた接尾辞（`1!1.0.1`、`1.0.1.post1`）も誤り。local（`+cpu`）は、サーバーが公開部分で照合するので比べない。ファイルを列挙する package では、PEP 440 の版でない lock の版も誤り（ファイルの無い package は比べず、その版はサーバーに届いて「判定できない」になり、CLI は fail-closed で失敗する）。版に `-` を含む sdist（古い post の綴り `1.0-1` は名前の一部と区別できない）、URL を decode したファイル名に英数字と `._!+-` 以外の文字があるものも誤り。版の無い package は、前と同じく `invalid` に数える。`url` の source は、`files.pythonhosted.org` を指していても `tarball` に数えて送らない。index から解決したものではないので、名前と版が registry の package のものとは限らないため。
- 名前は、PEP 503 に正規化するより先に、書かれたままで PEP 508 の形を確かめる（小文字にすると U+212A が ASCII の `k` になるため）。形の違う版は `invalid` に数える。点検できるものが無く、skipped が有るときは、npm と同じく誤り。
- option の取り違えは誤り: Python の lockfile に `--registry-mirror` と `--exclude-scope`、npm の lockfile に `--index-mirror`。Python の lockfile では `.npmrc` を読まない。GitHub App は同じ parser を option なしで使い（`parseUvLock`・`parsePoetryLock`）、隔離したスレッド（192 MB・10 秒・npm と同じ byte の上限）で `uv.lock` と `poetry.lock` を読む。読むのは PyPI が同期されているときだけ。index mirror は宣言しないので、packages がすべて PyPI 以外の index から来る repository は照合できるものが無く、`unsupported-lockfile` になる。その場合は CLI の `--index-mirror` を使う。

### 7. crates.io

- 内部の key は `crates.io`: ほかの key と同じ規約（OSV の名前を小文字にしたもの）で、この値は応答と finding の key に現れる。同期は OSV の bucket `crates.io` を読む。`OSV_SYNC_ECOSYSTEMS=npm,crates.io` で有効にする（既定は `npm` のままで、設定するまで何も変わらない）。
- range（bucket 全体、2026-12-21）: 3,332 件、`SEMVER` の range 4,229 本、`ECOSYSTEM` の range 10 本。RUSTSEC 1,644 件（うち深刻度なしが 1,028 件）、GHSA 1,659 件、MAL 29 件（版の一覧だけのものがある）。版は npm と同じく `semver` パッケージで比べ、新しい依存も新しい版の算法も足さない。RustSec は最小の版を `introduced: 0.0.0-0`、GHSA は `0` と書き、どちらも「最初から」と読む。finding の理由は `semver-range` なので、契約の版は 1 のまま。
- この bucket の `ECOSYSTEM` の range 10 本は、GHSA が crate 自身の semver で書いたもので、`0.65` のような bound を持つ（russh: introduced `0`、fixed `0.65`）。照合はこの key では `SEMVER` だけを読むので、同期は、すべての bound が `0`、`X`、`X.Y`、完全で厳格な semver のどれかのとき、`SEMVER` の range として保存する。`X.Y.0` に補い（introduced の `0` は `0` のまま）、部分的な `last_affected` はその直後の `fixed` にする（`1.2` は fixed `1.3.0-0`、`1` は `2.0.0-0`。Cargo の `<=1.2` は `1.2.*` のすべてを含むため）。この方法で読めない range（`1.x` のような bound や、semver が持てない数）は、bound をそのままにして `SEMVER` として保存するので、読めない bound への照合の規則が働き、その版は該当として扱われる。数える（run の `unreadRanges` と log）ので、黙って落ちることはない。2 つの bound を持つ event（`fixed` と `last_affected` が同時）もこれに含まれ、変換しない。閉じる bound を 2 つ持つ event は、どの SEMVER の range でも何も閉じないので、range は開いたままで、その版は該当として扱われる。`unreadRanges` はそのような range を、どの ecosystem でもどの range の type でも 1 本につき 1 回数える。
- RustSec の informational な advisory: `affected[].database_specific.informational` は `unmaintained`、`unsound`、`notice`（bucket 全体、2026-12-21、withdrawn を含む: unmaintained 293、unsound 246、notice 7。withdrawn を除くと 272、245、7）。RustSec は `unmaintained` と `notice` の entry を `0.0.0-0` から影響ありと書くので、そのままだとその crate のすべての版が finding になり、unmaintained の crate には深刻度が無いので、`--fail-on` の build がすべて失敗する。そのため同期は `unmaintained` の entry を、range に何が書かれていても保存しない。`fixed` を持つ 15 件のうち 12 件は、それを `X.Y.Z-0`（RustSec の「最後の release の後は何も無い」で、修正版ではない）と書き、残り（例: ring の `fixed` 0.17.0、RUSTSEC-2025-0010）も脆弱性ではない。`notice` の entry は、開いているあいだだけ保存しない（`fixed` も `last_affected` の event も無く、版の一覧も無い）。修正のある `notice` は影響する版を示すので残す: bucket で 4 件、実際のバグ（RUSTSEC-2026-0591 secmem-proc、RUSTSEC-2026-0126 libcrux-ml-dsa、RUSTSEC-2024-0434 matrix-sdk-crypto、RUSTSEC-2020-0166 personnummer）。除いた entry は数える（`informationalEntries`）: bucket で 296 件（`unmaintained` 293 件と開いた `notice` 3 件）、withdrawn を除くと 275 件。`unsound` は残す: unsound な API を持つ版は脆弱性である。
- 名前: 小文字（ASCII だけ。U+212A は `k` にならない）にして `_` を `-` にして保存する（`serde_json` と `serde-json` は同じ名前）。保存の境界と CI の入力の境界の両方で行う。crates.io の規則（名前は ASCII の英数字・`-`・`_` で、先頭は英字、64 文字まで。大文字小文字と `-` / `_` だけが違う名前は両方は登録できない）に従う。2026-12-21 に Cargo Book（manifest の `name` の節。ASCII だけ、64 文字まで）と crates.io のソース（`crates_io_validation`: 先頭は ASCII の英字、残りは ASCII の英数字・`-`・`_`。`canon_crate_name` は小文字にして `-` と `_` を同じ名前として扱い、その値の一意の索引で強制している）で確かめた。crates.io は `_` に、Ceviora は `-` に寄せるが、照合の両側が Ceviora の形を使うので向きは影響しない。crate でない名前（GHSA の `bottlerocket/update-operator` はリポジトリの path）は、PyPI の照合できない名前と同じく、除いて数える。CI の入力は CLI が送る形（英字で始まり、英数字・`-`・`_`、64 文字まで。版は厳格な semver）を受け付け、2 つのパターンが CLI のものと等しいことを、CLI が Cargo.lock を扱うようになった時点から動くテストで保つ（CLI の source が `cargo-lock` を挙げるか、`CRATE_NAME` を定義したとき）。
- 列挙された版: build metadata 付きの版（`1.0.0+meta`）は、その版そのものと、bare な版でも指される。Cargo は比較で build metadata を無視するので、列挙の `1.0.0` は入っている `1.0.0+meta` を指す。悪意のある record は range が無く版の一覧だけのことが多く、これが該当するかを決める。
- lockfile の kind `cargo-lock` は crates.io。`cargo-lock` の要求にある npm・PyPI の component は 400、ほかの kind にある crate も 400（4）。ref は head の ecosystem を保つ（422）。同期していない ecosystem は `stale`。侵害の判定の対処の案内は、npm の token ではなく crates.io の API token と `Cargo.lock` を挙げる。
- 法務: RustSec advisory-db の record は既定で `database_specific.license` が `CC0-1.0`（帰属は要らない）だが、RustSec が GitHub Advisory Database から取り込んだ record はそこが `CC-BY-4.0` で、帰属が要る（`THIRD_PARTY_NOTICES.md` に両方を載せる）。crates.io の bucket には GHSA（CC BY 4.0、PyPI と同じ帰属）と MAL（Apache-2.0）の record もある。CI の照合の応答はそれらの summary を、下の法務と同じ帰属の規則で返す。不変条件: 帰属の行は record の出どころで条件分岐しない。summary を出すときは必ず添える。
- 戻し方: `OSV_SYNC_ECOSYSTEMS` から `crates.io` を外し、worker を再起動して、`osv-sync-crates.io` の schedule を消したという log を確かめ、crates.io のすべての run に `rematchedAt` が入るのを待ってから、コードを revert する。理由: (a) revert した worker は scheduler `osv-sync-crates.io` を知らず、消さない。(b) この変更の前のコードが、npm と crates.io が共有する advisory の id を再照合すると、crates.io の finding を閉じてしまう。戻した後は `resync --ecosystem crates.io --apply` を流す。
- 応答と finding の名前は Ceviora が保存する形（`serde-json`）で、crates.io の綴り（`serde_json`）ではない。CLI（P4）が finding を lockfile の綴りに戻す。
- Cargo の source の置換（CLI）: `replace-with` があると、lock は置換先の source の crate を crates.io の source として記録するので、内部の crate 名が送られてしまう。送る crate がある `Cargo.lock` では、CLI は lockfile のディレクトリと作業ディレクトリから root までの `.cargo/config.toml` と `.cargo/config`、`CARGO_HOME`（未設定なら `~/.cargo`）の `config.toml` と `config` に `replace-with` があるかを見る。見るのは key があるかだけで（コメント行を除いた文字列で。file は parse せず、値は読まず、表示もしない。unicode のエスケープで書いた key は拾わず、crates-io 以外の source の `replace-with` でも止まる。これは受容する）、通常の file でない、1 MiB を超える、読めない file があるときも止まる（exit 2）。`include` の key（行頭）がある設定も同じように止める。include された file は辿らず、安定版の Cargo は `include` で入った `replace-with` も適用するため。値は読まない。unicode のエスケープで書いた key（`include` や `replace-with` を `\u` で綴ったもの）は拾わない。拾う `include` の形は `include = ...`、`[[include]]`、key を引用符で囲んだ同じ形で、先頭の BOM は無視する。`--crates-io-mirror`（値なし。`Cargo.lock` だけ）は、置換先の source が crates.io の crate だけを同じ名前で持つ（mirror か `cargo vendor` の directory）ことを表し、名前を送り、file は開かない。見えないもの: 別の機械や job の `CARGO_HOME`、`cargo --config`、lockfile より下の設定、lock を作った場所にだけある設定。README は `--dry-run` で確かめるよう書く。環境変数は見ない（Cargo にはこの設定の環境変数が無い）。`[replace]` が置換する crates.io の entry（`replace` の key を持つ）は送らず、`skipped` の `replaced` に数える。置換先は自分の source で数える。finding は crate を lockfile の綴りで名指す（CLI が保存された名前から戻す）。
- GitHub App は、crates.io が同期されているとき `Cargo.lock` を読み（`parseCargoLock`、option なし、隔離したスレッド）、送るのは crates.io の部品だけ。その名前からヒントは作らない（App の同期のベンダーのヒントは npm の lockfile からだけ）。`.cargo/config` と `.cargo/config.toml` は取得しない（このために repository のほかのファイルも取らない）ので、CLI の置換の確認に当たるものは無い。Cargo が source を置き換えている場合、`Cargo.lock` が crates.io の crate として記録した置き換え先の crate 名（社内の crate を含む）が、crates.io の名前として照合されうる。これは ADR-0026 §10 の範囲（正規化した依存の一覧は社内の名前を含みうる）に入り、開示にもそう書く。照合するのは、`Cargo.lock` 自身が crates.io の 2 つの source のどちらかとして記録したものだけ。置換の確認が要る repository は CLI を使う。
- ecosystem を有効にした直後は、その ecosystem の最初の OSV の同期が終わる前に、App が lockfile をすぐ読む。そのあいだの照合は finding が 0 件になることがあり、同期の後の再照合が足す。この間の `ok` で finding が無い状態は、問題が無いという結果ではない。

## 段階

- 波 0: この ADR と schema（PR-1）、PyPI の名前と版の純粋関数。
- 波 1: 同期（PR-2）、照合・契約・鮮度（PR-3）、CLI（PR-4）。新しい理由・上限の key・拒否の理由を読む（PR-4a）と、`uv.lock` と `poetry.lock` を読む（PR-4b）。
- 波 2: dev で有効にして計測する。
- 波 3: GitHub App、`requirements.txt`（厳格）、画面。
- ecosystem の順: PyPI、次に crates.io（User の指示 2026-12-21。件数ではなく需要による）、次に RubyGems（判断は 2027-01-15 のまま）、以後は件数を取り直す。

## 容量

DB は約 +0.45 GB（`osv_affected_versions` が約 5.7 万行から約 180 万行へ）。新しい表は小さく、26.5 万行で heap 15 MB、索引 18〜32 MB（挿入の順による）だった。初回の同期は約 2 run。crates.io は約 3,300 件（多くても数十 MB。波 2 の計測で置き換える）。SLO は変えず、超えたら再相談する。

## 却下した案

- RubyGems・Go・Maven を先にする、全 ecosystem を一度に入れる。
- PEP 440 の library を足す。
- schema を変えない、または `osv_advisories` に ecosystem の列を足す（共有される id は 2 つの ecosystem を持つ）。
- 混在した ecosystem を 1 つの要求で送る。
- 照会ごとに OSV の API を呼ぶ（理由は ADR-0023 §1 と同じ）。
- `requirements.txt` から始める。
- 手順で表を埋める。
- worker の concurrency を 2 にして run の時間を隠す。

## 法務

PyPI Advisory Database と PSF の database は CC-BY 4.0 で、表示（帰属）が要る（`THIRD_PARTY_NOTICES.md` と、表示する summary）。法務の確認は同期の PR で行った（2026-12-07）。PyPI の bucket には PYSEC（PyPI Advisory Database）、GHSA（GitHub Advisory Database）、MAL（OpenSSF Malicious Packages、Apache-2.0）、OSV（OSS-Fuzz、CC BY 4.0）の記録があり、その日の時点で PSF の記録は無かった。帰属の表示は各情報源を並べ、それ以外は OSV.dev の情報源の一覧を参照させる。名前（PEP 503）と版（PEP 440）の正規化は事実の技術的な変更で、改変の表示は要らない。OSV の GCS の bucket は OSV が案内している配布の経路で、別の規約は示されていない。PR-3 から、CI の照合の応答（`/api/ci/check`）は PyPI の記録の summary と alias も返す。`summary` を表示する client は、帰属の行（`ADVISORY_ATTRIBUTION`）を添える（CLI は書く GitHub Issue に添える）。`THIRD_PARTY_NOTICES.md` は、summary を出す場所の 1 つとして応答を挙げる。同じ帰属の表示は、深刻度・CVSS のベクトル・そこから Ceviora が計算した基本値にも及ぶ（ADR-0023 §5）。受信箱・プロジェクトの findings・概要は、分かっている深刻度・ベクトル・点数を出すところに帰属の行を添え、点数には FIRST の帰属の一文と、ほかの計算機と 0.1 違いうるという注記を添える。

## 結果

- 本番で PyPI を有効にするのは User が決める（DB の容量がほぼ倍になる）。
- 同期の PR（波 1 の PR-2）から、同期が新しい表を書き、読む。それより前に保存した npm の advisory から表を埋める backfill は、2 リリース後に外す（tracked）。
