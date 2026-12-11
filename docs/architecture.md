# Novel Agent v2 技术架构

本文档对照当前落地源码整理，作为 Novel Agent v2 后续迭代的权威技术参考。

---

## 1. 进程拓扑与通信边界

```text
+-------------------------------------------------------------------+
| Tauri 2 Rust Host (src-tauri/)                                    |
| - 原生窗口 (1360x860, min 960x640) 与系统目录选择器                 |
| - Windows Credential Manager 凭据加密存储 (CredWriteW/ReadW/DeleteW)|
| - Node Sidecar 进程托管 + Windows Job Object 退出强制清理           |
+------------------------+-----------------------------+------------+
                         | Tauri IPC (5 commands)      | spawn + env + stdout
                         v                             v
+------------------------------------+   +----------------------------------+
| Web Frontend (apps/web/)           |   | Node/TS Sidecar (apps/sidecar/)  |
| - React 19 + TS + Vite (:1420)     |   | - 仅监听 127.0.0.1 随机端口       |
| - Tailwind CSS v4 + Radix/Base UI  |-->| - Bearer Token + CORS 白名单      |
| - Motion (120fps) + TipTap 画布    |   | - Vercel AI SDK 双模式引擎        |
| - HTTP + SSE (AbortController)     |   | - Markdown 存储 + 快照 + FTS5     |
+------------------------------------+   +----------------------------------+
                         ^                             ^
                         +--------------+--------------+
                                        |
                           packages/protocol/ (@novel-agent/protocol)
                           Zod Schema + TypeScript Types + SSE Codec
```

### Tauri IPC 命令集（`src-tauri/src/lib.rs`）

Tauri IPC 仅暴露 5 个最小原生命令，不承载业务数据：

| 命令 | 签名 / 返回 | 说明 |
| --- | --- | --- |
| `get_sidecar_bootstrap` | `() -> { port, token, baseUrl }` | 返回当前 Sidecar 连接信息 |
| `pick_project_folder` | `() -> Option<String>` | 调用 `tauri-plugin-dialog` 选择本地小说目录 |
| `secret_set` | `(key, value) -> Result<(), String>` | 写入 Windows Credential Manager（`NovelAgent/<key>`） |
| `secret_get` | `(key) -> Result<Option<String>, String>` | 读取系统凭据（不存在返回 `None`） |
| `secret_delete` | `(key) -> Result<(), String>` | 幂等删除系统凭据 |

浏览器纯前端开发态（非 Tauri 环境）下，`apps/web/src/lib/bridge.ts` 自动回退到本地开发 Sidecar（`http://127.0.0.1:4317`，Token `dev-token`），API Key 仅存于当次会话的 `sessionStorage`。

### 启动握手与进程生命周期（`src-tauri/src/sidecar.rs` & `apps/sidecar/src/index.ts`）

- **标准托管模式**：Tauri 启动时通过 `getrandom` 生成 32 字节（64 位小写 hex）随机 Token，注入子进程环境变量 `NOVEL_SIDECAR_TOKEN`；通过 `NOVEL_SIDECAR_PORT` 可指定端口（缺省 `0`，由 OS 分配随机空闲端口）。支持 `NOVEL_SIDECAR_ENTRY`、`NOVEL_NODE_BIN` 覆盖可执行入口。
- **开发直连覆盖**：同时设置 `NOVEL_SIDECAR_URL` 与 `NOVEL_SIDECAR_TOKEN` 时，Tauri 跳过拉起子进程直接连接外部 Sidecar（仅设置其中一项则快速失败）。
- **stdout 首行握手**：Sidecar 监听 `127.0.0.1` 成功后，stdout 第一行必须输出经 `SidecarReadyLineSchema` 校验的单行 JSON：
  ```json
  {"ready":true,"port":49152}
  ```
  Tauri 在 15 秒超时内读取该行并组装 `SidecarBootstrap`，其余诊断日志一律走 stderr。
- **零残留清理**：Windows 下子进程创建时附带 `CREATE_NO_WINDOW` 并绑定匿名 Windows Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`），同时在 `RunEvent::Exit` 与 `SidecarManager::drop` 时显式终止子进程，确保宿主异常崩溃或正常退出都不会遗留孤儿进程。

### 安全边界

- **回环与鉴权**：Sidecar 仅绑定 `127.0.0.1`。除 `GET /health` 外，所有路由强制校验 `Authorization: Bearer <token>`（使用 `crypto.timingSafeEqual` 常量时间比对），未授权返回 `401`。
- **CORS 白名单**：仅放行 `http://localhost:1420`、`tauri://localhost`、`http://tauri.localhost`；非白名单 `OPTIONS` 预检返回 `403`。单请求 JSON 上限 10 MB。
- **路径防目录穿越**：`ProjectStore` 对所有路径执行规范化与项目根边界校验（`PathSecurityError`），拒绝跳出项目目录或访问 `.novel/` 内部文件。
- **凭据不落盘**：Windows 下 API Key 经 `CredWriteW`/`CredReadW`（`CRED_TYPE_GENERIC`、`CRED_PERSIST_LOCAL_MACHINE`，上限 2560 字节）加密存储；请求时由前端随 `ChatRequest.modelConfig.apiKey` 透传给 Sidecar，Sidecar 绝不落盘，并在错误信息与审计记录中将其替换为 `[REDACTED]`。

