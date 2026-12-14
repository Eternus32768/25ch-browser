# 2.5ちゃんねる専用ブラウザ — Cloudflare Workers（月額$0）＆ スマホPWA デプロイ手順

このプロジェクトは **1つのコードベースで2つのモード** に対応しています。
- **ローカル/VMモード** (`npm start`): Node.js Express + `gdrive` CLI で Google Drive 同期
- **Cloudflare Workersモード** (`npm run cf:deploy`): Cloudflare Workers（Static Assets + APIプロキシ）+ **ブラウザ直接 Google Drive API（OAuth）** + **スマホPWA**

---

## ステップ 1：Cloudflare Workers にデプロイ（無料・所要3分）

1. [Cloudflare](https://dash.cloudflare.com/) の無料アカウントを作成（クレカ不要）。
2. このフォルダ（`25ch-browser/`）で以下を実行：
   ```bash
   npx wrangler login
   npm run cf:deploy
   ```
   （※GitHubリポジトリに置いて Cloudflare Dashboard → **Workers & Pages** → **Create** → **Import a repository** でも自動デプロイ可能です）
3. デプロイ完了後に発行される URL（例：`https://25ch-browser.<あなたのサブドメイン>.workers.dev`）を控えます。

---

## ステップ 2：Google Drive API 用 OAuth クライアントID作成（無料・審査不要・所要5分）

1. [Google Cloud Console](https://console.cloud.google.com/) で新しいプロジェクトを作成（例：`25ch-browser`）。
2. **「APIとサービス」→「ライブラリ」** で **`Google Drive API`** を検索して **有効にする**。
3. **「APIとサービス」→「OAuth同意画面」**（または「Google Auth Platform」）を設定：
   - ユーザータイプ：**外部（External）**
   - 公開ステータス：**テスト（Testing）のまま**（※自分専用なので審査不要）
   - **テストユーザー** に **自分のGmailアドレス** を追加
4. **「認証情報」→「認証情報を作成」→「OAuth クライアント ID」**：
   - アプリケーションの種類：**ウェブ アプリケーション**
   - **承認済みの JavaScript 生成元** に、ステップ1のURLを追加：
     - `https://25ch-browser.<あなたのサブドメイン>.workers.dev`
5. 発行された **クライアントID**（`xxxx.apps.googleusercontent.com`）をコピーします。
6. 次のどちらかで設定します：
   - **方法A（手軽）**：スマホ/PCでサイトを開き、右上の **「Drive設定」** からクライアントIDを貼り付けて「保存してログイン同期」
   - **方法B（全端末で入力不要）**：`wrangler.jsonc` の `"GOOGLE_CLIENT_ID": "ここに貼り付け"` を書き換えて `npm run cf:deploy` で再デプロイ（または Cloudflare Dashboard の Environment Variables に設定）

> **注意**: テストモードの個人用アプリのため、初回ログイン時に「このアプリはGoogleで確認されていません」と出ます。「詳細」→「（安全ではないページ）に移動」→「続行」で自分の `2.5ch/` フォルダと同期できます。

---

## ステップ 3：スマホでホーム画面に追加（PWA化）

デプロイした URL をスマホのブラウザで開きます。

- **iPhone（Safari）**：下部の共有ボタン（□↑）→ **「ホーム画面に追加」** → 追加
- **Android（Chrome）**：右上メニュー（︙）→ **「アプリをインストール」** または **「ホーム画面に追加」**

ホーム画面の「2.5ch専ブラ」アイコンから起動すると、アドレスバー無しのネイティブアプリ風の1ペインUI（下部タブ：板・メニュー / スレ一覧 / スレ本文）で使えます。

---

## ステップ 4（任意）：自分専用ロック（Cloudflare Access・月額$0）

他人からURLを見られたくない場合：
1. Cloudflare Zero Trust ダッシュボード → **Access** → **Applications** → **Add an application（Self-hosted）**
2. 自分の `25ch-browser.xxx.workers.dev` を対象にし、Policy で **Emails: 自分のメールアドレスのみ Allow** を設定（50ユーザーまで無料）。
