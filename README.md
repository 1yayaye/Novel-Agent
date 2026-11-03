# Novel Agent by matsuri

本地优先的长篇小说创作工作台。正文、大纲、知识库与创作任务保存在单个 SQLite 文件（`.novelproj`）中；AI 只生成候选草稿，经作者审阅后才写入正文。

## 功能

- 单文件项目管理：导入（UTF-8 / UTF-16 / GB18030）、快照、滚动备份、TXT / Markdown 导出
- CodeMirror 6 编辑器：中文排版、Zen 模式、按章加载
- 大纲与知识库：全书/分章细纲、人物与时间线、一致性提示
- 混合检索：FTS5 中文全文检索，向量检索不可用时自动降级
- AI 流水线：续写、重写、润色、全书问答、滚动知识分析、文风蒸馏、全书总结；外发前预览上下文并确认目标接口
- 任务控制与分析导出：支持暂停、恢复、失败步骤重试，以及当前 schema 项目的全书总结、文风样本和章节正文导出
- 差异审阅：字符级对比，按段勾选合并，版本冲突时拒绝覆盖
- 模型通信日志：完整记录每次 chat completions 的请求体与返回（含工具调用、Token 用量与时延），本地保留最近 60 条，重启后可查
- 酒馆预设导入：静态转换与直通路径并存；携带脚本的预设经脚本执行门禁逐预设确认后，由酒馆运行时兼容层按酒馆原生语义执行（ADR-0010）
- 温润拿铁视觉系统：针对小说作者量身打造的卡片叙事流（Warm Latte），14px 圆角书房质感，内置明亮纸张、羊皮手稿、夜幕写作三套主题
- 交互分层与 Action Dock：底部悬浮胶囊工具坞（大纲速查/人物卡/一键润色/字数环），右侧无干扰滑入式抽屉（故事节拍、大纲、知识库、后台任务）

应用宿主为 WinUI 3 + WebView2，打包目标为 Windows x64 便携 ZIP。

## 前端技术栈与架构

- **渲染层技术栈**：React 19 + TypeScript + Vite + Tailwind CSS v4 + Zustand
- **宿主形态**：WinUI 3 + WebView2 加载渲染层；本地服务由 Node sidecar（stdio JSON-RPC）提供
- **前端架构文档**：详见 [docs/frontend-architecture.md](docs/frontend-architecture.md)

## 环境

- Windows 10 / 11（x64）
- Node.js 20.18+（推荐 22 LTS）
- pnpm 9+（仓库锁定 `pnpm@11.21.0`）
- .NET 8 SDK（WinUI 宿主开发与打包需要）

```bash
pnpm install
pnpm dev
```

## 常用命令

```bash
pnpm start              # 一键启动：优先启动打包版 dist-winui，缺失时回退到开发模式（双击根目录「一键启动.bat」等价）
pnpm dev                # 启动 WinUI 宿主 + 渲染层热更新（等价 winui:dev）
pnpm typecheck          # TypeScript 检查
pnpm test               # 单元 / 集成测试（含 dual-track 服务层集成）
pnpm probe:native       # SQLite 与 sqlite-vec 原生模块探针（纯 Node）
pnpm build              # 构建渲染层与 sidecar
pnpm winui:package      # Windows x64 便携 ZIP
pnpm verify             # 发布前全量检查
```

便携版数据写在可执行文件旁的 `data/` 目录；打包版要求目标机器 PATH 中有 Node.js（已知限制）。项目版本兼容和能力边界见 [项目版本兼容与功能能力](docs/project-compatibility-and-capabilities.md)。旧项目不会自动迁移，也没有升级入口；新能力只对新建的当前 schema 项目开放。

## 数据与隐私

- 稿件默认只存在本机 `.novelproj` 中，不上传云端
- 无遥测、无行为追踪
- 模型 API Key 由 Windows DPAPI（CurrentUser 作用域）加密存放
- 首次向某个 API 端点发送正文前会要求确认

请勿把 `dist/`、`data/`、`*.novelproj` 或 `secrets/` 提交到 Git。

## 架构决策

非显而易见的实现约束记录在 `docs/adr/`：

- [0001 分析资产软失效与快照绑定](docs/adr/0001-soft-invalidation-and-report-snapshot-binding.md)
- [0002 两阶段 LCS 差异](docs/adr/0002-two-tier-lcs-diff-optimization.md)
- [0003 共享契约分包与门面](docs/adr/0003-shared-contract-modularization-facade.md)
- [0004 前端重构架构与状态流解耦 (React 19 + Tailwind v4 + Zustand)](docs/adr/0004-frontend-refactor-stack-and-state-architecture.md)
- [0005 渲染层组件体系与工作台交互分层 (Appica UI + drawers)](docs/adr/0005-renderer-component-and-workspace-interaction-hierarchy.md)
- [0006 视觉设计语言与领域切片重塑 (温润拿铁与故事节拍流)](docs/adr/0006-visual-direction-and-renderer-reconstruction.md)
- [0007 以完整明月流程实现全书剧情提取](docs/adr/0007-mingyue-book-summary.md)
- [0008 移除 Electron 宿主，只保留 WinUI 宿主](docs/adr/0008-remove-electron-host.md)
- [0008 预设工具调用从声明推断](docs/adr/0008-preset-tool-calling-from-declaration.md)
- [0009 连接凭据改用 Windows DPAPI 加密](docs/adr/0009-dpapi-credential-encryption.md)
- [0010 酒馆运行时兼容层——运行时仿真路线](docs/adr/0010-tavern-shim-runtime.md)


## 许可证

[MIT](LICENSE)
