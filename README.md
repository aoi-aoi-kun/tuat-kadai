# tuat-dist — 農工大生向け 課題・締切まとめ（非公式）

LMS（SIRIUS）と CampusWeb から課題・締切・休講などを集め、利用者それぞれの Muse（AI アシスタント）が毎朝知らせるための仕組みです。
東京農工大学の公式サービスではありません。利用は各自の判断と責任でお願いします。

このリポジトリは、透明性のために収集スクリプトとサーバー（Cloudflare Workers）のコードを公開しています。
利用者のデータ・合言葉・運営用の設定はここには含まれません。

## 全体の流れ
1. 収集スクリプト（Tampermonkey）が、利用者のブラウザで LMS・CampusWeb を読み、サーバーへ送る
2. サーバー（Workers + D1）が利用者ごとに分けて保存する
3. 利用者の Muse が、合言葉で自分の分だけ読み、朝・夜に知らせる

## 構成
- `collector/collector.user.template.js` … 収集スクリプト。サーバーが `/kit/collector.user.js` で配信し、送信先（`__API_BASE__`）を配信元に差し替える
- `src/scope.ts` … **利用者分離の共通処理**。利用者データの SQL は必ず `UserScope` を通り、`user_id = ?1` が無い SQL は実行前に例外
- `src/system.ts` … 利用者をまたぐ処理（合言葉の照合・学期・iCal の順番待ち）。`env.DB` を直接使うのはここだけ
- `src/index.ts` … API 本体／`src/ical.ts` … iCal 解析／`src/util.ts` … 共通処理
- `migrations/` … D1 スキーマ（全業務テーブルに user_id）
- `scripts/admin.mjs` … 運営者用（利用者の追加・再発行・停止・退会など）。HTTP の管理口は作らない
- `kit/` … 利用者向けの導入手順と Muse 用プロンプト
- `test/` … 静的検査（DB 直使用の禁止・全 SQL の絞り込み）＋通し試験＋単体試験

## API（Authorization: Bearer <合言葉>）
- 合言葉は2種類：書き込みもできる `t_…`、読むだけの閲覧専用キー `v_…`。サーバーには SHA-256 のハッシュだけを保存
- 読み取り（両方）: GET /v1/status, /v1/today?date=, /v1/deadlines?days=, /v1/courses, /v1/sessions?from=&to=, /v1/bulletins?untriaged=1, /v1/materials?unread=1, /v1/alerts
- 書き込み（`t_` のみ）: POST /v1/ingest {items[≤40]}, /v1/complete {ids, undo?}, /v1/complete-forms {urls}（フォームの受領メールの URL で完了にする）, /v1/triage {ids}, /v1/materials_read {ids}, /v1/log {job,result}, /v1/view-key, /v1/ics-key, /v1/ical-url {url}
- 配信: GET /ics/<key>.ics（カレンダー購読用、キーは作り直せる）

## 取り込みの仕様
- 重複判定：`source` ＋ `source_id`。`source_id` が無ければ 科目＋種別＋締切＋題名（正規化）
- iCal と収集スクリプトの重複：同じ日（日本時間）で、前置き（「締切」「小テスト:」「【…】」）・空白・全角半角・括弧などの違いを除いた題名が同じ、または4文字以上で片方がもう片方を含むものは、iCal 側を入れない
- `estimated:true` は【推定】として表示し、確定の締切を上書きしない。推定どうしは早いほうを残す
- 締切の書かれていない授業ページのフォームは「要確認」（締切一覧には入れず、件数だけ知らせる）
- 同じフォーム URL が複数の科目に貼られている場合は、科目ごとに別の課題として扱う
- **締切を過ぎた未提出の課題は取り込まない**。LMS 上では出欠確認など「未提出のまま締切が過ぎる」ものが多く、通知が埋もれるため。提出済みは締切後14日まで、小テストは締切後は送らない
- 完了の印は再取り込みで消えない
- PDF 資料：保存せずブラウザの中で文字を読み、「締切・期限・提出」と日付が同じ行（または次の行）にあるものを【資料】付きの課題として送る。送るのはその行と資料名・ページだけ。「ダウンロードしないで」とある資料・15MB を超えるものは読まない。読めなかった PDF は「要確認」として知らせる。PDF の読み取りには pdf.js（Mozilla、Apache-2.0）を jsDelivr から完全性ハッシュつきで読み込む
- today の `stale`：LMS・CampusWeb の取り込みが24時間以上止まっていれば、朝の報告で知らせるために返す
- 授業ページ・お知らせの本文から、休講・オンデマンド・試験の日を読み取って授業の予定（sessions、source=lms_page）に入れる。同じ科目・同じ日は 試験 > 休講 > オンデマンド。CampusWeb に同じ科目・同じ日の行があれば表示しない（CampusWeb が正）。授業のない曜日の記述、補講・振替（時刻が分からない）、前にあった記述が消えたときは登録せず「要確認」として知らせる

## 無料枠・負荷への対策
- 1回 40 件まで、変わった行だけ書く
- 利用者ごと 60回/分（Rate Limiting）＋書き込み上限（1人1日 `DAILY_ROWS` 行）
- 形の合わない合言葉・ICS キーは DB を見る前に 401 / 404
- iCal は毎分数人ずつ取得（`ICAL_BATCH`）、1回 2MB まで、締切の近い順に上限件数まで（残りは次の回）。失敗3回で利用者に知らせる
- iCal URL は AES-GCM で暗号化（Secret `ICAL_KEY`）

## 自分で動かす
1. `npm i`
2. `wrangler.toml` の `database_id` を自分の D1 に置き換える（`npx wrangler d1 create tuat_dist`）
3. `npx wrangler d1 migrations apply tuat_dist --local`
4. `.dev.vars` に `ICAL_KEY=<base64 の32バイト>` を書く
5. `npm test`

## 問い合わせ
Instagram [@kadai_wasurenai](https://www.instagram.com/kadai_wasurenai/) の DM へ。

## 取り扱い
- LMS の資料ファイルは保存しない（一覧と、PDF から読んだ締切の行だけ）。「ダウンロードしないで」と書かれた資料は対象外
- 閲覧専用キーも、持っている人は締切や掲示を読めます。Space などで他の人と共有しないでください