---

## 2. 仓库目录与模块职责

```text
.
├── package.json                 # pnpm@11.21.0 根聚合脚本（dev/dev:sidecar/dev:web/typecheck/test/build）
├── pnpm-workspace.yaml          # packages/*、apps/*，声明 allowBuilds (esbuild, better-sqlite3)
├── tsconfig.base.json           # 共享严格 TypeScript 基线（ES2022 / Bundler / strict）
├── vitest.config.ts             # 根测试聚合配置（覆盖 packages/*/src 与 apps/*/src）
├── src-tauri/                   # Tauri 2 Rust 宿主
│   ├── tauri.conf.json          # 窗口 1360x860、devUrl :1420、frontendDist ../apps/web/dist
│   └── src/
│       ├── lib.rs               # 5 个 IPC 命令注册与生命周期钩子
│       ├── sidecar.rs           # Token 生成、子进程拉起、stdout 握手、Windows Job Object 清理
│       └── secrets.rs           # Windows Credential Manager 封装
├── packages/protocol/           # @novel-agent/protocol（前后端单一真相源）
│   └── src/
│       ├── handshake.ts         # SidecarReadyLine、SidecarBootstrap、HealthResponse
│       ├── project.ts           # ProjectInfo、ChapterMeta/Doc、OutlineDoc、WikiDoc、DocEntry、CreateChapterRequest、SnapshotEntry、UndoResult
│       ├── suggestion.ts        # SuggestionStatus、ChapterSuggestion、ApplySuggestionRequest
│       ├── model.ts             # ModelProviderType、ModelProviderConfig、TokenUsage
│       ├── chat.ts              # ChatMode、WriteContextOptions、ChatMessage/Request、ContextPreview*、AuditEntry、SseEvent、encode/parseSseEvent
│       └── index.ts             # 统一导出
├── apps/sidecar/                # @novel-agent/sidecar（本地回环 Agent 服务）
│   └── src/
│       ├── index.ts             # 环境变量启动、stdout 首行握手与信号处理
│       ├── dev.ts               # 开发态入口（127.0.0.1:4317 / dev-token）
│       ├── http/server.ts       # HTTP 路由、Bearer 鉴权、CORS、SSE 推送与错误处理
│       ├── agent/
│       │   ├── model-factory.ts     # Vercel AI SDK 多协议工厂（openai-compatible / anthropic / google）
│       │   ├── context-assembler.ts # 上下文拼装单一真相源（preview 与 chat 复用）
│       │   └── chat-engine.ts       # 双模式执行循环、10 个工具、截断护栏、中断与审计
│       └── storage/
│           ├── project-store.ts     # 本地文件夹读写、目录穿越校验、快照/Undo、grep_book
│           └── index-db.ts          # SQLite (better-sqlite3) FTS5 trigram 中文检索、会话与审计表
└── apps/web/                    # @novel-agent/web（React 19 桌面渲染层）
    └── src/
        ├── App.tsx                  # 顶层工作台状态、双栏折叠与 SSE 事件分发
        ├── lib/
        │   ├── bridge.ts            # Tauri IPC / 浏览器开发态桥接
        │   ├── sidecar-client.ts    # Bearer HTTP 客户端与 SSE 流式解析/中断
        │   ├── model-config.ts      # 模型配置持久化（不含 Key）与凭据读写
        │   └── markdown.ts          # 正文 Markdown 与 TipTap 文档转换
        └── components/
            ├── LaunchScreen.tsx         # 项目选择与打开入口
            ├── ChatPane.tsx             # 对话流、Agent/写作切换、上下文栏、工具卡片与追加按钮
            ├── ManuscriptPane.tsx       # TipTap 正文画布、章节侧栏、新建章节与划词悬浮 `+` 引用
            ├── suggestion-extension.ts  # TipTap 内联 Suggestion 标记与审阅扩展
            ├── UndoCapsule.tsx          # 底部一键 Undo 胶囊
            ├── ContextPreviewDialog.tsx # 发送前上下文拼装预览弹窗
            ├── ModelSettingsDialog.tsx  # 三协议模型与 API Key 设置弹窗
            └── AuditDrawer.tsx          # 模型请求审计抽屉
```

