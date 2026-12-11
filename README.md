# Novel Agent v2

本地优先、由 AI Agent 驱动的对话式长篇小说创作台。

> v0.1 旧版（WinUI 3 + CodeMirror 6 + 单文件 `.novelproj`）已封存在 Git Tag `v0.1-legacy`。v2 为全新架构的 Tauri 2 + React 19 + Node/TS Sidecar 工作台。

## 核心特性（v2 第一版）

- **双栏协创工作台**：左侧 Agent 对话主控台（流式输出、可折叠思考过程、工具调用卡片）与右侧 TipTap (ProseMirror) 正文画布 + 章节侧栏，支持一键折叠任一侧进入纯对话或纯写作专注态，并支持 `+ 新建章节`。
- **双模式写作引擎**：
  - **`Agent` 模式（小 Harness）**：基于 Vercel AI SDK 的多步工具调用循环（最多 8 步），内置 10 个面向长篇小说的检索、阅读、改稿与设定维护工具，带 12,000 字输出截断护栏。
  - **`写作` 模式（一轮直出）**：不挂载工具、单轮流式直出正文；发送前自动拼装规则、大纲、相关设定卡与上下文章节，生成完成后可一键「追加到当前章」（绝不自动覆写）。
- **正文划词引用**：在正文画布选中任意段落后，末行右侧弹出克制的 `+` 悬浮按钮，一键将选中片段引用到对话输入框。
- **分层写入安全边界**：
  - **正文（`chapters/*.md`）**：Agent 严禁直接覆写，只能通过 `propose_chapter_edit` 产出结构化改稿提议，在画布中以内联 Suggestion 高亮呈现，经作者点击接受后才落盘。
  - **大纲、规则与设定（`outline.md`、`RULES.md`、`wiki/**/*.md`）**：允许 Agent 通过 `patch_doc` / `write_doc` 直接更新，但每次落盘前必先写入 `.novel/snapshots/` 快照，并在界面底部弹出可点击的一键 **Undo 胶囊**。
- **项目级规则与上下文透明**：
  - 项目根目录若存在 `RULES.md`，在 `Agent` 与 `写作` 两种模式下均自动注入 System Prompt。
  - **发送前上下文拼装预览**：与真实发送复用同一 `ContextAssembler`，直观展示各分段内容、自动命中的设定卡、总字数与估算 Token。
  - **轻量请求审计面板**：记录每次模型请求的完整发送上下文、工具调用、Token 用量与耗时（API Key 自动脱敏）。
- **桌面轻壳与系统凭据加密**：Tauri 2 托管原生窗口、系统文件夹选择与本地 Sidecar 生命周期（退出自动清理子进程）；模型 API Key 存入 Windows Credential Manager，绝不明文落盘。

## 环境要求

- **Node.js**：`>= 22.0.0`
- **pnpm**：`11.x`（仓库锁定 `pnpm@11.21.0`）
- **Rust / Cargo**：最新稳定版（用于编译与测试 `src-tauri/`）
- **Windows WebView2**：Tauri 2 桌面端运行时（Windows 10/11 默认内置）

## 常用命令

```bash
# 安装工作区依赖
pnpm install

# 启动桌面端开发态（自动构建 sidecar、拉起 Vite 1420 与 Tauri 窗口）
pnpm dev

# 分别单独启动后端 Sidecar（127.0.0.1:4317，dev-token）与前端 Vite（localhost:1420）
pnpm dev:sidecar
pnpm dev:web

# 全仓类型检查、单元测试与构建
pnpm typecheck
pnpm test
pnpm build

# Rust 宿主编译检查与单元测试
cd src-tauri && cargo check && cargo test
```

## 小说项目本地文件夹结构

小说项目以标准本地文件夹存放，作者可直接用任意文本编辑器阅读、备份或纳入 Git：

```text
<NovelProjectRoot>/
├── novel.json           # 书名、元信息与章节顺序索引
├── RULES.md             # （可选）项目级写作规则与风格约束，双模式自动注入
├── outline.md           # 全书/分卷大纲
├── chapters/
│   ├── 001-chapter.md   # 章节正文（UTF-8 Markdown）
│   └── ...
├── wiki/
│   ├── characters/      # 人物设定卡（*.md）
│   ├── world/           # 世界观与地理设定（*.md）
│   └── ...
└── .novel/
    ├── index.db         # SQLite：FTS5 中文全文索引、对话与审计日志（可重建）
    └── snapshots/       # Agent 写入大纲/设定前的自动快照（支撑一键 Undo）
```

## 数据隐私与架构文档

- **数据完全本地**：所有稿件、设定、索引与快照均保存在作者指定的本地文件夹；模型 API Key 仅存于操作系统凭据管理器（浏览器开发态仅存临时 `sessionStorage`），Sidecar 不持久化任何密钥，并在审计日志与报错中自动脱敏。
- **技术架构详情**：进程拓扑、启动握手协议、完整 HTTP/SSE 接口、10 个 Agent 工具清单与前端动效约束见 [docs/architecture.md](docs/architecture.md)。

## 许可证

[MIT](LICENSE)
