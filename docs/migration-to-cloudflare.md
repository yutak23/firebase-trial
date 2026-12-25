# Firebase → Cloudflare 移行計画

Firebase の一部機能が将来使えなくなる・有料前提になるリスクに備え、
**Cloud Functions まわりを中心に、影響の小さいところから順に** Cloudflare（無料枠）へ移す計画。

> 本書に記載した無料枠の数値・サービス仕様は計画時点の参考値。
> 各ステップの着手時に Cloudflare / Google の公式ドキュメントで必ず再確認すること。

---

## 0. 方針（決定事項）

| 論点         | 決定                                                                                                                                                                                                                       |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 認証         | **Firebase Authentication を残す**。Firestore・App Check も当面残す                                                                                                                                                        |
| 移行の進め方 | Cloud Functions の部分から、**影響の小さいところから1ステップずつ**。各ステップは単独でリリース・切り戻しできる単位にする                                                                                                  |
| BigQuery     | 拡張機能と BigQuery は削除する。ただしスプレッドシート「家計簿の可視化」（コネクテッドシートで BigQuery に接続）の代わりに、**家計簿の明細を後から一括で抽出し、カテゴリー × 月で集計できる仕組み**を用意する（ステップ0） |
| 移行時の停止 | 許容する（ただし本計画ではデータ移行が発生しないため、基本的に停止は不要）                                                                                                                                                 |
| Gemini       | **無料枠を使う**（入力データが品質改善に使われる規約を了承済み）                                                                                                                                                           |

**ゴール**: Blaze（従量課金）プランが必要な機能をすべて無くし、Firebase プロジェクトを無料の **Spark プラン**に戻す。
残る Firebase 機能（Auth / Firestore / App Check）はすべて Spark で使える。

---

## 1. 現状の棚卸し

| 機能                                                 | 用途                                                                                | 主な利用箇所                                             | 本計画での扱い                                      |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------- |
| Firebase Authentication                              | Google ログイン（FirebaseUI + compat API）                                          | `src/views/WelcomeView.vue`, `src/firebase/auth.js`      | 残す                                                |
| Cloud Firestore + ルール                             | 全データ保存と認可                                                                  | `src/service/*.js`, `src/views/*.vue`, `firestore.rules` | 残す（ルールは一部追加）                            |
| App Check（reCAPTCHA v3）                            | 関数の呼び出し元検証                                                                | `src/firebase/index.js`                                  | 残す（トークンを Cloudflare 側で検証）              |
| Cloud Functions `createGroupMemberUsers`             | グループ作成時に作成者を `member_users` に追加（Firestore トリガ）                  | `firebase-cloud-functions/index.js`                      | **削除**（ステップ2）                               |
| Cloud Functions `scanReceipt`                        | レシート解析（Gemini 呼び出し）                                                     | 同上, `src/service/receipt-service.js`                   | **Cloudflare へ移行**（ステップ3）                  |
| Cloud Functions `replyInvite`                        | 招待の承認（トランザクション）                                                      | 同上, `src/views/UserInviteView.vue`                     | **クライアント + ルールへ置き換え**（ステップ4）    |
| Cloud Functions `testQuery`                          | BigQuery の検証用                                                                   | 同上                                                     | **削除**（ステップ1）                               |
| Secret Manager                                       | `GEMINI_API_KEY`                                                                    | `scanReceipt`                                            | **削除**（Cloudflare の Secret へ）                 |
| Extensions `firestore-bigquery-export` ×5 + BigQuery | Firestore → BigQuery エクスポート（ここからスプレッドシートへ記録を書き出していた） | `extensions/*.env`, `firebase.json`                      | **抽出スクリプトに置き換えて削除**（ステップ0 → 1） |
| Google Analytics for Firebase                        | `getAnalytics()` の呼び出しのみ                                                     | `src/firebase/index.js`                                  | 残す（任意で削除。Spark でも使える）                |
| GitHub Actions + Workload Identity                   | functions のデプロイ                                                                | `.github/workflows/deploy.yaml`                          | ルールのデプロイ用に縮小（ステップ5）               |
| Hosting / アクセス制限                               | —                                                                                   | —                                                        | 移行済み（Cloudflare Pages / Access）               |

## 2. 移行後の構成

```mermaid
flowchart LR
  Browser[ブラウザ<br/>Vue 3 + Vuetify]
  subgraph Cloudflare
    Access[Access]
    Pages[Pages<br/>静的配信]
    PF[Pages Functions<br/>/api/*]
    AIGW[AI Gateway<br/>任意]
  end
  subgraph Firebase["Firebase（Spark プラン）"]
    Auth[Authentication]
    FS[(Firestore)]
    AC[App Check]
  end
  Gemini[Gemini API<br/>無料枠]

  Browser --> Access --> Pages
  Access --> PF
  Browser <--> Auth
  Browser <--> FS
  Browser <--> AC
  Browser -- "POST /api/receipts/scan<br/>ID トークン + App Check トークン" --> PF
  PF -. JWKS で検証 .-> Auth
  PF -. JWKS で検証 .-> AC
  PF --> AIGW --> Gemini
```

