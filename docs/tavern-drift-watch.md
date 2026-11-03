# 漂移哨兵：远程注入脚本监控

`scripts/tavern-drift-watch.mjs` 抓取远程注入脚本（URL 常量，写在脚本内 `REMOTE_SCRIPTS`）的内容，
计算 SHA-256，与随仓库提交的基线 `scripts/tavern-drift-baseline.json` 比对；可选抓取酒馆助手
（[JS-Slash-Runner](https://github.com/N0VI028/JS-Slash-Runner)）GitHub 最新发布版本号一并记录。

监控对象与 docs/tavern-shim-interface.md 引言、导入器远程脚本清单（tests/preset-script-gate.test.ts）
一致：SPreset 预设运行时拉取的 `inject.js`。其内容一旦变化，`docs/tavern-shim-interface.md` 中引用的
`inject.js:NNNN` 行号与 shim 仿真语义都可能失效——这是哨兵要拦截的漂移。

## 语义

- 脚本内容 hash 变化、或基线与 URL 常量清单不同步（新增/移除条目）→ `status: 'drift'`，**退出 1**。
- 酒馆助手版本变化 → 记录为 `kind: 'tavern-helper-release'` 的结构化差异，但**不触发非零退出**：
  版本号不是兼容层仿真的依据，只有 inject.js 内容才是。
- 抓取失败（网络、非 200）→ `status: 'error'`，退出 1——无法验证不等于验证通过。
- 酒馆助手仓库目前没有任何发布（releases 为空），版本记为 `null`；出现首个发布时会报一条
  release 差异（ informational），`--update` 后归零。

## 手动运行

在仓库根目录（基线路径按相对当前目录的 `scripts/tavern-drift-baseline.json` 解析）：

```sh
node scripts/tavern-drift-watch.mjs           # 比对；有漂移 → 结构化差异 + 退出 1
node scripts/tavern-drift-watch.mjs --update  # 抓取并刷新基线；退出 0
```

输出为 JSON。`changes` 数组条目的 `kind`：

| kind | 含义 | 是否退出非零 |
| --- | --- | --- |
| `script-content` | 远程脚本内容 hash 变化（含基线/当前 hash 与体积） | 是 |
| `script-new` / `script-removed` | 基线与 `REMOTE_SCRIPTS` 常量清单不同步 | 是 |
| `tavern-helper-release` | 酒馆助手发布版本变化 | 否 |

### 发现漂移后

1. 下载当前脚本与 `.scratch/tavern-shim/inject.js` 样本 diff，对照 `docs/tavern-shim-interface.md`
   的接口清单评估 shim 语义是否受影响（哪些接口、哪些行号）。
2. 评估完毕后运行 `node scripts/tavern-drift-watch.mjs --update` 刷新基线，随结论一并提交，
   让基线 commit 成为"我们审过这次变化"的记录。

## 定时运行

建议每日一次。仓库未启用 CI（无 `.github/workflows`）；脚本只依赖 Node ≥ 18（原生 `fetch`），
不需要 `pnpm install`。可选的 workflow 文件以 `.disabled` 后缀提供于
`.github/workflows/tavern-drift-watch.yml.disabled`——把它改名为
`.github/workflows/tavern-drift-watch.yml` 即启用（每日 03:00 UTC 定时 + 手动触发，漂移时任务失败）。
本仓库当前保持不启用。
