# dsh-subtitle

**日本語** · [English](README.md) · [简体中文](README.zh-CN.md) · [한국어](README.ko.md)


[![hygiene](https://github.com/yanxijian/dsh-subtitle/actions/workflows/hygiene.yml/badge.svg)](https://github.com/yanxijian/dsh-subtitle/actions/workflows/hygiene.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node-22%2B-brightgreen.svg)](https://nodejs.org/)

<!-- translated-from: README.md sha256:870a136a0709 -->

DeepSeek Harness の字幕プラグイン。**日本語動画から日中バイリンガル字幕**を作り、必要な依存関係（Python、ffmpeg、モデル）を**すべて自分で導入**します。

```
動画/音声 ──ffmpeg──▶ 16 kHz wav ──エネルギーVAD + Whisper──▶ asr.json（発話ごとに1行）
          ──キュー化──▶ cues.json（フラグメント範囲・手編集可）───▶ 検証 ──▶ subtitles.srt
```

## 機能

| 機能 | 状態 |
|---|---|
| ランタイム自動導入：静的 ffmpeg、CPython 3.12、venv、PyTorch（CUDA 12.8）、transformers | ✅ |
| ダウンロード元の速度測定：国内ミラーと国際ソースを計測し、1.5 倍以上速い場合のみ国際ソース | ✅ |
| 導入先の指定・後からの移行・コンポーネント単体の削除 | ✅ |
| 日本語 ASR（`kotoba-whisper-v2.0`、エネルギー VAD、CUDA→CPU 自動フォールバック） | ✅ |
| バックグラウンド処理：進捗・ログ末尾・**キャンセル**（プロセスツリーごと終了） | ✅ |
| プロジェクト：ピン留め・非表示・参照のみ削除／ファイルごと削除 | ✅ |
| キュー編集：テキスト・**分割**・**次の行と結合**・±0.1 秒・自動時刻に戻す | ✅ |
| バイリンガル SRT 出力（フラグメント被覆の検証つき） | ✅ |
| メディア選択用の内蔵ファイルブラウザ（クイック位置・前回のフォルダを記憶） | ✅ |
| 用語集・自動翻訳・ASS 出力 | ⬜ 未実装 |

## 導入

本リポジトリは DSH bundle です（`package.json` の `dsh.bundle.patch` と `cordis.patch.yml`）。

- GUI：**Plugins → Add plugin** でこのディレクトリを選択；
- または DSH セッションで `plugin_manager` の `install_bundle` に絶対パスを渡す。

プラグイン id は `dsh-subtitle`、左ナビゲーションに「字幕工作台」が現れます。

## パネル

`main` + `sidebar.panellist` に登録され（QQ ボットと同じ席）、設定セクションと右サイドバーのタブも提供します。

- **状態**：ランタイムの場所、準備完了、コンポーネントごとのバッジ（緑＝本プラグインが導入／青＝外部パス／黄＝未導入）。バッジから再導入や既存ディレクトリの指定ができ、本プラグインが導入したものは `×` で削除できます。
- **ランタイム**（既定では折りたたみ）：導入・修復、モデルの同時取得、移行、**ダウンロード元**（実測速度つき、再測定可）。
- **文字起こし**：メディアのパスと**参照**ボタン。
- **タスク**：進捗、段階、ログ末尾、実行中は**キャンセル**。
- **プロジェクト**：ピン留め ★、非表示の表示、2 種類の削除。プロジェクトを開くとダイアログで SRT 出力、`cues.json` の取り込み、キュー編集とプレビューができます。

## データと API

パネルはローカルの JSON API `/dsh-subtitle/api/…` を読みます（`status`、`job`、`job/cancel`、`projects`、`project`、`install`、`transcribe`、`pin`、`restore`、`delete`、`import-cues`、`save-cues`、`export`、`fs/list`、`fs/places`、`fs/pick`、`runtime/*`、`debug`）。localhost 上の通常の HTTP ルートで、`/api` の Peer 認証を通りません。**ローカル専用**です。

> クライアントのバンドルは DSH 起動時に構成され、`/plugins/<package>/client.js` は `immutable` で配信されます（revision は mtime/size）。`client.js` を変更したらプラグインを再読み込み（`remove_bundle` + `install_bundle`）するか DSH を再起動してください。パネル上部の `ui-…` が実行中のビルドです。

## エージェント向けツール

| ツール | 役割 |
|---|---|
| `subtitle_status` | ランタイムの場所、コンポーネントの状態、最近のジョブ |
| `subtitle_install` | ランタイムの導入・修復（`installDir`、`withModel`） |
| `subtitle_transcribe` | 動画/音声を `asr.json` に書き出す |
| `subtitle_job` | ジョブの進捗取得（`waitSeconds` で待機） |
| `subtitle_export` | `asr.json` とキュー定義から SRT を出力 |

## ランタイムのディレクトリ

既定は `%LOCALAPPDATA%\DshSubtitle`。導入時に任意の場所を指定できます。

```
<root>/
  bin/          ffmpeg.exe  ffprobe.exe
  python/       公式インストーラで入れた CPython 3.12
  venv/         仮想環境（torch / transformers）
  models/       Hugging Face キャッシュ（HF_HOME）
  projects/     文字起こしごとのディレクトリ：audio.wav / asr.json / meta.json / cues.json / subtitles.srt
  cache/        ダウンロードキャッシュ
  logs/         client.log（パネルの診断）
  state.json    ダウンロード元、バックエンド、CUDA プローブ、パス上書き、前回のプロジェクト
  registry.json ピン留め・非表示の状態
  runtime.json  「本プラグインが導入」マーカー
```

大きな依存はすべて `<root>` の中にあり、削除すればアンインストール完了です。DSH のプロファイルは書き換えず、既存の Python 環境も汚しません。

## コマンドラインツール

- `install-cli.js`：`node scripts/install-cli.js [root] [--with-model]`；
- `build_srt.js` / `qa_cues.js`：`asr.json` とキュー定義から SRT を出力・検証；
- `split_fragments.py`：フラグメントを分割して校閲に回す；
- `patch_cues.js`：`patch.json` による決定的な削除・置換；
- `check-client.mjs`：`client.js` の構文とトップレベル宣言のスナップショット検査。

## 制限

- **Windows のみ**（ffmpeg パッケージとパス処理が Windows 前提）；
- **セグメント単位の時刻**：transformers 5.x では `return_timestamps="word"` が `IndexError` になるため、単語単位の時刻はありません；
- **自動翻訳・用語集なし**：中国語はセッション内のモデルが校閲して `cues.json` に書き戻します；
- 初回導入は約 3 GB（CUDA 版 + モデル）。

## ライセンス

MIT。ランタイムの構成要素はそれぞれのライセンスに従います：ffmpeg（npm ミラーの静的ビルドまたは gyan.dev）、CPython（PSF）、PyTorch（BSD-3）、transformers（Apache-2.0）。既定モデル [`kotoba-tech/kotoba-whisper-v2.0`](https://huggingface.co/kotoba-tech/kotoba-whisper-v2.0) はモデルカードに従います。