### API の置き場所: Pages Functions

Cloud Functions の代わりは、**既存の Cloudflare Pages プロジェクトの Pages Functions**（リポジトリ直下の `functions/` ディレクトリ）に置く。

- **同一オリジン**になるため、README にある CORS 対応・`allUsers` 付与の手順が不要になる
- Cloudflare Access の保護がそのまま `/api/*` にもかかる（別ドメインの Worker だと Access の設定が別途必要）
- Pages の Git 連携ビルドで `functions/` も自動でデプロイされるので、デプロイの仕組みを新設しなくてよい
- 実体は Workers なので、無料枠（10万リクエスト/日、CPU 10ms/リクエスト）も Workers と共通。静的ファイルの配信はカウントされない
- 将来 Rate Limiting など Pages Functions で使えない機能が必要になったら、同一ドメインのルートに Workers を切り出す

---

## 3. ステップ計画（影響の小さい順）

| #   | ステップ                                                    | ユーザー影響                                               | 目安     |
| --- | ----------------------------------------------------------- | ---------------------------------------------------------- | -------- |
| 0   | 家計簿データの抽出スクリプトを作り、BigQuery と突き合わせる | なし                                                       | 0.5〜1日 |
| 1   | BigQuery 拡張機能・`testQuery` の削除                       | なし                                                       | 0.5日    |
| 2   | `createGroupMemberUsers` の削除                             | なし（冗長な処理の削除）                                   | 0.5日    |
| 3   | `scanReceipt` を Pages Functions へ移行                     | レシート解析の呼び出し先が変わる                           | 1〜2日   |
| 4   | `replyInvite` をクライアント + Firestore ルールに置き換え   | 招待の承認処理が変わる（未実装の「拒否」も動くようになる） | 1〜2日   |
| 5   | Functions 基盤の撤去と Spark プラン化                       | なし                                                       | 0.5〜1日 |

**ステップ0は必ずステップ1より前に終える**（BigQuery を消す前に、代わりの抽出手段で同じ集計結果が出ることを確認する）。
ステップ1と2は同じ PR にまとめてよい。ステップ3と4は互いに独立しているため順番を入れ替えてもよい。
**ステップ5は1〜4がすべて本番で安定してから**行う。

---

### ステップ0: 家計簿データの抽出の仕組みを作る（BigQuery の代替）

これまでは Firestore → BigQuery にエクスポートし、スプレッドシートの**コネクテッドシート**で BigQuery に接続して集計表を作っていた。
BigQuery を削除する代わりに、Firestore から直接取り出し、同じ集計表を作れるようにする。

#### 現在のスプレッドシート（「家計簿の可視化」）の構成

| シート         | 中身                                                                                                                                                                                    |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `接続シート 1` | コネクテッドシート。課金プロジェクト `fir-cloud-functions-trial`、クエリは `SELECT * FROM fir-cloud-functions-trial.firestore_export.group_books_schema_group_books_latest LIMIT 90000` |
| `各月の支出`   | 上記を元にしたピボットテーブル。行 = `date` の「年-月」、列 = `cateory`（カテゴリー ID のまま）、値 = `price` の合計、総計列あり                                                        |
| `各月の支払者` | 同じくピボットテーブル。行 = 「年-月」、列 = `payer`（ユーザーの uid と `joint`）、値 = `price` の合計。右端に手入力の `清算有無` 列                                                    |

- データは 2023年5月〜2025年11月分が入っている
- `price` に**マイナスの値**（返金などと思われる）が含まれている月がある。抽出でも落とさずにそのまま扱う
- スプレッドシートのオーナーはアプリとは別の Google アカウント。スクリプトの実行や BigQuery のエクスポートは、GCP プロジェクトの権限を持つアカウントで行う

#### 要件

- 後から**一括で**抽出できればよい（リアルタイム同期は不要）
- **カテゴリー × 月**の単位で集計できること（`各月の支出` と同じ表）
- 今のスプレッドシートの集計表を、**なるべく作り直さずに**使い続けられること
- 無料（Spark プラン）で動くこと

#### 方式の比較

