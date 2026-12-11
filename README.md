# Novel Agent v2

本地优先、由 AI Agent 驱动的对话式长篇小说创作台。

> v0.1 旧版（WinUI 3 + CodeMirror 6 + 单文件 `.novelproj`）已封存在 Git Tag `v0.1-legacy`。

## 核心架构

- **桌面宿主**：Tauri 2（WebView2 轻壳，托管窗口、文件系统与本地 Sidecar 生命周期）
- **前端渲染**：React 19 + TypeScript + Tailwind CSS v4 + Base UI / Radix 无头组件 + Motion + TipTap (ProseMirror)
- **本地后端**：TypeScript / Node Sidecar（Vercel AI SDK 多协议 Agent 引擎 + 本地回环 HTTP/SSE + SQLite FTS5 检索）
- **项目存储**：本地文件夹（Markdown 正文、大纲与设定）+ 隐藏 `.novel/index.db`（FTS5 索引、会话历史与自动快照）
- **交互范式**：双栏协创（Agent 对话主控台 + 实时正文画布），正文必走内联 Suggestion 审批，大纲/设定允许直写并附带自动快照与一键 Undo 胶囊

完整架构决策与目录规划见 [docs/architecture.md](docs/architecture.md)。

## 许可证

[MIT](LICENSE)