---

## 3. Sidecar HTTP API 与 SSE 协议

### HTTP 路由表（`apps/sidecar/src/http/server.ts`）

除 `GET /health` 外，全部接口均需 `Authorization: Bearer <token>`。

| 方法与路径 | 请求体 | 响应 | 说明 |
| --- | --- | --- | --- |
| `GET /health` | — | `HealthResponse` | 健康检查（免鉴权），返回版本、运行毫秒数与当前项目路径 |
| `POST /project/open` | `{ path }` | `ProjectInfo` | 打开项目目录；若无 `novel.json` 自动初始化 v2 目录结构 |
| `GET /chapters` | — | `ChapterMeta[]` | 按阅读顺序返回全部章节元信息 |
| `POST /chapters` | `CreateChapterRequest` | `201 ChapterDoc` | 新建 `chapters/NNN-chapter.md`，更新 `novel.json` 与 FTS5 |
| `GET /chapters/:id` | — | `ChapterDoc` | 读取单章元信息与正文 Markdown |
| `PUT /chapters/:id` | `{ content }` | `ChapterDoc` | 作者本人直接编辑并保存章节（更新字数与索引） |
| `GET /outline` | — | `OutlineDoc` | 读取 `outline.md` |
| `GET /wiki` | — | `WikiDoc[]` | 读取 `wiki/**/*.md` 全部设定卡 |
| `POST /context/preview` | `ContextPreviewRequest` | `ContextPreviewResponse` | 预览当前模式与配置下实际将发送的上下文分段与估算 Token |
| `POST /chat` | `ChatRequest` | `text/event-stream` | 启动 `agent` 或 `write` 对话，逐帧推送 `SseEvent` |
| `POST /chat/:sessionId/abort` | — | `{ aborted, sessionId }` | 中断指定会话进行中的模型生成 |
| `POST /suggestions/apply` | `ApplySuggestionRequest` | 审阅结果 | 接受（替换正文落盘）或拒绝指定 `ChapterSuggestion` |
| `POST /snapshots/:id/undo` | — | `UndoResult` | 将指定快照还原至目标文档并重建索引 |
| `GET /audit` | — | `AuditEntry[]` | 返回最近 60 条模型请求审计记录 |

### SSE 事件类型（10 种，`packages/protocol/src/chat.ts`）

所有帧均由 `encodeSseEvent` 编码为 `event: <type>\ndata: <json>\n\n`，前端通过 `parseSseEvent` 按 `SseEventSchema` 校验解析：

| `type` | 关键载荷 | 用途 |
| --- | --- | --- |
| `text-delta` | `{ delta }` | 助手正文增量文本 |
| `reasoning-delta` | `{ delta }` | 模型思考过程增量文本 |
| `tool-call` | `{ toolCallId, toolName, args }` | Agent 发起工具调用 |
| `tool-result` | `{ toolCallId, toolName, result, isError? }` | 工具执行返回结果 |
| `suggestion-created` | `{ suggestion: ChapterSuggestion }` | `propose_chapter_edit` 产出内联改稿提议 |
| `doc-updated` | `{ targetPath, snapshotId, summary? }` | `patch_doc` / `write_doc` 落盘后触发前端 Undo 胶囊 |
| `chapter-created` | `{ chapter: ChapterMeta }` | `create_chapter` 建章后增量更新前端章节列表 |
| `audit-entry` | `{ entry: AuditEntry }` | 本次请求完成后的完整审计条目 |
| `done` | `{ finishReason?, usage? }` | 流式生成正常结束或被中断（`aborted`） |
| `error` | `{ code?, message }` | 模型或上游异常（已脱敏） |

---

## 4. 双模式引擎、工具清单与上下文拼装

### 双模式执行策略（`apps/sidecar/src/agent/chat-engine.ts`）

基于 Vercel AI SDK（`ai` + `@ai-sdk/openai-compatible` / `@ai-sdk/anthropic` / `@ai-sdk/google`）：

- **`mode: 'agent'`（默认）**：向 `streamText` 挂载全部 10 个工具，允许最多 `maxSteps: 8` 步自主检索、阅读与结构化改稿。
- **`mode: 'write'`**：不传 `tools`，固定 `maxSteps: 1`，一轮输入一轮流式直出正文；由前端用户决定是否点击「追加到当前章」（调用 `PUT /chapters/:id`）。

### 10 个 Agent Harness 工具清单