| 案                                                                 | 内容                                                                                                                       | 評価                                                                                                    |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **A. ローカルで動かす抽出スクリプト**（推奨）                      | `firebase-admin` で全明細を読み、CSV を出力 → スプレッドシートの「明細」シートに取り込み、既存のピボットテーブルで集計する | インフラ不要・無料。実装が最も小さい。将来 Firestore を D1 に移しても読み出し部分を差し替えるだけで済む |
| B. アプリに CSV ダウンロードボタンを付ける                         | 画面で期間を選び、そのグループの明細を CSV で保存                                                                          | グループの他のメンバーも使える。画面の実装が要る                                                        |
| C. Google Apps Script                                              | スプレッドシートのメニューから Firestore REST API を呼び、シートに直接書き込む                                             | 取り込みの手作業が無くなる。OAuth スコープ等の準備が要り、コードがリポジトリの外に置かれやすい          |
| （不採用）Firestore のマネージドエクスポート → BigQuery に読み込み | —                                                                                                                          | エクスポートに Blaze プランが必要で、Spark 化の目的と矛盾する                                           |

「後で一括で抽出できれば十分」なので **A** を採用する。他のメンバーも抽出したくなったら B を追加する。

**集計はスプレッドシートのピボットテーブルに任せる**。スクリプトは明細を出すだけにすると、
今の `各月の支出`・`各月の支払者` のピボットテーブルを、参照先を差し替えるだけで使い続けられる。

#### 抽出スクリプトの設計

- **実装済み**: `scripts/export-books/`。`yarn export:books` で実行する（使い方は README の「家計簿データの抽出」）
  - 読み取りには `firebase-admin` を使い、ルートの devDependencies に入れる（`firebase-cloud-functions/` はステップ5で削除するため、そちらには置かない）
  - `firebase-admin` の最新版が Node.js 24 以上を必要とするため、ルートの `engines.node` を 24 に上げた（CI も `package.json` の `engines.node` を参照するので 24 で動く）。
    Cloud Functions の実行環境は `firebase-cloud-functions/package.json` の `engines.node`（22）のまま据え置き、
    ルートの `postinstall` で functions 側の依存を入れるときだけ `--ignore-engines` を付けている。ステップ5で functions ごと削除する
- 認証: 実行者の Google アカウントでのログイン（`gcloud auth application-default login`）を使う。
  **サービスアカウントの鍵は作らない**。Admin SDK はセキュリティルールを通らないので、プロジェクトの権限があれば全グループを読める
- 読み取り:
  - `collectionGroup('books')` で全明細、`groups` で全グループ名、`users` で支払者の名前を取得
  - 期間指定は `--from 2024-01 --to 2026-12` のように月単位で受け取り（省略時は全期間）、**全件読んでからスクリプト側で絞り込む**
    （`collectionGroup` で `date` の範囲指定をするとコレクショングループ用のインデックスが必要になるため。件数は数千件程度の想定なので、Spark の読み取り無料枠 5万/日に十分収まる）
- 変換のルール:
  - `date` は**日本時間（Asia/Tokyo）の日付**（`yyyy-MM-dd`）で出す。`date` は Timestamp（UTC）で保存されているため、
    UTC のまま日付にすると毎月1日の 0〜9時の明細が前月に入る。既存の依存の `luxon` を使う
  - カテゴリーは**実際に保存されているフィールド名 `cateory`（typo）**から読む（将来の修正に備えて `cateory ?? category`）。
    未設定のものは `another_expense` に混ぜず `(未設定)` として出し、気づけるようにする
  - `price` はマイナスも含めてそのまま出す（0 以下を捨てない）
- 出力: `export/books.csv`（UTF-8）

  | 列                        | 内容                                   | 備考                                                                                     |
  | ------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------- |
  | `group_id` / `group_name` | グループ                               | 複数グループがある場合はピボットのフィルタで絞る                                         |
  | `book_id`                 | 明細 ID                                |                                                                                          |
  | `date`                    | 日付（日本時間、`yyyy-MM-dd`）         | **コネクテッドシートと同じ列名**。ピボットの「年-月」グループ化がそのまま使える          |
  | `cateory`                 | カテゴリー ID                          | **コネクテッドシートと同じ列名**（typo のまま）。`各月の支出` の列見出しが今と同じになる |
  | `category_label`          | カテゴリーの表示名（食費、日用品費 …） | `src/locales/ja.json` から引く。見出しを日本語にしたいときはこちらを列に使う             |
  | `price`                   | 金額                                   | **同じ列名**                                                                             |
  | `payer`                   | 支払者の uid または `joint`            | **同じ列名**。`各月の支払者` の列見出しが今と同じになる                                  |
  | `payer_name`              | 支払者の氏名（`joint` は「共同」）     | uid だと誰か分かりにくいため追加                                                         |
  | `memo`                    | メモ                                   |                                                                                          |

