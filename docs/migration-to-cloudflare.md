# Firebase → Cloudflare 移行計画

Firebase の一部機能が将来使えなくなる・有料前提になるリスクに備え、
Cloudflare の無料枠を中心とした構成へ段階的に移行するための計画。

> 本書に記載した無料枠の数値・サービス仕様は計画時点の参考値。
> 各フェーズの着手時に Cloudflare / Google の公式ドキュメントで必ず再確認すること。

---

## 1. 現状の棚卸し

リポジトリ内で実際に使っている Firebase / GCP の機能と、その利用箇所。

| 機能                                | 用途                                                                                                               | 主な利用箇所                                            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| Firebase Authentication             | Google ログイン（FirebaseUI + compat API）、ログイン状態監視                                                       | `src/views/WelcomeView.vue`, `src/firebase/auth.js`     |
| Cloud Firestore                     | 全データ保存（下記6コレクション）。トランザクション、バッチ、コレクショングループクエリ                            | `src/service/*.js`, `src/views/*.vue`                   |
| Firestore セキュリティルール        | 認可の本体（グループメンバー判定、グループ作成数上限5、キー検証など）                                              | `firestore.rules`                                       |
| Cloud Functions（1st gen / v1 API） | `createGroupMemberUsers`（Firestore トリガ）、`replyInvite`・`scanReceipt`（callable）、`testQuery`（検証用 HTTP） | `firebase-cloud-functions/index.js`                     |
| Secret Manager                      | `GEMINI_API_KEY`                                                                                                   | `scanReceipt`                                           |
| App Check（reCAPTCHA v3）           | callable 関数の呼び出し元検証                                                                                      | `src/firebase/index.js`, `replyInvite`, `scanReceipt`   |
| Firebase Extensions                 | `firestore-bigquery-export` ×5（groups / books / invites / invite_histories / member_users）                       | `extensions/*.env`, `firebase.json`                     |
| BigQuery                            | 上記エクスポート先。`testQuery` で参照                                                                             | `firebase-cloud-functions/index.js`, `gen-schema-view/` |
| Google Analytics for Firebase       | `getAnalytics()` を呼んでいるのみ（イベント送信なし）                                                              | `src/firebase/index.js`                                 |
| Emulator Suite                      | ローカル開発（auth / functions / firestore）                                                                       | `firebase.json`, `package.json` の `start`              |
| GitHub Actions + Workload Identity  | functions のデプロイ                                                                                               | `.github/workflows/deploy.yaml`                         |
| Hosting                             | **移行済み**（Cloudflare Pages）。`firebase.json` に設定だけ残っている                                             | `firebase.json`                                         |
| アクセス制限                        | **移行済み**（Cloudflare Access）                                                                                  | README                                                  |

### Firestore のデータ構造

```
users/{uid}                                  … プロフィール、owner_group_count
groups/{groupId}                             … name, created_by
  ├ member_users/{md5(email)}                … メンバー（users のコピー + group_id）
  ├ books/{bookId}                           … 家計簿明細 date, price, cateory, payer, memo
  ├ invites/{md5(email)}                     … 招待中
  └ invite_histories/{autoId}                … 招待の履歴（accept/reject）
```

## 2. なぜ移行するか（リスク）

| リスク                                                                              | 影響                                                               |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Cloud Functions・Secret Manager・Extensions は Blaze（従量課金）プランが前提        | 「無料で使う」前提が崩れる。請求先アカウントの維持が必要           |
| `firebase-functions/v1`（1st gen）はレガシー扱い。2nd gen は Cloud Run ベースで別物 | いずれ書き換えが必要になる可能性。どうせ書き換えるなら移行先で書く |
| FirebaseUI Web と `firebase/compat` はメンテナンスが停滞気味                        | SDK のメジャー更新で動かなくなる可能性                             |
| Extensions はバージョン固定（0.1.56）で CI 対象外                                   | 更新・再構成が手動作業として残り続ける                             |
| 認可ロジックが Firestore ルールに閉じている                                         | Firestore 以外に移すときに全面書き換えが必要（＝ロックインの主因） |

逆に、**Gemini のモデル入れ替わり（404 問題）は Firebase 固有ではない**ため、移行しても残る。
後述の AI Gateway で緩和する。

## 3. 移行先アーキテクチャ

