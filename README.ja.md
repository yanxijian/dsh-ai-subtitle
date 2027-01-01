# dsh-ai-subtitle

**日本語** · [简体中文](README.md) · [English](README.en.md) · [한국어](README.ko.md)

[![hygiene](https://github.com/yanxijian/dsh-ai-subtitle/actions/workflows/hygiene.yml/badge.svg)](https://github.com/yanxijian/dsh-ai-subtitle/actions/workflows/hygiene.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![npm](https://img.shields.io/npm/v/dsh-ai-subtitle.svg)](https://www.npmjs.com/package/dsh-ai-subtitle)
[![Node](https://img.shields.io/badge/Node-22%2B-brightgreen.svg)](https://nodejs.org/)

<!-- translated-from: README.md sha256:c399e32c7af6 -->

DeepSeek Harness（DSH）の字幕プラグインです。日本語動画を日中バイリンガルの SRT に変換します。必要なランタイム（ffmpeg、CPython、PyTorch、transformers）は指定ディレクトリにすべて導入されるため、Python・ffmpeg・モデルを事前に用意する必要はありません。

```
動画/音声 ──ffmpeg──▶ 16 kHz wav ──エネルギーVAD + Whisper──▶ asr.json（発話ごとに1件、開始・終了時刻つき）
          ──文分割──▶ cues.json（フラグメント範囲、編集可能）──▶ 被覆検証 ──▶ subtitles.srt
```

## 機能

- **ランタイム自動導入**：静的 ffmpeg と ffprobe、CPython 3.12、仮想環境、PyTorch（CUDA 12.8）、transformers を 1 つのディレクトリに導入します。そのディレクトリを削除すればアンインストール完了です。
- **ダウンロード元の実測**：ffmpeg、Python、PyPI、モデルの 4 系統を導入時に測定し、国際ソースは実測で 1.5 倍以上速い場合のみ使用します。それ以外は国内ミラーを使います。
- **日本語認識**：kotoba-whisper-v2.0 を使用し、エネルギー VAD で音声区間を先に分割します。CUDA が使えない場合は CPU に切り替え、その理由をログに残します。転写後は根拠のある巻き戻り重複をまとめ、孤立した短い幻聴を自動除去します（詳細は `asr.json` の `diagnostics.cleanup`）。
- **バックグラウンド処理**：進捗、フェーズ、ログ末尾を表示します。実行中のタスクはキャンセルでき、プロセスツリー全体を終了します。
- **プロジェクト管理**：ピン留め、非表示、参照のみ削除・ローカルファイルごと削除の 2 種類。
- **キュー編集**：日本語と中国語のテキスト編集、分割、次のキューとの結合、開始・終了時刻の 0.1 秒調整、自動時刻への復元。
- **SRT 出力**：UTF-8 BOM と CRLF、出力前にフラグメント被覆を検証します。
- **自動翻訳**：DSH に設定済みのモデルへバッチ単位で送信し、用語集とあなたの意見を添えます。モデルが使えない場合は手動貼り付けも可能です。
- **背景と用語**：プロジェクト単位のタグと説明を毎回の翻訳プロンプトに含めます。用語集は CSV で入出力でき、聞き間違いの修正にも対応します。
- **日本語の校正**：翻訳前に認識誤り（同音異義語・抜け・句切り）を校正でき、変更件数を報告します。
- **全編の事前読み込み**：必要に応じてモデルが先に転写全体を読み、あらすじ、人物、作品、用語、話題、口調、聞き間違いの疑いを `overview.json` / `overview.md` に保存します。その後の日本語校正バッチはすべてこの文脈を使います。日本語が分からなくても使え、ツールバーの「AI 全編通読」から単独で実行することもできます。
- **AI 認識監査**：文字密度が低い区間、長い低密度区間、音声はあるのに字幕が無い区間を複数ウィンドウで再聴取し、全編概要とともにモデルが確認します。既定の 24 区間は `maxSuspects` で最大 60 まで増やせ、全編を優先度で選ぶため冒頭だけを監査しません。
- **話者ヒント（実験的）**：任意の読み取り専用サイドカー `python/speaker_sidecar.py` が匿名の声紋クラスターを `speakers.json` に出力します。パネルでクラスターと話者ターンを表示し、手動で名前を保存できます。自動で話者を特定したり字幕を書き換えたりしません。
- **プロジェクトフォルダー**：既定は「ドキュメント」配下。変更と既存プロジェクトの移行ができ、エクスプローラーで開けます。
- **最近使った項目**：メディア選択時に最近のファイルとフォルダーを展開できます。
- **行の削除**：不要な行は削除（内部的にはスキップ）でき、カバレッジと書き出しに影響しません。
- **ファイル参照**：内蔵ブラウザ。クイック位置を備え、前回のディレクトリを記憶します。

未実装：ASS 出力（スタイル付き字幕）。

## 使い方

共通の用語集（人名・用語・背景テンプレート）はプロジェクトをまたいで共有され、翻訳時に自動で統合されます。品質レポートは空欄・短すぎる行・長すぎる行・かなの混入・長さの比率・ほぼ同時の重複・隣接行の末尾重複・高信頼度の話者変化候補を一覧し、任意の `speakers.json` があれば匿名クラスターの混在を `speaker_mix` として表示します。「整理」は短い行をまとめ、長い行を句読点と語の境界を優先して分け、「スマート分割」は意味と話者の切り替わりで再分割します（話者変化候補も参考にします）。字幕は動画と同じフォルダに同じ名前で書き出せ（既存は `(1)`、`(2)` に改名）、文字起こし後の `audio.wav` は削除して容量を空けられます。

パネル下部の「使用説明」から同じ流れを開けます。初回は次の順番で：

1. **ランタイムをインストール**（一度だけ）：ffmpeg、Python、PyTorch を約 3 GB ダウンロード。NVIDIA GPU があれば CUDA、なければ CPU。Whisper モデル（約 1.6 GB）を同時に落とすこともできます。
2. **文字起こし**：動画または音声を選んで開始。タスクカードに進捗が出て、キャンセルも可能。完了するとプロジェクトが一覧に追加されます。転写カードの「後処理」では自動クリーンアップ、強隔離（孤立した短い応答を追加で除去）、話者変化の検出を切り替えられます（既定はすべてオン）。
3. **翻訳**：プロジェクトを開き、モデルを選んで「このバッチを翻訳」または「残りをすべて翻訳」。既定では「AI が全編を読んでから日本語を校正」にチェックされています。全編の要約がまだ無ければ、まずモデルが転写全体を読み、あらすじ・人物・固有名で各バッチを校正しながら翻訳します。「並行翻訳」は既定でオフ、速さが必要ならオンにします。
4. **校正・編集**：「行ごとに編集」で日本語・中国語の修正、分割・結合、0.1 秒単位の時間調整、不要な行の削除ができます。各行やバッチへの意見は「意見を保存して再翻訳」で反映されます。
5. **書き出し**：「字幕を書き出し」で動画と同名の `.srt` ができます。

「背景と用語」のタグと説明は毎回の翻訳プロンプトに含まれます。人名・作品名・番組の雰囲気はここに書いてください。用語集は CSV の貼り付け取り込みと書き出しに対応しています。ツールバーの「AI 全編通読」から `overview.md` を単独で生成・更新できます。

### 注意

- Windows のみ、DSH 0.2.1 以上；
- 文字起こしはローカルで実行されます。翻訳は選んだ字幕テキストだけを DSH で設定したモデルサービスへ送ります；
- API key は保存しません（認証情報は DSH が管理）；
- プロジェクトは既定で「ドキュメント\\DshSubtitle\\projects」。パネルから変更・オープンできます；
- 数時間の動画は時間がかかるため、先に文字起こしを済ませてから分割して翻訳するのがおすすめです；
- パネルの API は DSH ページからの同一オリジン要求のみ受け付けます。他のプログラムからの直接呼び出しは拒否されます。
- プロジェクト削除は「一覧から外す」と「ローカルファイルも削除」を選べます。後者は元に戻せません。

## 導入

```sh
dsh plugin --profile <profile> add dsh-ai-subtitle
```

デスクトップ版では **Plugins → Add plugin** からも導入できます。プラグイン id は `dsh-ai-subtitle` です。
導入後、左ナビゲーションに「字幕工作台」が表示されます。

ローカルのチェックアウトから導入する場合：

```sh
dsh plugin --profile <profile> add link:/path/to/dsh-ai-subtitle
```

本リポジトリは DSH bundle でもあり、`package.json` の `dsh.bundle.patch` と `cordis.patch.yml`
で宣言しています。
## パネル

DSH のメインパネルと左ナビゲーションの項目として登録され、設定セクションと右サイドバーのタブも提供します。上から順に：

- **状態**：ランタイムのディレクトリ、準備状況、コンポーネントごとのバッジ（緑は本プラグインが導入、青は外部パス、黄は未導入）。バッジをクリックすると再導入または既存ディレクトリの指定ができ、本プラグインが導入したものは `×` で個別に削除できます。
- **ランタイム**（既定では折りたたみ）：導入と修復、モデルの同時取得、全体の移行、ダウンロード元と実測速度（再測定可能）。
- **文字起こし**：メディアのパスと「参照」ボタン。
- **タスク**：進捗バー、フェーズ、ログ末尾。実行中は「キャンセル」。
- **プロジェクト**：ピン留め、非表示の表示、削除（参照のみ、またはローカルファイルごと）。プロジェクトを開くとダイアログで SRT 出力、`cues.json` の取り込み、キュー編集とプレビューができます。

## エージェント向けツール

| ツール | 役割 |
|---|---|
| `subtitle_status` | ランタイムのディレクトリ、コンポーネントの状態、最近のタスク |
| `subtitle_install` | ランタイムの導入または修復（`installDir`、`withModel`） |
| `subtitle_transcribe` | 動画または音声を `asr.json` に書き出す |
| `subtitle_job` | タスクの進捗と結果（`waitSeconds` で待機） |
| `subtitle_export` | `asr.json` とキュー定義から SRT を出力（被覆を検証） |
| `subtitle_review` | バッチ校正：バッチ取得、返却行の反映、被覆と用語の検証（[docs/REVIEW.md](docs/REVIEW.md)） |
| `subtitle_glossary` | 用語集：表示、CSV 出力、ファイルまたはオンライン URL から取り込み・統合 |

## データと API

パネルはローカルの JSON API（`/dsh-ai-subtitle/api/…`）を使用します：`status`、`job`、`job/cancel`、`projects`、`project`、`install`、`transcribe`、`pin`、`restore`、`delete`、`import-cues`、`save-cues`、`export`、`fs/list`、`fs/places`、`fs/pick`、`runtime/probe`、`runtime/remove`、`runtime/use-path`、`runtime/clear-path`、`runtime/migrate`、`debug`。これらのルートは localhost のみで待ち受け、DSH の `/api` 認証を通りません。ローカル利用を前提としています。

## ランタイムのディレクトリ

既定は `%LOCALAPPDATA%\DshSubtitle` で、導入時に別のディレクトリを指定できます。

```
<root>/
  bin/          ffmpeg.exe  ffprobe.exe
  python/       公式インストーラで導入した CPython 3.12
  venv/         仮想環境（torch、transformers）
  models/       Hugging Face のキャッシュ（HF_HOME）
  projects/     文字起こしごとのディレクトリ：audio.wav、asr.json、meta.json、cues.json、subtitles.srt
  cache/        ダウンロードのキャッシュ
  logs/         client.log（パネルの診断ログ）
  state.json    ダウンロード元、バックエンド、CUDA の測定結果、パスの上書き、前回のプロジェクト
  registry.json ピン留めと非表示の状態
  runtime.json  本プラグインが導入したことを示すマーカー
```

大きな依存はすべて `<root>` 内にあり、削除すればアンインストールできます。DSH のプロファイルには書き込まず、既存の Python 環境も変更しません。移行後は新しい場所を指すポインタを `%LOCALAPPDATA%\DshSubtitle.location.json` に残します。

## コマンドラインツール

`scripts/` には DSH なしで使える補助スクリプトがあります：

- `install-cli.js`：`node scripts/install-cli.js [root] [--with-model]` でインストーラを実行；
- `build_srt.js`、`qa_cues.js`：`asr.json` とキュー定義から SRT を出力・検証；
- `split_fragments.py`：フラグメントを分割して分割校正に回す；
- `patch_cues.js`：`patch.json` に基づく決定的な削除・置換（プロジェクトのテキストをコードから分離）；
- `check-client.mjs`：`client.js` の構文とトップレベル宣言のスナップショットを照合し、宣言の消失によるパネル不動作を防ぎます。

## 既知の制限

- **Windows のみ**：ffmpeg のパッケージとパス処理は Windows を前提としています。
- **区間単位の時刻**：transformers 5.x と kotoba-whisper の `return_timestamps="word"` は `IndexError` を送出するため、フラグメントごとの開始・終了時刻のみで、単語単位の時刻はありません。
- **翻訳は設定済みモデルに依存**：DSH のモデルサービスを呼ぶため API key の追加設定は不要です。
  モデルが使えない場合は手動貼り付けに切り替えられます。
- **自動クリーンアップはテキストと時刻のみ**：短い幻聴の判定は音声の信頼度を読みません。既定の強隔離は、前後とも 3.0 秒以上の孤立した短い応答や、後ろに 3.0 秒以上の静けさがある連続短応答にも C/D 規則を適用します。`autoCleanup:false` で全体を、`strongIsolation:false` で C/D だけを無効にできます（パネルのスイッチ、`--no-auto-cleanup` / `--no-strong-isolation` も同等）。
- **認識監査は根拠であり正解ではない**：再聴取は音楽、笑い、キャラクター声、ウィンドウ選択の影響を受けます。自動適用は高信頼度のみで、中程度の置換・挿入は 1 件ずつ確認してください。
- **話者ヒントは候補**：MFCC・ピッチ・エネルギーによる検出は見逃しや過検出があります。品質レポートとスマート分割のヒントにだけ使われ、字幕は変更しません。声紋サイドカーは実験的で独自の依存が必要です（`requirements-speaker.txt`）。
- **パネルの言語**：パネルは簡体字中国語のみです。プラグイン入口のタイトルと説明は英語・中国語の二言語です。
- 初回導入は約 3 GB（CUDA 版 PyTorch とモデル）で、安定した回線が必要です。

## 開発

`/plugins/<package>/client.js` は immutable キャッシュで配信され、revision はファイルの mtime とサイズから決まります。`client.js` を変更したらプラグインを再読み込み（`remove_bundle` + `install_bundle`、または DSH の再起動）してください。ページを再読み込みするだけでは古い bundle が使われます。パネル上部の `ui-…` が実行中のビルドです。

今後の予定は [docs/PLAN.md](docs/PLAN.md) にあります。

品質・校正の原則と改善優先度は [docs/QA_GUIDELINES.md](docs/QA_GUIDELINES.md) にあります。

クリーンアップ/検出モジュールと復元したランタイム・インストーラー・API・ストレージ・クライアントの回帰テストは、モデルや実プロジェクト音声を必要としません。Python：
`python -m unittest tests.test_audit tests.test_worker tests.test_overlap tests.test_hallucination tests.test_hallucination_strong tests.test_speaker tests.test_audit_selection tests.test_speaker_sidecar`。
Node：
`node --test tests/api.test.mjs tests/audit.test.mjs tests/client-lifecycle.test.mjs tests/client.test.mjs tests/cues.test.mjs tests/installer.test.mjs tests/overview.test.mjs tests/punct.test.mjs tests/resplit.test.mjs tests/resume.test.mjs tests/review.test.mjs tests/runtime.test.mjs tests/storage.test.mjs tests/test_audit_apply.mjs tests/test_cues.mjs tests/test_quality.mjs tests/test_resplit.mjs tests/test_overview.mjs tests/test_prompt.mjs tests/test_speakers.mjs`。

## ライセンス

MIT。ランタイムの構成要素はそれぞれのライセンスに従います：ffmpeg（npm ミラーの静的パッケージまたは gyan.dev）、CPython（PSF）、PyTorch（BSD-3）、transformers（Apache-2.0）。既定モデル [`kotoba-tech/kotoba-whisper-v2.0`](https://huggingface.co/kotoba-tech/kotoba-whisper-v2.0) はモデルカードに従います。
