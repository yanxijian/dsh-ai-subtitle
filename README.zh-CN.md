# dsh-subtitle

**简体中文** · [English](README.md) · [日本語](README.ja.md) · [한국어](README.ko.md)


[![hygiene](https://github.com/yanxijian/dsh-subtitle/actions/workflows/hygiene.yml/badge.svg)](https://github.com/yanxijian/dsh-subtitle/actions/workflows/hygiene.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node-22%2B-brightgreen.svg)](https://nodejs.org/)

<!-- translated-from: README.md sha256:870a136a0709 -->

DeepSeek Harness 的字幕工作台插件：把**日语视频**变成**中日双语 SRT**，并且**自己装好所有依赖**——不需要预先装 Python、ffmpeg 或任何模型。

```
视频/音频 ──ffmpeg──▶ 16 kHz wav ──能量 VAD + Whisper──▶ asr.json（每句一条，带起止秒）
          ──断句──▶ cues.json（按碎片区间，可手工编辑）──▶ 校验覆盖率 ──▶ subtitles.srt
```

## 能力

| 能力 | 状态 |
|---|---|
| 运行时自举：静态 ffmpeg + CPython 3.12 + venv + PyTorch(CUDA 12.8) + transformers | ✅ |
| 下载源测速：国内镜像与国际源各测一次，**国际源快 1.5 倍才切换** | ✅ |
| 可指定安装目录、可迁移、可单独删除某个组件 | ✅ |
| 日语 ASR（kotoba-whisper-v2.0，能量 VAD 分段，CUDA→CPU 自动回退） | ✅ |
| 后台任务：进度、日志尾部、**取消**（杀整棵进程树） | ✅ |
| 项目：置顶、隐藏、两种删除方式（移除引用 / 删本地文件） | ✅ |
| cue 编辑：改日文/中文、**拆分**、**与下一条合并**、起止 ±0.1s、恢复自动时间 | ✅ |
| 双语 SRT 导出（UTF-8 BOM、CRLF），导出前校验碎片覆盖 | ✅ |
| 文件浏览：内置浏览器（快捷位置、记住上次目录） | ✅ |
| 术语表、自动翻译、ASS 导出 | ⬜ 未实现 |

## 安装

本仓库是 DSH bundle（`package.json` 的 `dsh.bundle.patch` + `cordis.patch.yml`）。

- 图形界面：**Plugins → Add plugin**，选择本目录；
- 或者在 DSH 会话里用 `plugin_manager` 的 `install_bundle`，`target` 传本目录的绝对路径。

插件 id 为 `dsh-subtitle`，左侧导航会出现「字幕工作台」。

## 界面

注册在 `main` + `sidebar.panellist` 席位（与 QQ 机器人同一机制），同时提供设置页与右侧栏标签。自上而下：

- **状态**：安装目录、是否就绪、各组件徽章（绿=本插件安装 / 蓝=外部路径 / 黄=缺失）。点徽章可「重新安装 / 指定已有目录」，本插件安装的组件带 `×` 可单独删除。
- **运行时**（默认折叠）：安装/修复、是否下载模型、整体迁移、**下载源**（每组选中的源与速率，可手动重新测速）。
- **转写**：媒体路径 + **浏览**，开始转写。
- **任务**：进度条、阶段、日志尾部；进行中的任务右侧有**取消**。
- **项目**：置顶 ★、显示已隐藏、删除（仅移除引用 / 连本地文件一起删除）；点项目打开弹窗：SRT 导出、导入外部 `cues.json`、cue 编辑与预览。

## 数据与接口

页面通过本地 JSON 路由取数（`/dsh-subtitle/api/…`）：`status`、`job`、`job/cancel`、`projects`、`project`、`install`、`transcribe`、`pin`、`restore`、`delete`、`import-cues`、`save-cues`、`export`、`fs/list`、`fs/places`、`fs/pick`、`runtime/probe`、`runtime/remove`、`runtime/use-path`、`runtime/clear-path`、`runtime/migrate`、`debug`。这些是 localhost 上的普通 HTTP 路由，不经过 `/api` 的 Peer 鉴权，**只适合本机使用**。

> 客户端 bundle 的加载图在 DSH 启动时组装，`/plugins/<package>/client.js` 以 `immutable` 缓存提供（revision 取自 mtime/size）。**改完 `client.js` 必须重新加载插件**（`remove_bundle` + `install_bundle`，或重启 DSH）；页面顶部的 `ui-…` 构建标记可用于确认当前版本。

## 工具（Agent 侧）

| 工具 | 作用 |
|---|---|
| `subtitle_status` | 安装目录、各组件是否就绪、最近任务 |
| `subtitle_install` | 安装/修复运行时（可指定 `installDir`、`withModel`） |
| `subtitle_transcribe` | 转写视频/音频，产出 `asr.json` |
| `subtitle_job` | 轮询任务进度与结果（可带 `waitSeconds` 阻塞） |
| `subtitle_export` | 从 `asr.json` + cue 文件导出双语 SRT（校验覆盖率） |

## 运行时目录

默认 `%LOCALAPPDATA%\DshSubtitle`，可在安装时指定任意目录：

```
<root>/
  bin/          ffmpeg.exe  ffprobe.exe
  python/       官方安装器装出的 CPython 3.12
  venv/         虚拟环境（torch / transformers）
  models/       Hugging Face 模型缓存（HF_HOME）
  projects/     每次转写一个目录：audio.wav / asr.json / meta.json / cues.json / subtitles.srt
  cache/        下载缓存
  logs/         client.log（面板诊断）
  state.json    下载源、后端、CUDA 探针、路径覆盖、上次项目
  registry.json 项目置顶/隐藏状态
  runtime.json  「本插件安装」标记
```

所有大体积依赖都在 `<root>` 内，删除该目录即可完全卸载；插件不写 DSH profile，也不污染用户已有的 Python。迁移后会在 `%LOCALAPPDATA%\DshSubtitle.location.json` 留下指针。

## 命令行工具

`scripts/` 下是脱离 DSH 也能用的辅助脚本：

- `install-cli.js`：`node scripts/install-cli.js [root] [--with-model]` 直接跑安装器；
- `build_srt.js` / `qa_cues.js`：用 `asr.json` + cue 文件导出 / 校验 SRT；
- `split_fragments.py`：把碎片切成若干块，便于分批校对；
- `patch_cues.js`：按 `patch.json` 做确定性的删改（补丁与代码分离，项目文本不进仓库）；
- `check-client.mjs`：`client.js` 语法 + 顶层声明快照校验（误删声明会让面板空白）。

## 已知限制

- **仅 Windows**：ffmpeg 静态包与路径按 Windows 处理；
- **段级时间戳**：transformers 5.x + kotoba-whisper 的 `return_timestamps="word"` 会报 `IndexError`，因此每句只有起止时间；
- **没有自动翻译/术语表**：中文由会话里的模型校对后写回 `cues.json`；
- 首次安装约 3 GB（torch cu128 + 模型），需要稳定网络。

## 许可

MIT。运行时组件保留各自许可：ffmpeg（npm 镜像静态包或 gyan.dev）、CPython（PSF）、PyTorch（BSD-3）、transformers（Apache-2.0）；默认模型 [`kotoba-tech/kotoba-whisper-v2.0`](https://huggingface.co/kotoba-tech/kotoba-whisper-v2.0) 以模型卡为准。