- （任意・後回し）Sheets API で「明細」シートに直接書き込む `--sheet-id` オプション。
  ログイン時に `--scopes=https://www.googleapis.com/auth/spreadsheets,https://www.googleapis.com/auth/cloud-platform` を付ければ同じ認証で書ける

> **注意: このリポジトリは public**。出力ファイルは家計の情報（メモ欄も含む）なので、
> `export/` を `.gitignore` に入れてあり（追加済み）、**絶対にコミットしない**。

#### スプレッドシート側の切り替え手順

1. **バックアップ**: 「家計簿の可視化」を `ファイル → コピーを作成` で丸ごと複製しておく
2. **集計表を値で固定**: `各月の支出`・`各月の支払者` をそれぞれ全選択 → コピー → 新しいシート（例: `各月の支出（〜2025-11 固定）`）に
   `値のみ貼り付け`。コネクテッドシートは BigQuery を消すと更新できなくなり、ピボットもエラー表示になるため
3. **明細シートを作る**: 新しいシート `明細` を作り、`ファイル → インポート → アップロード` で `books.csv` を選んで
   `現在のシートを置換する`（`date` が日付として認識されていることを確認）
4. **ピボットの参照先を差し替え**: `各月の支出`・`各月の支払者` のピボットテーブルのデータ範囲を `接続シート 1` から `明細!A:K` に変更。
   列名を合わせてあるので、行（`date` の年-月）・列（`cateory` / `payer`）・値（`price` の合計）の設定はそのまま使える想定。
   崩れた場合は同じ設定で作り直す
5. **手入力列の確認**: `各月の支払者` の `清算有無` はピボットの横に手入力している列なので、
   月の行がずれていないか確認する（ずれる場合は手順2で固定した表から書き戻す）
6. 集計表の数字が、手順2で固定した表と一致することを確認したら `接続シート 1` を削除する
7. 以後は必要なときに `yarn export:books` を実行し、手順3で `明細` を置き換えるだけで集計表が更新される

#### BigQuery との突き合わせ（ステップ1の前に必ず行う）

1. **BigQuery から最後のバックアップを取る**。明細のビュー `firestore_export.group_books_schema_group_books_latest`
   （コネクテッドシートが参照していたもの）を CSV でエクスポートし、リポジトリの外（ローカルや Google ドライブ）に保存する
2. 上の手順4までを行い、`明細` を元にした集計表と、固定した `〜2025-11 固定` の表を月ごとに比較する。
   BigQuery 側で直接確認する場合は次のクエリを使う

   ```sql
   SELECT
     FORMAT_TIMESTAMP('%Y-%m', date, 'Asia/Tokyo') AS month,
     cateory,
     SUM(price) AS total_price,
     COUNT(*) AS count
   FROM `fir-cloud-functions-trial.firestore_export.group_books_schema_group_books_latest`
   GROUP BY month, cateory
   ORDER BY month, cateory
   ```

3. ずれる場合の確認ポイント
   - **月の境界**: コネクテッドシートのピボットが UTC で「年-月」を切っていた場合、毎月1日 0〜9時の明細の分だけずれる。
     日本時間で切る新しい方が正しいので、ずれの原因がこれだけなら問題なし
   - **削除済みの明細**: エクスポートの反映漏れで BigQuery 側に削除済みの明細が残っていないか
   - **2025年12月以降の明細**: 固定した表は 2025年11月までなので、それ以降は比較対象外
4. 一致（または差分の理由が説明できる状態）になったらステップ1へ進む

### ステップ1: BigQuery 拡張機能・`testQuery` の削除

アプリの機能で BigQuery に依存しているところは無い（コードからの参照は検証用の `testQuery` だけ）。
スプレッドシートへの書き出しはステップ0の抽出スクリプトに置き換え済みであることが前提。

#### 実装状況

- [x] BigQuery の最終バックアップ（全テーブル・ビューの中身とスキーマ）をリポジトリの外に保存（2026-12-25）
- [x] BigQuery の明細と `yarn export:books` の出力を全件突き合わせ、日付・カテゴリー・金額・支払者・メモの一致を確認（2026-12-25）
- [x] リポジトリから BigQuery 関連を削除（`testQuery` と `@google-cloud/bigquery`、`extensions/`、`firebase.json` の `extensions`、
      `.firebaserc` の `etags`、`gen-schema-view/`、`gen:schema:view:group_books`、`docker-compose.yaml`）
- [ ] スプレッドシートの切り替え（ステップ0の手順。データセットを消す前に、集計表の値での固定まで終える）
- [ ] 本番の拡張機能を5個アンインストール
- [ ] BigQuery のデータセット `firestore_export` を削除

#### 本番側の削除手順

