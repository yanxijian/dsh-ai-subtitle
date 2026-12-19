# 校对工作流

`subtitle_review` 把“转写”和“成片中文字幕”之间的那一步固定下来：**插件切块，插件调用 DSH 已配置的模型，插件校验并合并**。模型凭证由 DSH 管理，插件不保存任何密钥。

## 一次性准备

`asr.json` 由转写产生，`cues.json` 可以不存在。术语表放在项目目录下：

```json
{
  "version": 1,
  "strict": false,
  "terms": [
    { "jp": "山田さん", "zh": "山田さん", "kind": "name" },
    { "jp": "マスター", "zh": "老板", "kind": "term" }
  ],
  "corrections": [
    { "from": "伊藤", "to": "伊東", "reason": "ASR 误听" }
  ]
}
```

- `terms`：日文出现该词时，中文必须包含指定译法；
- `corrections`：导入时自动替换日文，避免误听写进字幕；
- `strict`：为 `true` 时，术语未命中直接拒绝该批次。

## 术语表的导入导出

术语表可以在表格软件里维护，插件只负责读写：

```sh
subtitle_glossary { project: "…", action: "export" }        # 写到 <project>/glossary.csv
subtitle_glossary { project: "…", action: "import", path: "<path>\\glossary.csv" }
subtitle_glossary { project: "…", action: "import", from: "https://example.com/glossary.csv" }
```

CSV 只有四列，第一行是表头：

```csv
type,jp,zh,note
term,マスター,老板,称呼
correction,伊藤,伊東,ASR 误听
```

- `type` 为 `term` 时约束中文译法，为 `correction` 时替换日文；
- 导出带 UTF-8 BOM，Excel 直接双击不会乱码；
- 导入默认**合并**（同 `jp` 覆盖、其余保留），`merge: false` 则整体替换；
- `from` 支持 http(s) 链接，适合把表格发布成 CSV 后直接同步（上限 1 MB、超时 15 秒）；
- 导入会返回新增/更新条数与跳过的行号，不会静默丢弃。

## 工作流

面板里的「校对」区块默认走**自动翻译**，不需要手工复制：

1. **选模型**：下拉框列出 DSH 已配置的 provider 与模型，默认选账号登录的那一条；选择会记在项目的 `translate.json`。
2. **自动翻译本批**：把当前批次发给模型，带上背景标签、术语表与已有意见，结果直接写回 `cues.json`。
3. **自动翻译全部剩余**：后台任务（有进度、可取消），每完成一批就落盘。
4. **先通读全片，再校对日文**：默认勾选「AI 先通读全片，再校正日文」。如果没有全片摘要，模型会先通读整份转写，生成内容梗概、人物、专名、话题顺序和疑似听写疑点，然后才逐批进入“校正日文并翻译”；全片摘要会随每个批次一起进入提示词，结果里报告改动了多少条日文。也可以先点工具栏「AI通读全片」检查摘要后再翻译。
5. **看结果提意见**：批次里每条 cue 下有意见输入框，也可以写整批意见；点「保存意见并重译本批」，意见会随下一次翻译一起交给模型。
6. **导出字幕**：全部批次完成后，由项目行或弹窗里的按钮导出。

Agent 侧对应 `subtitle_review` 的 `translate`（单批或 `all: true` 后台；`proofread: true` 会自动先做全片摘要，传 `overview: false` 可关闭摘要做对照）、`overview`（单独生成或 `refresh: true` 重新通读）与 `feedback`（写意见）等动作。

手动兜底：折叠项「手动：复制批次 / 粘贴模型结果」保留，模型不可用或想用外部工具时仍可走这条路。

## 全片摘要

`overview.json` 与 `overview.md` 保存在项目目录，摘要来源优先使用已校对过的 `cues.json`，否则使用原始 `asr.json`。

- `title` / `summary`：整片主题与 4–8 句内容梗概；
- `people` / `works` / `terms`：主持人与嘉宾、作品和固定专名，包含转写里的别名；
- `topics` / `style`：话题顺序、语气笑点；
- `tricky`：只供人工查看的疑似听写疑点，**不会送进校对/翻译提示词**，避免猜测把原本正确的台词改坏；
- `source.hash` 与 `fresh` 标记帮助判断摘要生成后转写是否又改过；「重新通读全片」会重新生成。