| 工具名 | 作用 | 安全边界与护栏 |
| --- | --- | --- |
| `list_chapters` | 按顺序返回全书章节元信息 | 只读 |
| `read_chapter` | 读取指定章节并附带 1-based 行号，支持 `startLine` / `endLine` 分页 | 只读；12,000 字截断护栏 + 分页提示 |
| `create_chapter` | 创建新章节 `chapters/NNN-chapter.md`，更新 `novel.json`/FTS5 并发 `chapter-created` | 仅新建不冲突文件，不覆写已有章节 |
| `search_book` | SQLite FTS5（trigram 分词）中英文全文检索 | 只读；12,000 字截断护栏 |
| `grep_book` | 纯 Node 子串/正则逐行扫描（`scope`: `all`/`chapters`/`wiki`/`outline`，`contextLines`: `0..3`，`maxMatches`: `1..50`） | 只读；绝不扫描 `.novel/`；非法正则返回错误；12,000 字截断护栏 |
| `list_docs` | 列出 `outline.md`、`RULES.md`（若存在）与 `wiki/**/*.md` 的 `DocEntry[]` | 只读 |
| `read_doc` | 读取 `outline.md`、`RULES.md` 或 `wiki/**/*.md` | 只读；12,000 字截断护栏 |
| `propose_chapter_edit` | 产出结构化 `ChapterSuggestion` 并发 `suggestion-created` | **严禁直接写盘**，必须经前端作者审批 |
| `patch_doc` | 对非章节文档做 `oldText` → `newText` 精确替换 | **严禁碰 `chapters/`**；未命中或命中多处拒绝写入；写前自动落 `.novel/snapshots/` 快照并发 `doc-updated` |
| `write_doc` | 全量覆写 `outline.md`、`RULES.md` 或 `wiki/**/*.md` | **严禁碰 `chapters/`**；写前自动落 `.novel/snapshots/` 快照并发 `doc-updated` |

**输出长度护栏**：`MAX_TOOL_OUTPUT_CHARS = 12_000` 统一作用于 `read_chapter`、`read_doc`、`search_book`、`grep_book`，超限时截断并附带分页/缩小范围提示，防止单次工具返回撑爆上下文窗口。

### `ContextAssembler` 单一真相源（`apps/sidecar/src/agent/context-assembler.ts`）

`POST /context/preview` 与 `POST /chat` 复用同一个 `ContextAssembler.assemble()`，保证预览所见即实际发送，且透明写入 `AuditEntry.requestMessages`（不含 API Key）：

- **`agent` 模式**：`AGENT_BASE_SYSTEM_PROMPT` → `RULES.md`（存在即注入）→ 当前打开章节引用。
- **`write` 模式（按严格顺序拼装）**：
  1. `WRITE_BASE_SYSTEM_PROMPT`（系统写作指令）
  2. `RULES.md`（存在即自动注入）
  3. `outline.md`（默认包含，除非 `writeContext.includeOutline === false`）
  4. `wiki/**/*.md`（若传入 `writeContext.wikiPaths` 则按指定路径加载；否则按当前章正文与最新用户消息自动匹配标题、字号与文件名词干命中的设定卡）
  5. 上一章尾部衔接（默认取末尾 1,500 字，除非 `includePrevChapterTail === false`）
  6. 当前章正文尾部（默认 `maxChapterChars ?? 12_000` 字）
  7. 对话历史与本轮写作指令（`messages`）
- **Token 估算**：`estimateMixedTokens` 按中日韩字符与全角标点 `~0.65 token/字`、ASCII/其他字符 `~0.25 token/字` 估算总用量。

---

## 5. 前端交互与 Motion 120fps 性能铁律

- **双栏协创与专注态**：支持一键折叠左侧对话或右侧画布；`ChatPane` 顶部提供 `Agent` | `写作` 分段滑块（Motion `layoutId="chat-mode-slider"`），写作态下展开大纲开关、设定卡钉选、上下文预览弹窗入口，并在生成完成的消息底部提供「追加到当前章」按钮。
- **正文划词悬浮引用（`ManuscriptPane.tsx`）**：仅在 `pointerup`（鼠标松手）或键盘选区稳定 180ms 后显示；通过 `editor.view.coordsAtPos(to, -1)` 锚定选区末行末尾字符，按钮圆心与末行文字垂直中轴严格平齐、水平右侧留出 20px 呼吸间距并做右边界夹紧，点击即可将选区引用填入对话输入区。
- **Motion 120fps 合成铁律**：
  1. 严禁在同一动画元素上混用 GPU 合成属性（`transform` / `opacity`）与每帧触发重绘的属性（`box-shadow` / `filter`）；阴影变化必须拆至独立内层或改用 `opacity` 渐变的伪元素。
  2. 全局禁止使用 `transition-all`，所有 CSS 过渡均显式限定具体属性。
  3. 全面尊重系统 `prefers-reduced-motion` 设置。
