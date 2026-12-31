# 声纹侧车（实验）

`python/speaker_sidecar.py` 是一个**可选、只读**的分析工具：它从项目音频提取短窗口的说话人嵌入，做无监督聚类和时间平滑，写出 `speakers.json`。它不会修改 `asr.json`、`cues.json`、SRT，也不会自动写角色名或声优名。

质量报告会读取项目里的 `speakers.json`，对跨匿名簇或含 `mixed` 碎片的 cue 增加 `speaker_mix` 提示并显示原因；项目工具栏的「说话人」可查看匿名簇/话轮并填写人工名字。侧车生成入口、智能拆分接入和重叠检测尚未接入。这一步先用它验证声纹聚类在真实节目里的可靠性。

## 能做什么

- 输出匿名说话人簇 `S0 / S1 ...`、近似话轮时间线，以及每条 ASR 碎片的簇归属；
- 为每条碎片给出相似度、领先第二簇的 margin、占比 `share` 和 `mixed` 标记；
- 为每个话轮给出平均相似度与 margin；
- 保留原始 ASR 碎片编号（`from` / `to`），支持只分析一个时间区间。

不能做什么：

- 不能可靠地把簇命名为具体角色或声优；
- 不能可靠切分重叠语音；
- 不能仅凭相似度数值判断“一定是同一个人”；相似度不是校准后的概率。

## 依赖与安装

默认的插件运行时不包含声纹模型依赖。实验建议用独立环境，不改动默认运行时：

```powershell
py -3.12 -m venv .venv-speaker
.venv-speaker\Scripts\python -m pip install -r requirements-speaker.txt
```

`requirements-speaker.txt` 会安装 `anime_speaker_embedding` 及其 `speechbrain` / `librosa` / `torchaudio` / `torch` 依赖。需要 CUDA 时先安装匹配的 PyTorch 构建，再安装该文件。

如果只想用现有运行时里的 `transformers` + `torch`，可以指定 `--backend wavlm`，不安装 `anime_speaker_embedding`；但实验中对角色音的区分度明显低于动漫领域模型。

## 使用

```powershell
python python/speaker_sidecar.py --project <项目目录> --backend anime --variant char --start 1205 --end 1505
```

常用参数：

- `--variant char|va`：动漫模型的角色版（默认，尽量区分不同角色）或声优版（更偏向同一演员）；
- `--similarity`：余弦相似度阈值，越低合并越多；默认 `char=0.22`、`va=0.16`、`wavlm=0.60`；
- `--smoothing`：时间众数滤波宽度，默认 `char=5`、`va=7`、`wavlm=5`；
- `--window` / `--hop`：分析窗口与步长，默认 2 秒 / 1 秒；
- `--out`：输出路径，默认 `<项目目录>/speakers.json`；
- `--windows-only`：只输出窗口/话轮，不关联 ASR 碎片。

`--start` / `--end` 是音频绝对秒数。长节目建议按段分析；全片在 CPU 上会比较慢。

## 输出

`speakers.json` 的顶层字段：

- `engine`：后端、变体、模型、阈值、窗口参数；
- `clusters`：匿名簇统计；
- `turns`：近似的连续话轮（`start` / `end`、簇、平均相似度/margin、覆盖的首尾碎片）；
- `fragments`：每条重叠 ASR 碎片的投票结果，含 `from` / `to`、`cluster`、`share`、`mixed`；
- `notes`：限制说明。

`mixed=true` 表示该碎片的最佳簇占比不足或第二簇占比明显，建议人工复听；它不是“确认有两个人”的结论。

## 人工命名

打开项目后点击工具栏「说话人」：

- 查看匿名簇、每个簇的窗口数/平均相似度，以及话轮时间线；
- 在簇旁填写角色名或声优名并保存；
- 名字写入当前项目的 `speakers.json`（`clusters[].name` 与碎片的 `displayName`）；质量报告的 `speaker_mix` 会优先显示这些名字；
- 名字只是人工备注，不会被当作已识别的身份；重新运行侧车会重建 `speakers.json`，需重新确认名字。

## 实验结论（朗读剧片段）

在一个朗读剧片段的 65 条单角色人工标注字幕上：

- 通用 WavLM：最佳成对 F1 约 0.31（整条）/ 0.39（窗口）；
- 动漫 `char` 模型：整条 F1 约 0.44；自动窗口 + 时间平滑后约 0.47，纯度约 0.73–0.80；
- 动漫 `va` 模型：整条 F1 约 0.42；窗口平滑后约 0.49。

这个精度不足以保证自动角色标签，但可以作为**人工复核候选**：提示哪些片段可能同属一人、哪些片段可能混条或归属不稳。角色音变化、背景音乐/音效、同一演员分饰多角、重叠语音都会影响结果，必须在真实节目上继续校准。

## 建议的接入顺序

1. 先以只读侧车生成匿名簇，由人工审阅和映射（工具栏「说话人」已支持基础命名）；
2. 质量报告已读取 `mixed` / 跨簇碎片并显示 `speaker_mix` 提示，而不是自动改字幕；
3. 用侧车的话轮边界辅助智能拆分（尚未接入）；
4. 单独验证重叠语音检测后，再考虑更自动的说话人标签。

相关路线讨论见 [QA_GUIDELINES.md](QA_GUIDELINES.md) 的“说话人和引用”与“质量报告升级”章节。