```mermaid
flowchart LR
  Browser[ブラウザ<br/>Vue 3 + Vuetify]
  subgraph Cloudflare
    Pages[Pages<br/>静的配信]
    Access[Access<br/>アクセス制限]
    Worker[Workers<br/>API: Hono]
    D1[(D1<br/>SQLite)]
    Turnstile[Turnstile]
    RL[Rate Limiting]
    AIGW[AI Gateway]
  end
  Gemini[Gemini API]
  IdP[認証基盤<br/>※5.2で選択]

  Browser --> Access --> Pages
  Browser -- "fetch /api/*<br/>ID トークン + Turnstile" --> Worker
  Worker --> D1
  Worker --> RL
  Worker --> Turnstile
  Worker --> AIGW --> Gemini
  Browser <--> IdP
  Worker -. トークン検証 .-> IdP
```

### 置き換え対応表

| Firebase / GCP                      | 移行先                                                           | 無料枠の目安（要再確認）                                |
| ----------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------- |
| Hosting                             | Cloudflare Pages（移行済み）                                     | —                                                       |
| Firestore                           | **Cloudflare D1**                                                | 読み取り 500万行/日、書き込み 10万行/日、ストレージ 5GB |
| セキュリティルール                  | Workers の API 内の認可処理（ミドルウェア）                      | —                                                       |
| Cloud Functions（callable/trigger） | **Cloudflare Workers**（Hono で REST API）                       | 10万リクエスト/日、CPU 10ms/リクエスト                  |
| Firestore トリガ                    | API 内で同一トランザクション（D1 `batch()`）にまとめる           | —                                                       |
| Secret Manager                      | Workers Secrets（`wrangler secret put`）                         | 無料                                                    |
| App Check（reCAPTCHA v3）           | **Turnstile** + Workers Rate Limiting                            | Turnstile は無料                                        |
| Authentication                      | 5.2 参照（段階的に）                                             | —                                                       |
| Extensions → BigQuery               | 廃止（D1 自体が SQL で集計可能）。必要なら Cron で R2 へ書き出し | R2 10GB 無料                                            |
| Analytics                           | Cloudflare Web Analytics                                         | 無料                                                    |
| Emulator Suite                      | `wrangler dev`（ローカル D1 / Miniflare）                        | —                                                       |
| GitHub Actions + WIF                | `cloudflare/wrangler-action` + API トークン                      | —                                                       |

## 4. 移行後の DB スキーマ案（D1）

Firestore のサブコレクションを外部キー付きテーブルに展開する。
ID は既存の値（Firestore のドキュメント ID、`md5(email)`）をそのまま使い、データ移行を単純にする。

```sql
CREATE TABLE users (
  id               TEXT PRIMARY KEY,        -- 認証基盤の uid
  email            TEXT NOT NULL UNIQUE,
  first_name       TEXT NOT NULL,
  last_name        TEXT NOT NULL,
  logo_uri         TEXT,
  owner_group_count INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE groups (
  id          TEXT PRIMARY KEY,             -- 既存の Firestore ドキュメント ID を流用
  name        TEXT NOT NULL,
  created_by  TEXT NOT NULL REFERENCES users(id),
  created_at  INTEGER NOT NULL DEFAULT (unixepoch())
);

-- member_users は users のコピーを持たず、参照だけにする（正規化）
CREATE TABLE group_members (
  group_id   TEXT NOT NULL REFERENCES groups(id),
  user_id    TEXT NOT NULL REFERENCES users(id),
  joined_at  INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX idx_group_members_user ON group_members(user_id);

CREATE TABLE books (
  id        TEXT PRIMARY KEY,
  group_id  TEXT NOT NULL REFERENCES groups(id),
  date      TEXT NOT NULL,                  -- ISO 8601（タイムゾーン付き）
  price     INTEGER NOT NULL,
  category  TEXT NOT NULL,                  -- 既存フィールド名 cateory の typo をここで直す
  payer     TEXT,
  memo      TEXT
);
CREATE INDEX idx_books_group_date ON books(group_id, date);

CREATE TABLE invites (
  group_id            TEXT NOT NULL REFERENCES groups(id),
  invited_user_email  TEXT NOT NULL,
  inviter_uid         TEXT NOT NULL REFERENCES users(id),
  created_at          INTEGER NOT NULL,
  PRIMARY KEY (group_id, invited_user_email)
);
CREATE INDEX idx_invites_email ON invites(invited_user_email);

CREATE TABLE invite_histories (
  id                  TEXT PRIMARY KEY,
  group_id            TEXT NOT NULL REFERENCES groups(id),
  invited_user_email  TEXT NOT NULL,
  inviter_uid         TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('accept','reject')),
  created_at          INTEGER NOT NULL
);
```