1. Firebase コンソールの `Extensions` で、`firestore-bigquery-export` の5個（末尾 なし / `8wuk` / `bcu4` / `xeg0` / `xifi`）をアンインストールする
   - `firebase ext:uninstall` は **`firebase.json` を書き換えるだけ**で、本番の拡張機能は消えない（firebase-tools 11 以降）
   - `firebase deploy --only extensions` でも削除できるが、拡張機能の有無にかかわらず Compute Engine API の有効化と
     `roles/eventarc.eventReceiver` の付与を行う（`--dry-run` でも同じ。15.26.0 で確認）ため使わない
2. アンインストールしても BigQuery のデータは残る。スプレッドシートの切り替えが済んでから
   データセットを削除する（`bq rm -r -d fir-cloud-functions-trial:firestore_export`）

確認: アプリの全画面が今まで通り動く。Cloud Functions の一覧から `ext-firestore-bigquery-export-*` と `testQuery` が消えている。

### ステップ2: `createGroupMemberUsers` の削除

グループを作るのは `WelcomeView.vue` の `createGroup` だけで、そこでは**同じトランザクション内で作成者の `member_users` をすでに作成している**。
トリガ側は「既に存在すれば何もしない」作りになっているため、実質的に毎回スキップされている冗長な処理。

作業:

1. `firebase-cloud-functions/index.js` から `createGroupMemberUsers` を削除してデプロイ
   （デプロイ時に関数の削除確認が出る。CI の `--force` で削除される）
2. ルールの `member_users` の `create`（`getAfter(...groups...).data.created_by == request.auth.uid`）がこのフローを許可していることを確認済み。変更不要

確認: エミュレータで新規ユーザー登録 → グループ作成を行い、`groups/{id}/member_users/{md5(email)}` が作られ、ホーム画面にグループが表示されること。

**実装状況**: 関数の削除を実装済み。作成者が同じトランザクションで自分をメンバーに追加できることは、
ルールのテスト（`tests/rules/invites.test.mjs` の「グループ作成（既存のフロー）」）で確認している。
main へのマージ時に CI のデプロイ（`--force`）で関数が削除される。

### ステップ3: `scanReceipt` を Pages Functions へ移行

Firestore を触らず、Gemini を呼ぶだけの関数なので、最初に Cloudflare へ移す対象として最も影響が小さい。

#### 構成

```
functions/
  api/
    receipts/
      scan.js          … POST /api/receipts/scan
  _lib/
    verify-firebase.js … ID トークン / App Check トークンの検証
    receipt.js         … RECEIPT_MODELS・プロンプト・sanitizeReceipt（index.js から移植）
```

#### リクエストの検証（App Check と認証は Firebase のまま使う）

クライアントはすでに Firebase Auth と App Check を使っているため、**それぞれのトークンをヘッダーで送り、Pages Functions 側で公開鍵（JWKS）を使って検証する**。
Turnstile への置き換えは不要で、画面側の変更が最小になる。検証には `jose` を使う。

| トークン           | ヘッダー                        | JWKS                                                                                        | 検証する claim                                                                                                               |
| ------------------ | ------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| ID トークン        | `Authorization: Bearer <token>` | `https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com` | `iss = https://securetoken.google.com/fir-cloud-functions-trial`、`aud = fir-cloud-functions-trial`、`exp`、`sub` が空でない |
| App Check トークン | `X-Firebase-AppCheck: <token>`  | `https://firebaseappcheck.googleapis.com/v1/jwks`                                           | `iss = https://firebaseappcheck.googleapis.com/830437244276`、`aud` に `projects/830437244276` を含む、`exp`                 |

- 取得は `getIdToken(auth.currentUser)` と `getToken(appCheck)`（`firebase/app-check`）
- ローカル開発（Auth エミュレータ）の ID トークンは署名なしのため、`ENVIRONMENT=local` のときだけ署名検証をスキップする。
  **本番でこの分岐に入らないよう、環境変数が無い場合は検証する側に倒す**
- App Check は現状と同じくローカルでは検証しない

#### Gemini の呼び出し

- CPU 時間とバンドルサイズを抑えるため、`@google/genai` は使わず REST（`generateContent`）を `fetch` で直接呼ぶ
- API キーは Pages プロジェクトの `設定 → 変数とシークレット` に `GEMINI_API_KEY`（暗号化）として登録。ローカルは `.dev.vars`（gitignore に追加）
- `RECEIPT_MODELS` の許可リスト、`sanitizeReceipt`、`redactSecrets`、`toErrorDetail` はそのまま移植する
- **無料枠**:
  - 無料枠は請求先アカウントが紐付いていないプロジェクトのキーで使われる。ステップ5で Spark に戻すと、
    同じプロジェクトで発行したキーなら自動的に無料枠になる（別プロジェクトのキーなら、そちらの課金設定を確認）
  - 無料枠はモデルごとに1分あたり・1日あたりの回数上限があり、超えると `429 RESOURCE_EXHAUSTED` になる。
    既存のエラー詳細表示で切り分けられるが、`status: 429` のときは「しばらく待って再試行」の文言を出すとよい
  - `RECEIPT_MODELS` の各モデルが無料枠のキーで呼べるかを1回ずつ確認する（プレビュー版などは無料枠で使えない場合がある）
