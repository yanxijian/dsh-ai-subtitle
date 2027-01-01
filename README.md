# dsh-ai-subtitle

**简体中文** · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

[![hygiene](https://github.com/yanxijian/dsh-ai-subtitle/actions/workflows/hygiene.yml/badge.svg)](https://github.com/yanxijian/dsh-ai-subtitle/actions/workflows/hygiene.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![npm](https://img.shields.io/npm/v/dsh-ai-subtitle.svg)](https://www.npmjs.com/package/dsh-ai-subtitle)
[![Node](https://img.shields.io/badge/Node-22%2B-brightgreen.svg)](https://nodejs.org/)

DeepSeek Harness（DSH）的字幕插件，把日语视频转成中日双语 SRT。插件在指定目录内安装所需的全部运行时（ffmpeg、CPython、PyTorch、transformers），无需预先安装 Python、ffmpeg 或模型。

```
视频/音频 ──ffmpeg──▶ 16 kHz wav ──能量 VAD + Whisper──▶ asr.json（每句一条，含起止时间）
           ──分句──▶ cues.json（碎片区间，可编辑）──▶ 覆盖率校验 ──▶ subtitles.srt
```

## 功能

- **运行时自举**：静态 ffmpeg 与 ffprobe、CPython 3.12、虚拟环境、PyTorch（CUDA 12.8）与 transformers，全部位于指定目录内；删除该目录即完成卸载。
- **下载源测速**：ffmpeg、Python、PyPI、模型四组各测一次，仅当国际源实际快 1.5 倍以上时启用，否则使用国内镜像。
- **日语识别**：kotoba-whisper-v2.0，能量 VAD 先切分语音段，CUDA 不可用时回退 CPU 并在日志中说明。转写后会合并证据明确的回卷重复片段，并在高置信时清理孤立的短促幻听；清理明细写入 `asr.json` 的 `diagnostics.cleanup`。
- **后台任务**：显示进度、阶段与日志尾部；运行中的任务可以取消，取消会终止整个进程树。
- **项目管理**：置顶、隐藏；删除时可选仅移除引用或连同本地文件删除。
- **cue 编辑**：修改日文与中文、拆分、与下一条合并、起止时间按 0.1 秒调整、恢复自动时间。
- **SRT 导出**：UTF-8 BOM 与 CRLF 行尾，导出前校验碎片覆盖率。
- **自动翻译**：按批调用 DSH 已配置的模型，带上术语表与你的意见；模型不可用时仍可手动粘贴译文。
- **背景与术语**：项目级标签与说明会随每次翻译进入提示词；术语表可导入导出 CSV，并支持误听修正。
- **校对日文**：翻译前可选校正识别错误（同音字、漏字、断句），并报告改动了多少条。
- **AI 通读全片**：可选先让模型通读整份转写，生成全片内容梗概、人物、专名与疑点（`overview.json` / `overview.md`），再带着全片语境逐批校正日文并翻译；不需要用户懂日语，也可单独点「AI通读全片」。重新生成梗概时，会把旧梗概中已记录的人物、别名和术语作为候选线索，并要求按当前转写重新核对；校对阶段会额外附上全片术语速查，帮助识别被听错的人名、作品名和固定说法。
- **项目目录**：默认在「文档」下，可自定义并迁移现有项目；可一键在资源管理器中打开。
- **最近使用**：浏览媒体时可展开最近用过的文件与文件夹。
- **逐条删除**：不需要的行直接删除（内部记为跳过段），不影响覆盖率与导出。
- **文件浏览**：内置文件浏览器，提供快捷位置并记住上次访问的目录。
- **跨项目术语库**：常用人名、术语和背景模板存成一份共享库，翻译时自动并入；项目里的条目优先。
- **质量报告**：一次扫出空中文、过短/过长、假名混入、比例异常、几乎同时重复、相邻条目首尾回卷和疑似说话人变化的条目。若项目里存在可选的声纹侧车 `speakers.json`，还会把跨匿名簇或 `mixed` 的片段标为 `speaker_mix`，并显示具体原因。
- **AI 识别复核**：对低文字密度、长时低密度和有语音无字幕的可疑段定向复听，再由模型逐条复核。默认复听 24 段，可用 `subtitle_review` 的 `maxSuspects` 调到最多 60；已有较少结果时会在显式提高上限后重跑。按“预计缺失字幕秒数”从全片挑选并合并同一段音频的重复候选，避免长节目只审前几分钟。冲突的改法会跳过并说明（包括面板逐条采用时）；替换时若带入前后字幕，会裁掉重复文字并清理时间重叠的近似重复碎片。
- **整理与智能拆分**：「整理字幕」合并过短句、拆开过长句；「智能拆分」让模型按语义和说话人转折重新分段，并参考转写时检测到的说话人变化候选。
- **导出到视频目录**：与视频同名，已存在时按 Windows 方式改名为 `(1)`、`(2)`。
- **节省空间**：转写后可删除项目里的 `audio.wav`，识别结果和字幕保留。

尚未实现：ASS 导出（带样式的字幕）。

## 使用流程

面板底部有「使用说明」，点开是同样的一段流程；这里给第一次使用的人：

1. **安装运行时**（只做一次）：点「安装运行时」，下载 ffmpeg、Python、PyTorch（约 3 GB）。有 NVIDIA 显卡自动用 CUDA，没有则用 CPU；可以勾选同时下载 Whisper 模型（约 1.6 GB）。
2. **转写**：选择视频或音频，点开始。任务卡显示进度、可取消；完成后项目进入列表。
3. **翻译**：打开项目 → 选模型 → 「自动翻译本批」或「自动翻译全部剩余」。想同时修正识别错误，默认勾选「AI 先通读全片，再校正日文」：若还没有全片摘要，会先通读整片，再带着内容梗概、人物与专名逐批校正日文；「并发翻译」默认关闭，需要更快时可以打开。
4. **校对与修改**：「逐条修改」可改日文/中文、拆分合并、按 0.1 秒微调时间、删除不需要的行；给某条或整批写意见后「保存意见并重译本批」。
5. **导出**：点「导出字幕」得到项目目录里的 `.srt`；点「导出到视频目录」会写一份与视频同名的字幕，播放器可直接加载。

「背景与术语」里的标签和说明会随每次翻译交给模型，适合写人名、作品名和节目风格；术语表支持粘贴 CSV 导入，也可以导出。工具栏的「AI通读全片」可以单独生成或刷新全片摘要，结果同时保存为可读的 `overview.md`。

### 注意事项

- 仅支持 Windows，需要 DSH 0.2.1 及以上；
- 转写在本机完成；翻译只把你选中的字幕文本发给你在 DSH 里选择的模型服务；
- 插件不保存 API key，模型凭证由 DSH 管理；
- 项目默认在「文档\\DshSubtitle\\projects」，可在面板里更改或直接打开；
- 数小时的视频转写较慢，建议先转写完再分几批翻译；
- 面板接口只接受来自 DSH 页面的同源请求，其他程序直接调用会被拒绝；
- 删除项目时可选「仅从列表移除」或「连本地文件一起删除」，后者不可撤销。

## 安装

```sh
dsh plugin --profile <profile> add dsh-ai-subtitle
```

桌面用户也可以在 **Plugins → Add plugin** 中安装。插件 id 为 `dsh-ai-subtitle`，安装后左侧导航出现「字幕工作台」。

从本地检出安装：

```sh
dsh plugin --profile <profile> add link:/path/to/dsh-ai-subtitle
```

本仓库同时是 DSH bundle，由 `package.json` 的 `dsh.bundle.patch` 与 `cordis.patch.yml` 声明。
## 界面

面板注册为 DSH 主面板与左侧导航入口，同时提供设置分区和右侧栏标签。自上而下：

- 主面板内容超出可视高度时可在页面内滚动；项目列表另有独立滚动区；「术语库」和「使用说明」位于页头右上角，首次使用提示在顶部状态卡内。
- **状态**：运行时目录、是否就绪、各组件徽章（绿色为本插件安装、蓝色为外部路径、黄色为缺失）。点击徽章可重新安装或指定已有目录；本插件安装的组件带 `×`，可单独删除。
- **运行时**（默认折叠）：安装与修复、是否同时下载模型、整体迁移、下载源及其测得速率（可重新测速）。
- **转写**：媒体路径与「浏览」按钮，随后开始转写。
- **任务**：进度条、阶段、日志尾部；运行中的任务右侧有「取消」。
- **项目**：置顶、显示已移除、删除（仅移除引用或连本地文件一起删除），可更改或打开项目目录；打开项目后可在弹窗中自动翻译、逐条修改（含删除）、导出字幕。项目详情弹窗的滚动内容与滚动条之间留有间距。
- **说话人（实验）**：工具栏「说话人」读取项目里的 `speakers.json`，显示匿名簇与话轮，可人工填写角色/声优名字；名字只保存到该项目，不会根据声音自动推断身份。

## Agent 工具

| 工具 | 作用 |
|---|---|
| `subtitle_status` | 运行时目录、各组件状态、最近任务 |
| `subtitle_install` | 安装或修复运行时（`installDir`、`withModel`） |
| `subtitle_transcribe` | 转写视频或音频，产出 `asr.json` |
| `subtitle_job` | 查询任务进度与结果（`waitSeconds` 可阻塞等待） |
| `subtitle_export` | 由 `asr.json` 与 cue 文件导出双语 SRT（校验覆盖率） |
| `subtitle_review` | 分批校对：取批次、回填译文、校验覆盖率与术语（见 [docs/REVIEW.md](docs/REVIEW.md)） |
| `subtitle_glossary` | 术语表：查看、导出为 CSV、从文件或在线链接导入并合并 |

## 数据与接口

面板通过本地 JSON 路由取数（`/dsh-ai-subtitle/api/…`）：`status`、`job`、`job/cancel`、`projects`、`project`、`install`、`transcribe`、`pin`、`restore`、`delete`、`import-cues`、`save-cues`、`export`、`fs/list`、`fs/places`、`fs/pick`、`runtime/probe`、`runtime/remove`、`runtime/use-path`、`runtime/clear-path`、`runtime/migrate`、`debug`。这些路由仅监听本机，不经过 DSH 的 `/api` 鉴权，适用于本机使用。

## 运行时目录

默认 `%LOCALAPPDATA%\DshSubtitle`，安装时可指定其他目录。

```
<root>/
  bin/          ffmpeg.exe  ffprobe.exe
  python/       官方安装器安装的 CPython 3.12
  venv/         虚拟环境（torch、transformers）
  models/       Hugging Face 模型缓存（HF_HOME）
  projects/     每次转写一个目录：audio.wav、asr.json、meta.json、cues.json、subtitles.srt
  cache/        下载缓存
  logs/         client.log（面板诊断日志）
  state.json    下载源、后端、CUDA 探测结果、路径覆盖、上次项目
  registry.json 项目置顶与隐藏状态
  runtime.json  本插件安装标记
```

所有大体积依赖都位于 `<root>` 内，删除该目录即可完全卸载。插件不写入 DSH profile，也不修改用户已有的 Python 环境。迁移后会在 `%LOCALAPPDATA%\DshSubtitle.location.json` 留下指向新位置的指针。

## 命令行工具

`scripts/` 下提供可脱离 DSH 使用的辅助脚本：

- `install-cli.js`：`node scripts/install-cli.js [root] [--with-model]`，直接运行安装器；
- `build_srt.js`、`qa_cues.js`：由 `asr.json` 与 cue 文件导出或校验 SRT；
- `split_fragments.py`：把碎片切成若干块，便于分批校对；
- `patch_cues.js`：按 `patch.json` 做确定性删改，使项目文本与代码分离；
- `check-client.mjs`：检查 `client.js` 语法并核对顶层声明快照，防止误删声明导致面板无法渲染。
- `python/speaker_sidecar.py`（实验）：可选生成匿名声纹簇 `speakers.json`；需要单独安装动漫领域声纹依赖，说明见 [docs/SPEAKER_SIDECAR.md](docs/SPEAKER_SIDECAR.md)。

## 已知限制

- **仅 Windows**：ffmpeg 静态包与路径处理按 Windows 实现。
- **段级时间戳**：transformers 5.x 与 kotoba-whisper 的 `return_timestamps="word"` 会抛出 `IndexError`，因此每条碎片只有起止时间，没有逐词时间。
- **翻译依赖已配置的模型**：插件通过 DSH 的模型服务自动翻译，不需要另外配置 API key；模型不可用时仍可手动粘贴。
- **自动清理只用文本与时间**：短促幻听规则不读取音频置信度。转写流程默认启用强隔离模式：在 A/B 规则（单条前后各至少 1.5s；连续应答组组后至少 2.0s）之外，还对前后各至少 3.0s 的孤立短应答、组后至少 3.0s 的连续短应答组执行 C/D 规则；其余仅列为可疑项。`subtitle_transcribe` 可用 `autoCleanup:false` 关闭回卷合并与幻听清理、保留原始转写，或用 `strongIsolation:false` 只关闭 C/D；Python worker 对应 `--no-auto-cleanup` / `--no-strong-isolation`。面板「转写」卡片的“转写后处理”提供这三个开关（自动清理、强隔离、说话人变化提示），默认与工具一致；需要谨慎时可关闭强隔离或全部清理。
- **自动去重刻意保守**：只合并时间确实重叠、没有额外前导词、重叠足够长且中间没有其他碎片的一对一回卷；包含型重复、相同短句和带前导差异的片段会保留，交给校对、质量报告与人工合并，避免误删真实重复或改变断句。较宽的合并仍保留在 `python/overlap.py` 的默认 API 中，供离线清理或有复核的流程使用。
- **梗概与专名仍需复核**：全片通读是辅助信息，人物和术语可能遗漏或写错，且生成质量会随模型波动；重要人名、主题词和固定说法最好写进项目术语表、误写修正或意见，再在质量报告与逐条编辑里确认。
- **识别复核是证据，不是答案**：定向复听也可能受音乐、实况喊声、角色音和窗口影响；中置信的整句插入/替换尤其可能带入相邻台词或误听。默认只自动应用高置信修正，`medium` 项建议逐条审阅；扩容到 36/48 段能提高全片覆盖，但会增加耗时和待判断项目。自动拆条优先在句读/词边界切分，极端长条仍可能落在次优位置，时间仍按字数比例分配，关键处建议人工核对时间轴。当日文词级单元少于中文时，会改为合并中文分段来对齐，可能保留较长的单条显示时间，以避免空日文条或拆坏日文词。
- **说话人变化只是候选**：检测基于 MFCC、基频与能量变化，可能漏报也可能误报；不会自动改文本，只在质量报告与智能拆分提示里给出高置信候选（评分 ≥ 0.85）。`subtitle_transcribe` 可用 `speakerCheck:false`（Python worker 为 `--no-speaker-check`）跳过该分析；分析失败只记录提示，不会让转写任务失败。
- **声纹簇仍是实验能力**：`python/speaker_sidecar.py` 生成的匿名簇在角色音、背景音乐/音效、重叠语音和短句上并不稳定，不能自动命名角色或声优；质量报告会读取 `speakers.json` 的 `speaker_mix` 提示，面板可做基础人工命名，但侧车生成仍需命令行，话轮尚未接入智能拆分。可选依赖和输出格式见 [docs/SPEAKER_SIDECAR.md](docs/SPEAKER_SIDECAR.md)。
- **界面语言**：面板目前只有简体中文；插件入口的标题与说明提供中英两版。
- 首次安装约 3 GB（CUDA 版 PyTorch 与模型），需要稳定网络。

## 开发

`/plugins/<package>/client.js` 以 immutable 缓存提供，revision 取自文件 mtime 与大小，因此修改 `client.js` 后必须重新加载插件（`remove_bundle` + `install_bundle`，或重启 DSH）；仅刷新页面会继续使用旧 bundle。面板标题中的 `ui-…` 标记可用于确认当前运行的版本。

后续计划见 [docs/PLAN.md](docs/PLAN.md)。

质量与校对的通用原则、改进优先级和交付检查清单见 [docs/QA_GUIDELINES.md](docs/QA_GUIDELINES.md)。

清理与检测模块、以及恢复的运行时/安装器/API/存储/客户端回归测试都不依赖模型或真实项目音频：Python 侧用运行时 venv 的 Python 运行
`python -m unittest tests.test_audit tests.test_worker tests.test_overlap tests.test_hallucination tests.test_hallucination_strong tests.test_speaker tests.test_audit_selection tests.test_speaker_sidecar`，
Node 侧运行 `node --test tests/api.test.mjs tests/audit.test.mjs tests/client-lifecycle.test.mjs tests/client.test.mjs tests/cues.test.mjs tests/installer.test.mjs tests/overview.test.mjs tests/punct.test.mjs tests/resplit.test.mjs tests/resume.test.mjs tests/review.test.mjs tests/runtime.test.mjs tests/storage.test.mjs tests/test_audit_apply.mjs tests/test_cues.mjs tests/test_quality.mjs tests/test_resplit.mjs tests/test_overview.mjs tests/test_prompt.mjs tests/test_speakers.mjs`。说话人、审计和拆条测试使用合成信号或虚构文本，不依赖真实项目。

## 许可

MIT。运行时组件保留各自许可：ffmpeg（npm 镜像静态包或 gyan.dev）、CPython（PSF）、PyTorch（BSD-3）、transformers（Apache-2.0）；默认模型 [`kotoba-tech/kotoba-whisper-v2.0`](https://huggingface.co/kotoba-tech/kotoba-whisper-v2.0) 以模型卡为准。
