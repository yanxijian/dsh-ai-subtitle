# 校对工作流

`subtitle_review` 把“转写”和“成片中文字幕”之间的那一步固定下来：**插件切块，模型产出，插件校验并合并**。插件本身不调用任何模型，也不保存密钥。

## 一次性准备

`asr.json` 由转写产生，`cues.json` 可以不存在。术语表放在项目目录下：

```json
{
  "version": 1,
  "strict": false,
  "terms": [
    { "jp": "本多真梨子", "zh": "本多真梨子", "kind": "name" },
    { "jp": "マスター", "zh": "老板", "kind": "term" }
  ],
  "corrections": [
    { "from": "本田", "to": "本多", "reason": "ASR 误听" }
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
subtitle_glossary { project: "…", action: "import", path: "D:\\glossary.csv" }
subtitle_glossary { project: "…", action: "import", from: "https://example.com/glossary.csv" }
```

CSV 只有四列，第一行是表头：

```csv
type,jp,zh,note
term,マスター,老板,称呼
correction,本田,本多,ASR 误听
```

- `type` 为 `term` 时约束中文译法，为 `correction` 时替换日文；
- 导出带 UTF-8 BOM，Excel 直接双击不会乱码；
- 导入默认**合并**（同 `jp` 覆盖、其余保留），`merge: false` 则整体替换；
- `from` 支持 http(s) 链接，适合把表格发布成 CSV 后直接同步（上限 1 MB、超时 15 秒）；
- 导入会返回新增/更新条数与跳过的行号，不会静默丢弃。

## 四步循环

1. **看进度**

   ```
   subtitle_review { project: "…\\projects\\xxx", action: "status" }
   ```

   返回碎片数、批次数、已完成批次数、下一批次 id。

2. **取一批**

   ```
   subtitle_review { project: "…", action: "next" }
   ```

   返回形如：

   ```
   # batch 61-120 · 60 fragments · 02:00-04:18 · 1532 jp chars
   # terms: 本多真梨子→本多真梨子
   61-62|声優の本多真梨子です。|我是声优本多真梨子。
   63|今日はよろしくお願いします。
   ```

   已翻译的行带第三段中文；未覆盖的碎片只有编号与日文。

3. **回填**

   模型按同样格式返回，一个 cue 可以跨多个碎片：

   ```
   subtitle_review {
     project: "…",
     action: "apply",
     batch: "63-120",
     lines: "63-64|今日はよろしくお願いします。|今天请多关照。\n65|…"
   }
   ```

   校验项：区间连续、文本非空、术语命中、全局覆盖率；通过后原子写回 `cues.json`，旧文件留一份 `.bak`。同一批次重复提交是幂等的。

4. **出片前体检**

   ```
   subtitle_review { project: "…", action: "report" }
   ```

   列出各批次状态、中日字数比异常（<0.4 或 >1.6）与术语未命中。

## 约定

- 行格式固定为 `from-to|jp|zh`；`zh` 可省略表示待翻译；`#` 开头的行是注释；
- 批次 id 是碎片区间（`61-120`），不会因编辑 cue 而变化；
- **纯音乐或音效片段**有两种处理：`allowEmpty: true` 生成一条中文为空的字幕，或者
  用 `from-to|<skip>` 标记整段跳过——跳过仍计入覆盖率，但不会出现在 SRT 里；
- 已有 `skip` 标记的区间在 `next` 里原样显示为 `<skip>`，不需要反复处理；
- 术语表缺省时不做任何术语约束，行为与之前一致。

## 失败时

- **区间不连续**：模型漏行或合并错了行，错误信息会指出哪一行开始偏离；
- **覆盖率失败**：说明这一批没有覆盖到批次两端，整批被拒绝，`cues.json` 不受影响；
- **术语 strict 失败**：把缺少的译法补进中文后重试，或把该词从 `terms` 移到 `corrections`。