- （任意）**AI Gateway** を経由させると、呼び出しログ・失敗時の調査がしやすくなる。ベース URL を差し替えるだけで導入できる

#### CPU 時間（無料枠 10ms）の確認

`fetch` の待ち時間は CPU 時間に数えられないが、画像（`src/utils/image.js` で長辺1600px・JPEG品質0.8に縮小、上限 2MB）の
リクエストボディの読み込み・JSON 組み立てに CPU を使う。**最初に雛形を作って実測する**（Cloudflare ダッシュボードの CPU 時間の指標で確認）。

超える場合の対処（効果の大きい順）:

1. リクエストを JSON でパースせず、base64 を文字列のまま Gemini 用のボディへ埋め込む
2. クライアントの縮小設定を下げる（例: 長辺1280px）
3. それでも超えるなら、Workers Paid（月額 $5）を検討

#### クライアント側の変更

- `src/service/receipt-service.js` を `httpsCallable` から `fetch('/api/receipts/scan')` に差し替え
- エラー時はレスポンスの `{ code, message, details }` を Error に詰めて投げる。
  `HomeView.vue` のエラー詳細表示（`code` / `message` / `details` を表示）はそのまま使える
- ローカル開発: `wrangler pages dev` で Functions を起動し（既定ポート 8788）、`vite.config.js` の `server.proxy` で `/api` をそこへ流す

#### 実装状況

実装済み（Cloud Functions の `scanReceipt` の削除を除く）。計画からの差分:

- 画像は base64 ではなくバイナリで送り、サーバー側のネイティブ処理（`Uint8Array.prototype.toBase64`）で変換する。
  手元（Node.js）の計測では、600KB の画像の変換と組み立てが約 2ms。base64 文字列で受けて検査する方式は 10ms を超えた。
  **本番の CPU 時間はダッシュボードで確認すること**（手元の値は目安）
- `src/constants/ai-model.js` とサーバーの `RECEIPT_MODELS` の一致をテストで確認する
- 429（回数上限）は専用の文言を表示する
- 混雑（503）かタイムアウト（25秒）のときは、Gemini 3.5 Flash Lite で1回だけやり直す

#### 切り替えと切り戻し

1. Pages Functions をデプロイし、プレビュー環境で解析を確認
2. フロントを切り替えて本番リリース
3. 1〜2週間問題が無ければ、Cloud Functions の `scanReceipt` を削除
4. 問題があればフロントを戻すだけで旧関数に戻せる（削除するまでは旧関数を残しておく）

### ステップ4: `replyInvite` をクライアント + Firestore ルールに置き換え

#### 方針の比較

`replyInvite` は Firestore のトランザクション（メンバー追加・招待削除・履歴作成）なので、Cloudflare に移すと Firestore を外から操作する必要がある。

| 案                                                          | 内容                                                                                         | 評価                                                                                        |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **A. クライアントの batch 書き込み + ルールで検証**（推奨） | 被招待者がブラウザから3件まとめて書き込み、正しさはルールで保証する                          | サーバー不要。長期の認証情報を Cloudflare に置かなくて済む。Spark で動く                    |
| B. Pages Functions から Firestore REST API を呼ぶ           | サービスアカウントの秘密鍵を Cloudflare のシークレットに置き、トランザクションを REST で実装 | 長期の秘密鍵を GCP の外に置くことになる（README で WIF を採用した方針と逆行）。実装量も多い |

既存のグループ作成も「クライアントのトランザクション + ルール」で実装されているので、A がこのリポジトリのやり方とも揃う。

#### 書き込み内容（承認時）

1 回の `writeBatch` で次の3件を書く:

1. `groups/{g}/member_users/{md5(email)}` を作成（`users/{uid}` の内容 + `group_id`）
2. `groups/{g}/invites/{md5(email)}` を削除
3. `groups/{g}/invite_histories/{md5(email)}_{created_at}` を作成（招待の内容 + `status: 'accept'`）

拒否時は 2 と 3（`status: 'reject'`）だけを書く。
履歴の ID を自動採番から**決定的な ID**に変えるのは、ルールの `existsAfter()` で「同じ batch で履歴も作られたか」を確認するため。

#### ルールの追加（案）

