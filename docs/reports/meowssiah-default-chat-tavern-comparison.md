# Meowssiah 1.9.12 默认设置对话测试：项目输出与酒馆对比报告

> **测试时间**：2026-11-03
> **测试方式**：`tests/meowssiah-real-chat.test.ts`（静态导入 → 默认连接 → 自由对话真实请求），审计痕迹落盘于
> `test-results/real-execution/2026-11-02T20-11-28-043Z_meowssiah_chat/traces` 与 `2026-11-02T20-12-09-445Z_meowssiah_chat/traces`（两次运行，结论一致）
> **对比基准**：酒馆（SillyTavern 1.18.0，SPreset 脚本生效）同一预设、同一端点发送同一条消息的控制台抓包与页面显示

## 一、测试设置

| 项 | 酒馆 | 项目 |
| --- | --- | --- |
| 预设 | Meowssiah 1.9.12（默认启用项，31 个启用 prompt） | 同一 JSON 经 `parseTavernPreset` 静态导入，54 块 / 启用 31，`toolCalling` 由 ToolBindings + registerPart 解析 |
| 端点 / Key | `https://gcli.ggchan.dev/v1`（同一 Key） | 相同 |
| 模型 | `pg-gemini-3.8-flash-low` | 相同 |
| 发送内容 | `你好，这是测试文本` | 相同 |
| 其余设置 | 预设采样器默认（temp 1.09、top_p 0.98、reasoning_effort low、max_tokens 65535） | 应用新建连接 UI 默认值（128k 上下文 / 4096 输出 / 0.1 安全余量 / 1.5 估算系数 / 不指定推理力度） |

## 二、执行结果概览

- 请求 1 次即成功（HTTP 200），聊天消息 `state=completed`，无解析警告，无截断（`finish_reason` 未触顶）。
- 耗时 11.1s，首字延迟 10.2~10.6s；`usage.totalTokens` 3739（本地估算输入 6318，系数 1.5 偏保守）。
- 模型稳定发起 `soliumbra_reply` 工具调用（两次运行一致），字段齐全：`think_nya` / `game_content` / `options` / `summary` / `comment`，猫神语气、3 个 emoji 选项、约 50 字 summary 均符合预设格式要求。
- **正文篇幅不达标**：`game_content` 仅 148 / 150 字（两次运行），远低于预设「写够1000字」要求；酒馆端同一消息正文 1000+ 字。

## 三、提交内容对比（与酒馆控制台）

**结论：结构上不相同，且大部分差异是 ADR-0008 的既定设计，而非缺陷。**

| 维度 | 酒馆 | 项目 | 判定 |
| --- | --- | --- | --- |
| messages | 8 条：伪造初始化对话（两轮工具调用往返 few-shot） | 30 条：预设启用块逐条 system 消息 + 任务 + 收尾 | **设计差异**（ADR-0008：预设正文直接作为消息发送） |
| 预设内容载体 | 全部预设 prompt 藏进 `context` 诱饵工具的 description（SPreset FinalRequestProcessing 脚本完成） | 作为可见消息发送；不复制 `context` 诱饵工具 | **设计差异** |
| tools | 4 个：`WebSearch`、`VisitLinks`、`soliumbra_reply`、`context` | 1 个：`soliumbra_reply`（description 与酒馆逐字一致；schema 字段 think_nya/game_content/options/summary/comment/extra，required 仅 think_nya） | **设计差异**（酒馆 required 为全部件必填，项目刻意宽松；酒馆另有 propertyOrdering） |
| tool_choice | `auto`（靠 few-shot 诱导调用） | 强制 `{"type":"function","function":{"name":"soliumbra_reply"}}` | **设计差异** |
| temperature / top_p | 1.0898 / 0.9792（预设 1.09/0.98 经酒馆缩放） | 未发送（连接层无此设置） | **能力缺口** |
| reasoning_effort | `low`（来自预设 `reasoning_effort: "low"`） | 未发送（默认不指定；模型名 `-low` 后缀由网关自行解释） | **能力缺口**（静态导入不读取预设采样器/推理字段） |
| max_tokens | 65535 | 4096（应用默认） | 默认值差异；本次未触顶，但长正文场景有截断风险（网关对 length+tools 直接抛 `MODEL_OUTPUT_INVALID`） |
| stream | true | true（另发 `stream_options.include_usage`，酒馆未发） | 等价 |
| 预设外注入 | 无 | 消息 1-2（内置 core/chat 任务引导）、消息 10【全书创作规则】（项目默认创作规则，user 角色，236 字） | **需关注**：预设未声明 `project_rules` 等 marker 时，内置资料仍会注入，稀释预设纯度 |
| 宏清洗残留 | 无（酒馆宏求值干净） | 消息 4「用户角色」块残留注释碎片（`”改成一个和剧情 【完全无关】 的名字…}}`）——`{{//…}}` 清理正则在注释内嵌套 `{{user}}` 时提前截断 | **缺陷（外观类）** |
| few-shot 长度示范 | assistant 示例 think 中明确「思考写满1000字以上喵」，直接抬升输出长度 | 无（ADR-0008 明确不复制伪造历史） | **正文不达标的主因之一** |

