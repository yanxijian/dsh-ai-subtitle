# 字幕工作台（插件详情）

把日语视频转为中日双语 SRT，并自行安装所需的全部运行时。

## 功能

- **运行时自举**：在指定目录安装静态 ffmpeg 与 ffprobe、CPython 3.12、虚拟环境、PyTorch（CUDA 12.8）与 transformers；删除该目录即完成卸载。
- **按速度选源**：ffmpeg、Python、PyPI、模型四组各测一次速，仅当国际源实际快 1.5 倍以上时启用，否则使用国内镜像。
- **日语识别**：默认 `kotoba-tech/kotoba-whisper-v2.0`（基于 whisper-large-v3 蒸馏的日语模型）。能量 VAD 先切分语音段，再逐段识别，每段一条碎片；CUDA 不可用时回退 CPU 并在日志中说明原因。
- **后台任务**：安装与转写均在后台执行并返回任务 id，可查询进度与日志尾部，也可以取消（终止整个进程树）。

## 使用方式

面板（左侧导航「字幕工作台」）：

1. 首次进入点击「安装 / 修复运行时」，可修改目录并勾选同时下载模型；
2. 在「转写」中填写视频路径或点击「浏览」选择文件，然后开始转写；
3. 在「项目」中打开生成的项目：编辑 cue（修改文案、拆分、合并、起止时间按 0.1 秒调整），随后导出 SRT。

Agent 工具：

1. `subtitle_status`
2. `subtitle_install { installDir, withModel }`
3. `subtitle_job { id, waitSeconds }`
4. `subtitle_transcribe { media }`
5. `subtitle_export { asr, cues, out }`

产物位于 `<installDir>\projects\<name>-<time>\`：`asr.json`、`cues.json`、`subtitles.srt`。

## 约束

- 仅支持 Windows；
- 每条碎片只有起止时间（段级），没有逐词时间戳；
- 翻译由插件调用 DSH 已配置的模型完成，凭证由 DSH 管理，插件不保存密钥；
- 首次安装约 3 GB，需要稳定网络。