全片摘要只是给模型和人的上下文，不是台词。校对提示词只带入内容梗概、人物、作品、专名、话题顺序和语气等整体信息，不会带入 `tricky` 猜测清单；并明确要求：摘要与本批文本不一致时以本批原文和上下文共同判断，不能凭摘要补出原音频没有说的内容。

超长转写会按约 12000 字符分段阅读，再把分段笔记汇整成最终 JSON，不截断后文。

## 识别质检与复核

转写完成后 Worker 会自动做一次 `asr.json.diagnostics.suspects` 体检，标记三类可疑段：

- 单个字幕持续时间长但字数很少（默认 2 秒以上且低于 1.6 字/秒）；
- 整个语音片段文字密度偏低（5 秒以上且低于 2.0 字/秒）；
- 有语音能量但没有被任何字幕覆盖的间隙（0.5 秒以上）。

这些是可复核的候选，不是确定错误。其后的定向复听与 AI 复核用：

```sh
subtitle_review { project: "…", action: "audit" }          # 复听 + 全片摘要 + AI 复核
subtitle_review { project: "…", action: "audit", refresh: true }  # 重新复听并重新复核
subtitle_review { project: "…", action: "audit", apply: true, minConfidence: "high" }
```

- `recognition-audit.json`：每个可疑段的多窗口复听候选、前后文和当前字幕；
- `recognition-audit-review.json`：模型逐项给出的 `keep/replace/insert/uncertain`、建议日文/中文和置信度；
- `apply: true` 只会把达到 `minConfidence`（默认 `high`）的 `replace`/`insert` 写回尚未生成字幕的原始 `asr.json`；已有 `cues.json` 时拒绝改动，避免错位；
- 中/低置信项目留在复核文件中，不静默改写。当前实现不会自动“猜对”所有近音词（例如大混乱被稳定听成大根），但会把它标出来并送进复核列表，而不是悄悄漏掉。

## 背景与标签

项目目录下的 `hints.json` 保存翻译方向：

```json
{ "tags": ["声优节目", "广播"], "note": "称呼口语化，第三人称用「她」" }
```

- 面板里通过「背景与术语」编辑，最多 20 个标签；
- 每次翻译都会把标签与说明放进提示词，适合写人名、作品名、节目风格；
- 遇到固定误听，写进 `corrections` 比依赖模型更稳。

## 逐条删除

编辑器里每条 cue 都有「删除」：它把这条标记为跳过段（`skip`），而不是真的从覆盖范围里拿掉。

- 好处是覆盖率仍然连续，导出校验不会因此失败；
- 被删除的条目不会出现在 SRT 里，标题会显示「已删除（不显示）」；
- 点「恢复」还原。

## 导出命名

导出的字幕与视频同名（`视频名.srt`），放在项目目录下；项目没有记录视频时退回用项目目录名。
旧的 `subtitles.srt` 不会再被写入，可以手动删除。

## 约定

- 行格式固定为 `from-to|jp|zh`；`zh` 可省略表示待翻译；`#` 开头的行是注释；
- 批次 id 是碎片区间（`61-120`），不会因编辑 cue 而变化；
- **纯音乐或音效片段**有两种处理：`allowEmpty: true` 生成一条中文为空的字幕，或者
  用 `from-to|<skip>` 标记整段跳过——跳过仍计入覆盖率，但不会出现在 SRT 里；
- 已有 `skip` 标记的区间在 `next` 里原样显示为 `<skip>`，不需要反复处理；
- 术语表缺省时不做任何术语约束，行为与之前一致。

## 失败时

- **鉴权失败**（`Authentication Fails`）：当前 provider 的 API key 无效，换下拉框里账号登录的那一项，或在 DSH 设置里修好该 provider；
- **区间不连续**：模型漏行或合并错了行，错误信息会指出哪一行开始偏离；
- **覆盖率失败**：说明这一批没有覆盖到批次两端，整批被拒绝，`cues.json` 不受影响；
- **术语 strict 失败**：把缺少的译法补进中文后重试，或把该词从 `terms` 移到 `corrections`。
