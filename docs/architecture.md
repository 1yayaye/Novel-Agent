# Novel Agent v2 整体架构设计

本文档记录 v2 重建阶段已拍板的顶层架构边界，作为后续拆分子模块与并行开发（Swarm）的单一真相源。

## 1. 技术栈与进程拓扑

```text
+---------------------------------------------------------------+
| Tauri 2 Shell (Rust, src-tauri/)                              |
| - 原生窗口、文件对话框、系统凭据存储、Sidecar 进程托管          |
| - 启动时生成一次性随机 Token，注入 WebView 与 Sidecar 环境变量   |
+-----------------------+---------------------------+-----------+
                        | Tauri IPC                 | spawn + env
                        v                           v
+-----------------------------------+   +-------------------------------+
| Web Frontend (apps/web/)          |   | Node/TS Sidecar (apps/sidecar)|
| - React 19 + TypeScript + Vite    |   | - 绑定 127.0.0.1 随机端口       |
| - Tailwind CSS v4                 |-->| - Bearer Token 鉴权 HTTP/SSE  |
| - Base UI / Radix 无头组件         |   | - Vercel AI SDK Agent 循环     |
| - Motion (120fps 物理微交互)       |   | - Markdown 文件读写 + 快照     |
| - TipTap (ProseMirror) 正文画布   |   | - SQLite FTS5 索引与会话存储    |
+-----------------------------------+   +-------------------------------+
                        ^                           ^
                        +-------------+-------------+
                                      |
                         packages/protocol/ (共享契约)
```

### 通信分工
- **Tauri IPC**：仅承载桌面原生能力（打开目录选择器、窗口控制、获取 Sidecar 端口与一次性 Token、系统级凭据加解密）。
- **本地回环 HTTP + SSE**：承载全部业务 API、AI 对话流式输出、工具调用事件流与取消中断（`AbortController`）。Sidecar 仅监听 `127.0.0.1` 随机端口，所有请求必须校验启动时注入的一次性 Token。

## 2. 项目目录规划（pnpm workspace）

```text
.
├── src-tauri/           # Tauri 2 Rust 宿主（窗口、原生能力、Sidecar 托管）
├── apps/
│   ├── web/             # React 19 + Tailwind v4 + Motion + TipTap 渲染层
│   └── sidecar/         # Node/TS Agent 服务、文件操作、FTS5 索引、审计日志
├── packages/
│   └── protocol/        # 前后端共享 TypeScript 类型、Zod Schema、SSE 事件协议
└── docs/
    ├── architecture.md  # 本文档
    └── agents/          # 仓库协作规范
```

## 3. 小说项目存储结构

小说项目以**标准本地文件夹**存放，人类可直接阅读与备份，AI Agent 直接按文件语义操作：

```text
<NovelProjectRoot>/
├── novel.json           # 书名、元信息与章节顺序索引
├── outline.md           # 全书/分卷大纲
├── chapters/
│   ├── 001-chapter.md   # 章节正文（UTF-8 Markdown）
│   └── ...
├── wiki/
│   ├── characters/      # 人物卡（*.md）
│   ├── world/           # 世界观与设定（*.md）
│   └── ...
└── .novel/
    ├── index.db         # SQLite：FTS5 全文检索索引、对话与审计日志（可重建）
    └── snapshots/       # 自动写入前快照（支撑一键 Undo）
```

## 4. 核心交互范式与写入安全边界

### 双栏协创
- 主界面由 **Agent 对话主控台** 与 **实时正文画布** 组成，支持一键折叠任一侧进入纯对话或纯写作专注态。
- 视觉与动效对标高克制物理微交互（流畅弹簧过渡、流式引用药丸、内联 Suggestion 变形、底部 Undo 胶囊）。
- **Motion 性能铁律**：严禁在同一动画层混用 GPU 合成属性（`transform`/`opacity`）与触发逐帧重绘的属性（如 `box-shadow`）；拆分动画层以维持 120fps 合成。

### 分层写入审批（Trust & Safety）
1. **正文（`chapters/*.md`）**：Agent 永远不可直接覆写。Agent 只能产出结构化改稿提议（Suggestion / Patch），在 TipTap 画布中以内联 Suggestion 呈现，经作者确认后才落盘。
2. **大纲与设定（`outline.md`、`wiki/**/*.md`）**：允许 Agent 直接写入，但落盘前必须自动写入 `.novel/snapshots/` 快照，并在前端弹出可点击的 **一键 Undo 胶囊**。

## 5. Agent 引擎与审计

- **模型接入**：基于 **Vercel AI SDK**，统一支持 OpenAI 兼容端点、Anthropic 原生、Google Gemini 原生协议，原生处理流式输出、思考过程（reasoning）、多步 Tool Calling 与中断。
- **轻量请求审计面板（v1 必选）**：记录每次模型请求的实际发送上下文、工具调用参数与返回、Token 用量与耗时，供作者随时打开排查，不阻塞主交互。

## 6. 设计约束

- 遵循根目录 `AGENTS.md`（深模块、最小接口、隐藏内部复杂度）。
- v1 先跑通整体架构与核心闭环，再按独立模块拆分扩展能力，禁止提前引入未确认的重型流水线或兼容层。
