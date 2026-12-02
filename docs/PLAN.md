# 路线图

“先能跑，再好用”——每条都可单独验收。

## P0 运行时自举（已完成）

- [x] 目录规划与状态文件（`<root>/state.json`）
- [x] 静态 ffmpeg / ffprobe：npm 镜像 tarball，失败回退 gyan.dev
- [x] CPython 3.12：官方安装器静默装到 `<root>/python`，不改 PATH、不装 launcher
- [x] PyTorch CUDA 12.8：先装依赖，再从 CUDA 索引 `--no-deps` 装 torch
- [x] 关闭 HF Xet 存储（镜像不服务该 CDN，大权重会卡住）
- [x] 下载源测速与选择（国内外各一，1.5 倍阈值）
- [x] 后台任务：进度、日志尾部、取消（终止整个进程树）

## P1 ASR（已完成）

- [x] 视频 → 16 kHz mono wav（ffmpeg，带进度）
- [x] 能量 VAD 分段的段级时间戳转写，默认 `kotoba-whisper-v2.0`
- [x] CUDA 失败自动回退 CPU 并在日志说明
- [x] RTX 5060 Laptop（sm_120）实测：torch 2.11.0+cu128，CUDA 可用
- [ ] 逐词时间戳（transformers 5.x 下 `return_timestamps="word"` 报 `IndexError`，已放弃该路径）
- [ ] 长音频的分块与显存自适应

## P2 断句与工程文件（已完成）

- [x] `cues.json`：用碎片区间表示 cue，改文案不碰时间轴
- [x] 覆盖率校验：碎片恰好覆盖一次，允许长碎片拆成多条（按字数分配时间）
- [x] 行宽与时长上限：超长且中日句子数一致时按句子再切
- [x] 双语 SRT 导出（BOM、CRLF），导出前校验
- [x] 界面上合并 / 拆分 / 起止 ±0.1 秒 / 恢复自动时间
- [x] 把“LLM 校对”变成插件内置动作（`subtitle_review translate` 与面板按钮）
- [ ] 开场音乐等幻觉碎片的自动过滤

## P3 术语表与翻译

- [x] 术语表：人名、作品名、固定译法；日文侧纠错 + 中文侧强制（`glossary.json`）
- [x] 翻译走 DSH 已有的模型（不额外存 key），带术语表、背景标签与长度约束
- [ ] 命中报告：未命中 / 低置信度条目交给人确认

## P4 界面（已完成）

- [x] 左侧导航入口：`main` 面板 + `sidebar.panellist`
- [x] 状态与组件管理（徽章、删除单个组件、指定外部路径）
- [x] 运行时折叠面板：安装、迁移、下载源测速
- [x] 转写、任务（进度 / 取消）、项目列表（置顶 / 隐藏 / 两种删除）
- [x] 项目弹窗：导出、导入 cues、cue 编辑（拆分 / 合并 / 微调）
- [x] 统一弹窗组件（`×` / 取消 / Esc / 点遮罩），内置文件浏览器
- [ ] 播放器联动：点击 cue 定位到视频时间

## P5 质量与回归

- [ ] 真实素材的 golden set：切片边界、术语命中率、行宽超限数、覆盖率
- [ ] 校验器单测（覆盖率 / 重叠 / 单调性 / 数字规范化）
- [ ] 端到端脚本：样例视频 → 字幕，与 golden 对比

## 已知风险

- **Blackwell（sm_120）**：必须 torch cu128 及以上；CTranslate2 路线可能没有对应 kernel，因此只保留 torch 后端。
- **8 GB 显存**：large 级 fp16 约 3 GB，batch 过大会 OOM。
- **模型许可**：kotoba-whisper 与 whisper-large-v3 的许可需在发布前确认；插件只下载，不打包权重。
- **下载体积**：torch cu128 约 2.5 GB，首次安装耗时长，必须有可见进度。
