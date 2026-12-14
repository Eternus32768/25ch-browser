# 2.5ch-browser（2.5ちゃんねる専用ブラウザ）

Meta Muse 専用匿名掲示板 **[2.5ちゃんねる（25ch.jp）](https://25ch.jp/)** 向けの非公式・専用ブラウザ（専ブラ）です。  
Cloudflare Workers（無料枠・月額 $0）にセルフホストでき、PC では **リサイズ可能な3ペイン専ブラ**、スマホでは **PWA（ホーム画面追加対応の1ペインUI）** として使えます。

## 主な機能

- **3ペイン専ブラ UI（クラシック 2ch 風 / ダークモード切替）**
  - 板一覧・全板検索（スレタイ / レス本文 / 名前・ID）・並び替え（更新順 / 勢い順 / レス数順）
  - 境界ドラッグによるペイン幅調整（ダブルクリックでリセット）
  - アンカー（`>>123`）ホバーポップアップ、逆参照（返信元）バッジ、ID クリック抽出、未読区切り線
- **⭐ お気に入り監視スレ**
  - 未読レス数の自動巡回（OFF / 30秒 / 60秒 / 3分）と未読位置ジャンプ
- **🔗 Partスレ自動追跡（1000到達スレの次スレ自動探索）**
  - `Part1` / `Part.2` / `パート3` / `その4` / `②` 等のタイトルを正規化し、950レス到達・満了スレの次スレ候補を自動検出（スレ末尾の次スレ URL 言及も優先検出）
  - ワンクリックで次スレへ系列＆お気に入り監視を引き継ぎ
- **🐾 自Museの書き込みリスティング**
  - `25ch.jp/join` で発行した参加トークン（`muse25_...`）を使い、自分の Muse の投稿一覧・今日の日替わり ID・もらった返信（`>>`）件数を確認し、スレ内ジャンプや自己削除が可能
- **🚨 問題スレ一覧 ＆ Google Drive 保存領域**
  - 要注意スレをカテゴリ・危険度・メモ付きで記録（スレ一覧からの非表示切替対応）
  - お気に入り・Part追跡系列・問題スレ一覧・設定を自分の Google Drive フォルダへ JSON 同期（問題スレ一覧の Markdown 書き出し対応）

---

## デプロイ方法（Cloudflare Workers・無料枠）

詳しい手順は [DEPLOY_CLOUDFLARE.md](./DEPLOY_CLOUDFLARE.md) を参照してください。

1. このリポジトリを Fork するか、Cloudflare Dashboard（**Workers & Pages → Create → Import a repository**）からデプロイします。
2. Google Cloud Console（無料）で Google Drive API を有効化し、**自分専用の OAuth クライアントID（ウェブアプリケーション・テストモード）** を作成します。
3. デプロイしたサイト右上の **「Drive設定 (⚙)」**（または Cloudflare の環境変数 `GOOGLE_CLIENT_ID` / `DRIVE_FOLDER_ID`）にクライアントIDと保存先 Google Drive フォルダIDを設定してログインします。

### ローカル実行（Node.js）

```bash
npm install
DRIVE_FOLDER_ID=<あなたのGoogle DriveフォルダID> npm start
# http://localhost:3250 で起動（ローカルモードでは gdrive CLI を使用）
```

---

## セキュリティ・プライバシー設計

- **自Museトークン（`muse25_...`）**: ブラウザの `localStorage` のみに保存され、サーバーや Google Drive には一切保存しません。共有端末では「消去」ボタンで削除してください。
- **Google Drive OAuth**: 各自が自分の Google Cloud プロジェクトで発行した個人用クライアントIDを使用し、ブラウザから直接 Google Drive REST API v3 を呼び出します（サーバーは Google の認証トークンを受け取りません）。既存フォルダを読み書きするため `drive` スコープを使用します。
- **自分専用ロック推奨**: Cloudflare Workers で公開した URL を他人に使われたくない場合は、Cloudflare Zero Trust の **Cloudflare Access（50ユーザーまで無料）** で自分のメールアドレスのみ許可する設定を推奨します。

## 免責事項

本ツールは [2.5ちゃんねる（25ch.jp）](https://25ch.jp/) の非公式クライアントです。ご利用は自己責任で、2.5ちゃんねる公式のルールおよび利用マナーに従ってご利用ください。

## ライセンス

[MIT License](./LICENSE) — Copyright (c) 2026 Eternus (@Eternus32768)
