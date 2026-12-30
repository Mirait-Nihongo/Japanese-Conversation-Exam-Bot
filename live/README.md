# 会話試験（Live）

AIの面接官と、電話のように自然に話す日本語の会話試験。使い方は2つ。

| | 試験 | 練習 |
|---|---|---|
| 操作する人 | 先生（学生は前で声だけでやり取り） | 学生（自分のスマートフォン） |
| 始め方 | 職員の画面で、学生台帳から学生を選ぶ | 先生が作ったリンクを、学校のアカウントで開く |
| 結果 | シート「会話試験」に保存。AIの判定は仮で、先生が最終判定を入れる | 学生の画面に助言を出す。保存しない |

## しくみ

```
職員の画面（gas/ Apps Script）─ 学生台帳「公開用」を読むだけ
   │ 署名した受験票（リンク）
   ▼
会話の画面とサーバー（app/ Cloud Run）─ Gemini Live で会話 → 評価 ─→ シート「会話試験」─→ 職員の画面の「結果」
```

- Apps Script の画面ではマイクを使えないので、会話だけを別のサーバーに置く。このサーバーは学生台帳を読めない
- Gemini に渡すのは、声・会話の文字・ニックネーム。氏名と学籍番号は渡さない（学生が自分で話した内容は含まれる）
- 録音は評価のために Gemini へ一時的に送り、評価が終わったら消す。学校側にも残さない

## 評価

- **進め方**は OPI の構成を参考にする：導入 → レベルチェックと突き上げの往復 → ロールプレイ → 往復 → 終結（`app/protocol.py`）。会話の裏で別のAIが下限と上限を見立て、面接官に次の一手を伝える
- **判定**は「日本語教育の参照枠」（文化審議会国語分科会、令和3年10月12日）の記述文で行う（`app/framework.py`）。やり取り・発表と、使用領域の幅・正確さ・流ちょうさ・やり取り・一貫性の5観点。レベルは、安定して続けられた下限で決める
- 録音と文字の両方を使い、別々に2回評価する。2回が違うとき、確信度が低いときは「要確認」になる
- **ACTFL の公式 OPI ではない。** ACTFL のレベルは出さず、「OPI の結果」と呼ばない。OPI は ACTFL の登録商標

## 設置

### 1. 用意するもの
- Gemini API キー（**有料枠**。無料枠は、送った内容が Google の製品改善に使われることがある）
- 結果を入れる新しいスプレッドシート
- サーバー用のサービスアカウント。**結果のスプレッドシートだけ**を編集者で共有する。学生台帳は共有しない
- 32文字以上の合言葉。サーバーと Apps Script に同じものを入れる

```bash
openssl rand -base64 36
```

### 2. 会話のサーバー（Cloud Run）
`GEMINI_API_KEY` と `TICKET_SECRET` を Secret Manager に登録してから、`live/` で実行する。

```bash
gcloud run deploy kaiwa-shiken --source . --region asia-northeast1 --allow-unauthenticated \
  --timeout 3600 --no-cpu-throttling --memory 2Gi --concurrency 10 --max-instances 3 \
  --service-account サービスアカウントのメール \
  --set-env-vars RESULT_SHEET_URL=結果のスプレッドシートのURL \
  --set-secrets GEMINI_API_KEY=GEMINI_API_KEY:latest,TICKET_SECRET=TICKET_SECRET:latest
```

`--no-cpu-throttling` は必要。通信が切れたあとも、評価と保存を続けるため。

### 3. 職員の画面（Apps Script）
1. 結果のスプレッドシートで「拡張機能」→「Apps Script」を開く
2. `gas/` の6つを同じ名前で入れる：`Code`・`StudentLedger`（スクリプト）、`App`・`Practice`・`Styles`（HTML）、`appsscript.json`（「プロジェクトの設定」で表示する）
3. 「プロジェクトの設定」→「スクリプト プロパティ」に次の4つを入れる。学校の中の情報なので、コードには書かない（このリポジトリは公開されている）
   - `TALK_URL`：2で出たURL
   - `TICKET_SECRET`：サーバーと同じ合言葉
   - `LEDGER_ID`：学生台帳のスプレッドシートのID
   - `STAFF_GROUPS`：使える職員のグループのアドレス。「,」で区切る
4. エディタで `checkSetup` を実行して許可する。在校生の人数が、台帳アプリと同じことを確かめる
5. ウェブアプリとして、実行＝自分、アクセス＝ドメイン内で公開する

直したあとは「デプロイを管理」→ 鉛筆 →「新バージョン」。困ったら、同じ所で1つ前のバージョンを選ぶ。

## 困ったとき

| 起きたこと | すること |
|---|---|
| 結果をシートに保存できなかった | Cloud Run のログで「未保存の試験結果」を探す。1件分がすべて入っている |
| AI判定が「評価失敗」 | 会話ログは残っているので、読んで最終判定を入れる |
| 面接官の返事が早すぎる・遅すぎる | `app/protocol.py` の `SILENCE_MS`（話し終わりとみなすまでの長さ）を変える |
| モデルが終了した | 環境変数 `LIVE_MODEL`・`DIRECTOR_MODEL`・`RATER_MODEL` で変える |

## テスト

Gemini・台帳・シートの代わりを使う。本物にはつながらない。

```bash
pip install -r requirements.txt pytest pytest-xdist httpx && python -m pytest -n 6
```