消息顺序上，项目将 31 个启用块按 `prompt_order` 原序排布（与酒馆工具描述内的拼装顺序一致），作者任务以【本次作者任务】出现在末尾，「长思考」清洗为【深度思考要求】置于任务之后。

## 四、返回内容对比

- **调用契约**：两者模型都按预设要求发起 `soliumbra_reply` 调用，字段结构一致；项目的强制 tool_choice 下调用成功率 2/2。
- **正文质量**：项目正文约 150 字（阳光书房序幕），酒馆正文 1000+ 字（雨夜公寓场景）。格式要求（由远及近运镜、外观细描、无情绪旁白）两边都遵守，但项目侧篇幅明显不足。归因：缺少酒馆端 few-shot 长度示范 + 采样参数（temperature/reasoning_effort）未发送 + 「字数要求」块位于消息序列中部而非近因位置。
- **思考与附带内容**：模型两次都输出了符合猫神语气的 `think_nya`（约 400 字）、3 个带 emoji 的选项、约 50 字 `summary` 和猫神 `comment`，与酒馆输出结构一致。

## 五、最终显示内容对比（关键用户可见差异）

| 内容 | 酒馆页面 | 项目聊天界面 |
| --- | --- | --- |
| think_nya 推演 | 折叠展示 | **不显示**（解析后丢弃） |
| `<game>` 正文 | 显示 | 显示（message.content） |
| 3 个行动选项 | 渲染为可点选项 | **不显示**（`plotOptions` 已解析但 `finishMessage` 只保留正文+留言） |
| `<summary>` 剧情总结 | 显示 | **不显示**（同上） |
| `<comment>` 猫神留言 | 显示 | 显示（拼接在正文之后） |
| 流式过程 | 逐字正文 | 流式期间短暂显示原始 JSON 参数，完成后替换为解析结果 |

## 六、建议（按影响排序）

1. **显示层**：自由对话的 `finishMessage` 丢弃 `plotOptions`/`summary`/思考推演；互动小说类预设的核心交互物（选项）对用户不可见。可在聊天消息上附结构化字段或以引用块渲染。
2. **篇幅**：若目标是与酒馆等价的创作效果，`chat` 任务可考虑把「字数要求/深度思考」类块提升到近因位置，或允许连接设置 temperature / reasoning_effort（预设声明无法透传是能力缺口）。
3. **清洗残留**：`cleanTavernContent` 的 `{{//…}}` 清理需处理注释内嵌套 `{{…}}` 的情况（改为平衡花括号扫描而非惰性正则）。
4. **注入纯度**：预设未声明 marker 时注入内置【全书创作规则】的行为，对「酒馆预设 1:1」目标构成稀释，建议提供开关或默认仅在预设声明插槽时注入。

## 七、审计文件清单（`…_meowssiah_chat/traces/`）

1. `01_imported_preset_blocks.json` — 导入后 54 块全文 + toolCalling 声明
2. `02_resolved_tools.json` — `resolvePresetTools` 产物
3. `03_outgoing_request.json` / `03_outgoing_request_readable.md` — 实际发出的完整请求（30 条消息 + 参数 + 工具）
4. `04_context_package.json` — 组装明细（来源、角色、深度、Token 估算）
5. `05_model_raw_output.md` — 模型原始工具调用参数全文
6. `06_final_message.json` — 最终入库消息与解析预览
7. `07_run_metrics.json` — 耗时 / Token / 连接默认值