- 招待に保存していた `group_name` / `inviter_first_name` などの非正規化コピーは JOIN で取れるため持たない
- `member_users` のドキュメント ID が `md5(email)` だったのは Firestore ルールで照合するため。
  SQL では `user_id` で直接引けるので不要になる

## 5. 主要な設計判断

### 5.1 API 層を置く（クライアント直結をやめる）

Firestore はブラウザから直接読み書きし、ルールで守る方式だった。
D1 はブラウザから直接触れないため、**Workers 上に REST API を作り、認可は API で行う**。
フレームワークは Workers と相性が良く型付きクライアントも作れる Hono を想定。

| エンドポイント案                            | 置き換え元                                                                             |
| ------------------------------------------- | -------------------------------------------------------------------------------------- |
| `GET /api/me` / `PUT /api/me`               | `users/{uid}` の get/set（WelcomeView, user-service）                                  |
| `GET /api/groups` / `POST /api/groups`      | `fetchMyGroups`、WelcomeView のグループ作成トランザクション + `createGroupMemberUsers` |
| `PATCH /api/groups/:id`                     | GroupSettingsView のグループ名変更                                                     |
| `GET /api/groups/:id/members`               | `fetchGroupMembers`                                                                    |
| `GET/POST/PUT/DELETE /api/groups/:id/books` | HomeView の月次一覧・登録・更新・削除                                                  |
| `GET/POST /api/groups/:id/invites`          | `fetchGroupInvites`、GroupSettingsView の招待バッチ                                    |
| `GET /api/invites`                          | `fetchMyInvites`（自分宛ての招待）                                                     |
| `POST /api/invites/:groupId/reply`          | `replyInvite`                                                                          |
| `POST /api/receipts/scan`                   | `scanReceipt`                                                                          |

`firestore.rules` から移植すべき認可ルール（テストケースにもする）:

- グループ配下のリソースはメンバーのみ読み書き可
- グループ作成は1ユーザー5件まで（`owner_group_count`）、作成者は自動でメンバー
- 招待は「メンバーが」「未メンバー・未招待のメールに」のみ作成可
- 招待への応答は被招待者本人のみ
- `owner_group_count` はクライアントから直接更新させない（API 内でのみ増減）
- books のキーの許可リスト（→ API のバリデーションに置き換え。zod 等）

### 5.2 認証：段階的に移行する

認証は影響範囲が広く、ユーザー ID の付け替えも発生するため、最後に回す。

| 案                                                            | 内容                                                                                   | メリット                                                     | デメリット                                                                                   |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| **A. Firebase Auth を残す**（フェーズ1〜5の前提）             | ログインだけ Firebase。Worker で ID トークンを Google の公開鍵（JWKS）で検証（`jose`） | uid がそのまま使える。Auth だけなら無料の Spark プランで済む | Firebase 依存が1つ残る                                                                       |
| **B. Better Auth 等を Workers + D1 で動かす**（推奨の最終形） | Google OAuth を自前で持つ。セッションは D1                                             | Firebase から完全に離脱できる                                | 実装・運用が増える。uid が変わるので email で突き合わせが必要                                |
| C. Cloudflare Access の JWT を認証に使う                      | 既に使っている Access（Google IdP）の `Cf-Access-Jwt-Assertion` を Worker で検証       | 追加実装が最小                                               | 無料枠は 50 ユーザーまで。招待のたびに Access のポリシー調整が要る可能性。ローカル開発が面倒 |

方針: **まず A で移行を完了させ、Firebase プロジェクトを Spark（無料）に戻す。**
その後、必要になった時点で B（または C）へ移る（フェーズ6）。
FirebaseUI は案 A のままでも `signInWithPopup` に置き換えて compat 依存を先に外しておく。

### 5.3 App Check → Turnstile + Rate Limiting

