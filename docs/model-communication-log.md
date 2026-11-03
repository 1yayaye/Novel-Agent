# 模型通信日志 (Model Communication Log)

模型通信日志记录每一次发往大模型的 chat completions 请求与返回原文，供开发与排障时在应用内直接查看「实际发出的 wire payload」和「模型实际返回了什么」。界面入口在左侧导航「工具与配置」组的「模型通信日志」，呈现为仿酒馆（SillyTavern）控制台的单色等宽滚动文本流，不支持列表+详情双视图（有意为之，保持与酒馆控制台一致的阅读习惯）。

## 记录范围

- 只记录 **chat completions**（文本生成 / 任务调用）的请求与响应，包含流式（stream）与非流式（non_stream）两种传输。
- **不记录** embeddings、连接测试（connection.test）、模型列表拉取（connection.listModels）等其他请求。
- 每条记录包含：
  - 元信息：时间、连接名/ID、模型名、URL、任务类型（taskType）、任务 ID、重试次数（attempt）、传输方式。
  - `requestPayload`：发往供应商的完整请求体（model / messages / tools / tool_choice / temperature / max_tokens / reasoning_effort 等采样参数），即 wire 格式。
  - `response`：HTTP 状态码、finish_reason、返回文本、工具调用（name + arguments）、Token 用量（usage）、TTFT 与总时延、错误（code + message）。

## 保留策略

- 内存环形缓冲保留最近 **60 条**，超出后淘汰最旧条目。
- 同时追加写入 `<dataPath>/logs/model-log.jsonl`（每行一条 `request` / `response` 事件）。该文件在首次访问时**惰性加载**：按 id 把 request/response 两类行折叠还原成完整条目，然后按 60 条 / 32MB 双上限剪枝并重写文件。
- 因此**应用重启后仍可查看**历史记录；「清空」按钮会同时清空内存缓冲与 jsonl 文件。

## IPC 通道与事件

所有能力通过 `window.novelAgent.diagnostics` 暴露（契约见 `src/shared/contracts/system.ts`）：

| 接口 | 说明 |
| :--- | :--- |
| `diagnostics.getModelLogs()` | 返回时间序全量条目（最多 60 条，含完整 requestPayload 与 response） |
| `diagnostics.getModelLog({ id })` | 按 id 取单条完整记录；不存在（被淘汰）时返回 `null` |
| `diagnostics.clearModelLogs()` | 清空内存缓冲与 `model-log.jsonl` |
| `diagnostics.onModelLog(cb)` | 订阅 `diagnostics:model-log` 事件；每次请求发出（pending）与响应/失败落定各推一次 |

事件推送的是**摘要**（`ModelLogSummary`）：剥掉大体积的 `requestPayload` 与 `response`，附加 `hasResponse` 布尔位区分是否已有结果。界面收到摘要后用 `getModelLog({ id })` 拉取全量，按 id 原位更新（pending → completed/failed）或按 startedAt 追加新块。

## 与酒馆控制台的字段对应

| 酒馆控制台字段 | 本功能来源 |
| :--- | :--- |
| `model` | `requestPayload.model` |
| `messages` | `requestPayload.messages` |
| `tools` | `requestPayload.tools` |
| `tool_choice` | `requestPayload.tool_choice` |
| `temperature` 等采样参数 | `requestPayload.temperature` / `top_p` 等 |
| `max_tokens` | `requestPayload.max_tokens` |
| `reasoning_effort` | `requestPayload.reasoning_effort` |
| `finish_reason` | `response.finishReason` |
| `usage`（prompt / completion / total） | `response.usage` |

## 隐私说明

- 只记录 HTTP 请求体，**不记录 HTTP 头**；`Authorization`、API Key 等只出现在请求头中，因此**密钥不会进入日志**。
- 日志全部保存在本机 `dataPath` 下，不上传云端；与项目数据同等对待。
