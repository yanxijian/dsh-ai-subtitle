# 字幕工作台（插件详情）

把日语视频变成中日双语 SRT，并在需要时**自己装好全部依赖**。

## 能做什么

- **自举运行时**：在指定目录安装静态 ffmpeg、CPython 3.12、venv、PyTorch（CUDA 12.8）与 transformers。装完即用，删掉该目录即完全卸载。
- **按速度选源**：ffmpeg / Python / PyPI / 模型四组各测一次速，国际源必须快 1.5 倍才切换，否则留在国内镜像。
- **日语转写**：默认 `kotoba-tech/kotoba-whisper-v2.0`（日语特化，基于 whisper-large-v3 蒸馏）。能量 VAD 先切出语音段，再逐段识别，每段一条碎片；CUDA 不可用时自动回退 CPU 并在日志说明。
- **后台任务**：安装与转写都在后台执行，返回任务 id，可查询进度、日志尾部，也可以取消（连带终止子进程）。

## 怎么用

界面（左侧导航「字幕工作台」）：

1. 首次进入点「安装 / 修复运行时」（可改目录、可勾选同时下载模型）；
2. 「转写」里填视频路径或点「浏览」选文件，开始转写；
3. 「项目」里点开刚生成的项目：编辑 cue（改文案、拆分、合并、起止 ±0.1 秒），导出 SRT。

Agent 工具：

1. `subtitle_status`
2. `subtitle_install { installDir, withModel }`
3. `subtitle_job { id, waitSeconds }`
4. `subtitle_transcribe { media }`
5. `subtitle_export { asr, cues, out }`

结果在 `<installDir>\projects\<name>-<time>\`：`asr.json`、`cues.json`、`subtitles.srt`。

## 约束

- 仅 Windows；
- 每句只有起止时间（段级），没有逐词时间戳；
- 没有自动翻译与术语表：中文由会话里的模型校对后写回 `cues.json`；
- 首次安装约 3 GB，需要稳定网络。