- 費用がかかる `POST /api/receipts/scan` と、招待系の書き込み API に Turnstile トークンを必須にする
- Workers Rate Limiting バインディングで uid 単位の呼び出し回数を制限（例: レシート解析 20回/時）
- Turnstile のサイトキーは Pages のドメインに対して発行（README の reCAPTCHA ドメイン追加手順は不要になる）
- Workers を Pages と同一オリジン（Pages Functions か、カスタムドメインのルート）に置けば
  README にある CORS / `allUsers` 付与の手順も不要になる

### 5.4 レシート解析（scanReceipt）を Workers で動かす

- Gemini への `fetch` の待ち時間は CPU 時間に数えられないため、無料枠の CPU 10ms 制限に収まる見込み。
  ただし画像（最大 2MB の base64）の JSON パースが重い可能性があるので **PoC で実測する**
  - 超える場合: リクエストボディを JSON でパースせずに文字列のまま Gemini 用のボディへ埋め込む、
    クライアント側の縮小設定（`src/utils/image.js` の `maxEdge` / `quality`）を下げる、等で対処
- Gemini API は `@google/genai` が Workers で動くか確認し、動かなければ REST を `fetch` で直接呼ぶ
- **Cloudflare AI Gateway**（無料）を経由させ、ログ・レート制限・失敗時のフォールバック先モデル指定を使う。
  モデルの 404 問題の切り分けがしやすくなる
- 予備案: Workers AI の画像対応モデル（無料枠あり）。精度は要比較
- `RECEIPT_MODELS` の許可リスト、`sanitizeReceipt`、エラー詳細の伏せ字処理はそのまま移植できる
- 注意: Gemini API の無料枠は入力データが品質改善に使われる規約になっている。
  レシートは個人情報を含むため、無料枠で使うかは別途判断する（現状と同じ論点）

### 5.5 BigQuery エクスポートの扱い

- 現状 `testQuery`（検証用）以外に BigQuery を使っている箇所はない
- D1 は SQL なので集計は直接できる。**Extensions と BigQuery データセットは廃止**を基本方針とする
- 分析用途が必要になったら、Cron Trigger で D1 → R2 に Parquet/CSV を定期書き出しする

### 5.6 ローカル開発

- `wrangler dev` で Worker + ローカル D1（`.wrangler/` 配下の SQLite）を起動
- Vite の `server.proxy` で `/api` を Worker に流す
- マイグレーションは `wrangler d1 migrations create/apply --local`
- 案 A の間は Auth エミュレータだけ残す（ID トークン検証をエミュレータ用に切り替える）

### 5.7 CI/CD

- `ci.yaml`: 既存の lint / build に加えて、Worker のユニットテスト（`@cloudflare/vitest-pool-workers`）を追加
- `deploy.yaml`: `cloudflare/wrangler-action` で
  1. `wrangler d1 migrations apply --remote`
  2. `wrangler deploy`
- 認証は Cloudflare API トークン（Workers / D1 編集権限のみ）を GitHub Secrets に置く。
  Workload Identity 連携と GCP 側のデプロイ用 SA は移行完了後に削除

## 6. フェーズ計画

| フェーズ                     | 内容                                                                                                               | 完了条件                                                                | 目安   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- | ------ |
| 0. PoC                       | Worker（Hono）+ D1 の雛形、Firebase ID トークン検証、Gemini 呼び出しの CPU 時間実測、Turnstile 検証                | 無料枠内で動くことを確認（Go/No-Go 判断）                               | 1〜2日 |
| 1. データアクセスの集約      | `src/views/*.vue` に直書きされた Firestore 呼び出しを `src/service/` に寄せる（インフラ変更なし）                  | View から `firebase/firestore` の import が消える                       | 1〜2日 |
| 2. scanReceipt の移行        | `POST /api/receipts/scan` を Worker に実装、Turnstile・Rate Limiting・AI Gateway 導入、フロントを切替              | 本番でレシート解析が Worker 経由で動く。Functions の `scanReceipt` 削除 | 1〜2日 |
| 3. D1 + API 実装             | スキーマ・マイグレーション、全 API と認可、`firestore.rules` 相当のテスト                                          | 認可テストが全て通る                                                    | 3〜5日 |
| 4. フロント切替 + データ移行 | service 層の実装を API 呼び出しに差し替え、本番データを移行して切替                                                | 本番が D1 で稼働、Firestore は読み取り専用で保持                        | 2〜3日 |
| 5. 後片付け                  | Functions / Extensions / BigQuery / Secret Manager / WIF を削除、Blaze → Spark、`firebase.json`・依存・README 整理 | 請求先アカウント不要の状態                                              | 1日    |
| 6.（任意）認証の移行         | 5.2 の案 B または C へ                                                                                             | Firebase プロジェクトを削除できる                                       | 2〜4日 |