```
// member_users: 既存の「グループ作成者」による作成に加えて、招待された本人による作成を許可
allow create: if isSignedIn() && reqAuthEmailToMd5() == userId && (
  getAfter(/databases/$(database)/documents/groups/$(groupId)).data.created_by == request.auth.uid
  || (
    exists(/databases/$(database)/documents/groups/$(groupId)/invites/$(userId))
    && !existsAfter(/databases/$(database)/documents/groups/$(groupId)/invites/$(userId))
    && request.resource.data.id == request.auth.uid
    && request.resource.data.group_id == groupId
  )
);

// invites: 被招待者本人が、履歴の作成と同時にのみ削除できる
allow delete: if isSignedIn() && inviteId == reqAuthEmailToMd5()
  && existsAfter(/databases/$(database)/documents/groups/$(groupId)/invite_histories/$(inviteId + '_' + string(resource.data.created_at)));

// invite_histories: 被招待者本人が、招待の削除と同時にのみ作成できる
allow create: if isSignedIn()
  && inviteHistoryId == reqAuthEmailToMd5() + '_' + string(get(/databases/$(database)/documents/groups/$(groupId)/invites/$(reqAuthEmailToMd5())).data.created_at)
  && !existsAfter(/databases/$(database)/documents/groups/$(groupId)/invites/$(reqAuthEmailToMd5()))
  && request.resource.data.status in ['accept', 'reject']
  // 承認ならメンバーが追加されていること、拒否なら追加されていないこと
  && (request.resource.data.status == 'accept') == existsAfter(/databases/$(database)/documents/groups/$(groupId)/member_users/$(reqAuthEmailToMd5()));
```

- `member_users` の中身（氏名など）が `users/{uid}` と一致することも `get()` で照合する
- 履歴の各フィールドが招待の内容と一致することも照合する
- 履歴 ID に使う `created_at` は招待作成時に保存しているが、ルールの `isValidKeys` では必須になっていない。
  必須項目に加え、`created_at` を持たない古い招待が本番に残っていないかを事前に確認する（残っていれば値を補うか、招待し直してもらう）
- `exists` / `get` の呼び出し回数上限（batch 全体で 20 回）に収まることを確認する
- **ルールのテストを追加する**（`@firebase/rules-unit-testing` + Firestore エミュレータ）。
  承認・拒否の正常系に加え、「他人の招待で参加」「招待を消さずにメンバーだけ追加」「履歴を作らずに招待だけ削除」などが拒否されることを確認する

#### 既存の不具合もあわせて直る

- `replyInvite` の拒否（`reject`）は未実装（`TODO`）で、さらに画面側が拒否時に `groupId` を送っていないため `invalid-argument` になっている。
  新方式では拒否も実装し、画面からは `groupId` を渡すようにする
- 承認時のトランザクション失敗が握りつぶされて成功扱いで返っていた問題も、batch のエラーがそのまま画面に返るので解消する

#### 実装状況

実装済み。`replyInvite` 関数も削除した（本番での承認・拒否の動作確認は、招待の予定が無いため省略した。問題が出たら関数を戻すのではなく、ルール・画面側を直す）。

- 書き込み: `src/service/invite-reply.js`（`commitInviteReply`）。画面からは `src/service/invite-service.js` 経由で呼ぶ。
  Firestore 上の招待・ユーザー情報を読み直してから書き込む
- ルール: `firestore.rules` の `member_users` / `invites` / `invite_histories`
- テスト: `tests/rules/invites.test.mjs`（`yarn test:rules`。CI でも実行）。
  正常系（承認・拒否・`created_at` の無い古い招待）と、上記の不正な書き込みが拒否されることを確認している。
  ルールの条件を外すとテストが失敗することも確認済み
- 計画からの差分: ルールで履歴 ID を求められるよう、**招待の作成時に `created_at`（整数）を必須にした**。
  今の画面は `created_at` を付けて作成しているので影響は無い

#### 切り替えと切り戻し

**ルールのデプロイ → フロントのリリース**（PR のマージ。Pages が自動でデプロイする）→ 問題が無ければ Cloud Functions の `replyInvite` を削除、の順で行う。
ルールの CI デプロイはまだ無い（ステップ5で追加）ため、ルールは手動で `npx firebase deploy --only firestore:rules` する。

ルールの変更は、招待作成時の `created_at` 必須化を除いて許可を増やす方向だけなので、旧フロント（`replyInvite` 経由）とも共存できる。
切り戻すときはフロントを戻せばよく、ルールはそのままでよい。

### ステップ5: Functions 基盤の撤去と Spark プラン化

ステップ1〜4で Cloud Functions がすべて無くなった後に行う。