フェーズ1と2は互いに独立しているので並行してよい。
フェーズ2が終わった時点で、Gemini まわりは GCP から切り離される。

## 7. データ移行手順（フェーズ4）

データ量が小さい前提で、停止時間を取って一括移行する（オンライン移行はしない）。

1. **事前リハーサル**: 本番データを読み取ってステージング D1 に入れ、件数・金額合計を照合
2. **書き込み停止**: Firestore ルールを一時的に全書き込み拒否にデプロイ（またはメンテナンス表示）
3. **エクスポート**: `firebase-admin` を使ったスクリプト（`scripts/migrate/export.mjs`）で全コレクションを NDJSON に出力
   - マネージドエクスポート（GCS）は Blaze 前提なので使わない
4. **変換**: NDJSON → SQL（`INSERT` 文）
   - `Timestamp` → ISO 8601 文字列
   - `cateory` → `category`
   - `member_users` → `group_members`（`md5(email)` ではなく uid を使う。`member_users.id` に uid が入っている）
   - `invites` の非正規化項目を落とす
5. **インポート**: `wrangler d1 execute <DB> --remote --file=out.sql`
6. **検証**: テーブルごとの件数、グループごとの `SUM(price)`、各ユーザーの所属グループ数を Firestore と突き合わせ
7. **切替**: フロントを API 版でデプロイ
8. **ロールバック手段**: Firestore は読み取り専用のまま数週間保持。
   フロントを旧版に戻せば即復旧できるようにしておく（切替後に D1 側で発生した書き込みは手動で戻す）

## 8. 無料枠に対する見積もり

家族・少人数利用を想定すると、いずれも無料枠に対して十分小さい。

| 項目               | 想定                                          | 無料枠（目安） |
| ------------------ | --------------------------------------------- | -------------- |
| Workers リクエスト | 1ユーザー1日100回 × 10人 = 1,000回/日         | 100,000回/日   |
| D1 読み取り行数    | 月次一覧（〜200行）× 数十回 = 数千〜数万行/日 | 5,000,000行/日 |
| D1 書き込み行数    | 明細登録 数十件/日                            | 100,000行/日   |
| D1 ストレージ      | 明細 1件 ≒ 200B × 10万件 = 20MB               | 5GB            |

注意点: D1 の読み取り行数は「スキャンした行数」で数えるため、インデックスが効かないクエリを書くと急増する。
`idx_books_group_date` などを必ず張り、`EXPLAIN QUERY PLAN` で確認する。

## 9. リスクと対策

| リスク                                                                                             | 対策                                                                                                                     |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Workers 無料枠の CPU 10ms を画像処理で超える                                                       | フェーズ0で実測。超えるなら 5.4 の対策、最終手段は Workers Paid（月額$5）                                                |
| 認可の移植漏れ（ルールにあった制約が API に無い）                                                  | `firestore.rules` の各 `allow` をテストケースに一対一で起こす                                                            |
| D1 にリアルタイム購読が無い                                                                        | 現状 `onSnapshot` は未使用なので影響なし。将来必要なら Durable Objects                                                   |
| D1 のトランザクションは `batch()` 単位で、読み取り→判定→書き込みの対話的トランザクションができない | グループ作成数上限などは `INSERT ... SELECT ... WHERE (SELECT COUNT(*) ...) < 5` のように1文の条件付き書き込みで表現する |
| 移行中のデータ不整合                                                                               | 書き込み停止 → 一括移行 → 照合 → 切替。Firestore は読み取り専用で保持                                                    |
| Cloudflare 側の無料枠・仕様変更                                                                    | 着手時に再確認。D1 は SQLite なので他の SQLite/libSQL 系（Turso 等）にも移しやすい                                       |

## 10. 決めておきたいこと

1. 認証の最終形: Firebase Auth を残すか（案 A）、完全に離脱するか（案 B / C）
2. BigQuery での分析は今後も必要か（不要なら Extensions とデータセットを削除）
3. データ移行時に許容できる停止時間（数十分の書き込み停止で問題ないか）
4. レシート解析で Gemini の無料枠を使うか（入力データの扱いの規約）