1. `firebase-cloud-functions/` ディレクトリと `firebase.json` の `functions`、`package.json` の `postinstall`（`--ignore-engines` 付きで functions の依存を入れているもの）を削除
2. Secret Manager の `GEMINI_API_KEY` を削除
3. Artifact Registry の `gcf-artifacts` リポジトリ（関数のコンテナイメージ）を削除
4. `.github/workflows/deploy.yaml` を **Firestore ルール・インデックスのデプロイ用**に変更
   - `npx firebase deploy --only firestore:rules,firestore:indexes`（ルールの重要度が上がるため CI でデプロイする）
   - デプロイ用 SA のロールを `roles/firebaserules.admin`・`roles/datastore.indexAdmin` などに絞り、
     `cloudfunctions.admin` / `artifactregistry.writer` / `cloudbuild.builds.editor` / `secretmanager.admin` / `iam.serviceAccountUser` を外す
5. Firebase コンソールで **Blaze → Spark にダウングレード**
   - Spark の Firestore 無料枠（目安: 読み取り 5万/日、書き込み 2万/日、保存 1GiB）を超えると課金ではなく**停止**になる。少人数利用なら十分だが、超えたら Firestore の利用自体が止まる点は認識しておく
6. README の「Cloud Functions」「CI からの Cloud Functions デプロイ」「本番リリース時の対応」を新構成に合わせて書き直す
   （reCAPTCHA のドメイン追加は App Check のため引き続き必要。CORS と `allUsers` の項目は不要になる）

---

## 4. 移行後に残る Firebase 依存と、将来の選択肢

| 残るもの                       | 現時点の判断         | 将来、問題になったら                                                                                  |
| ------------------------------ | -------------------- | ----------------------------------------------------------------------------------------------------- |
| Firebase Authentication        | 残す（Spark で無料） | Better Auth 等を Workers + D1 で動かす、または Cloudflare Access の JWT を使う                        |
| Firestore                      | 残す（Spark で無料） | Cloudflare D1 へ移行（付録 A）                                                                        |
| App Check                      | 残す                 | Turnstile に置き換え                                                                                  |
| FirebaseUI / `firebase/compat` | 残す                 | メンテナンス停滞が気になったら `signInWithPopup` に置き換え（Firebase Auth のままで可能。小さな改修） |

## 5. リスクと対策

| リスク                                         | 対策                                                                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Pages Functions の CPU 10ms を画像処理で超える | ステップ3の最初に実測。超えたら 3 章の対処                                                                                                 |
| Gemini 無料枠の回数上限に当たる                | 429 を画面で分かるようにする。利用頻度が上がったら有料枠を再検討                                                                           |
| ID トークン / App Check トークンの検証漏れ     | `iss` / `aud` / `exp` / 署名をすべて検証。ローカル用のスキップ分岐は「環境変数が無ければ検証する」側に倒す。検証処理にユニットテストを書く |
| `replyInvite` のルール化で認可に穴が開く       | ルールのユニットテストで異常系を網羅してからデプロイ                                                                                       |
| 抽出した家計データの流出                       | 出力先 `export/` を `.gitignore` に入れる。public リポジトリにコミットしない                                                               |
| 抽出の集計が BigQuery 時代とずれる             | 日付を日本時間で出す。BigQuery を消す前に、値で固定した集計表と一致することを確認する（ステップ0）                                         |
| Spark の Firestore 無料枠超過で停止            | 利用状況を Firebase コンソールで定期確認                                                                                                   |
| Cloudflare 側の無料枠・仕様変更                | 着手時に再確認                                                                                                                             |

---

## 付録 A: Firestore を D1 へ移す場合（現時点では実施しない）

Firestore 自体に問題が出たときのための参考。今回の方針（Auth を残す・影響の小さい順）では実施しない。

- 移行先は Cloudflare D1（SQLite）。無料枠の目安: 読み取り 500万行/日、書き込み 10万行/日、保存 5GB
- D1 はブラウザから直接触れないため、Pages Functions に REST API を作り、`firestore.rules` の認可を API に移植する
- スキーマ案: `users` / `groups` / `group_members`（`member_users` を正規化）/ `books`（`cateory` の typo を `category` に修正）/ `invites` / `invite_histories`
- データ移行は書き込み停止 → `firebase-admin` で NDJSON に出力 → SQL に変換 → `wrangler d1 execute --remote` → 件数・金額合計の照合 → 切替
- D1 は対話的トランザクションが無く `batch()` 単位になるため、「グループ作成は5件まで」などは1文の条件付き `INSERT` で表現する
- 抽出スクリプト（ステップ0）は読み出し元を D1 に差し替える。D1 は SQL なので、カテゴリー × 月の集計は `GROUP BY` だけで出せる
- 準備として、`src/views/*.vue` に直書きされた Firestore 呼び出しを `src/service/` に集めておくと、将来の差し替えが楽になる（Firestore のままでも単独で実施できるリファクタリング）
