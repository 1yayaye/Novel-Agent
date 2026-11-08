#!/usr/bin/env node
// 漂移哨兵：抓取远程注入脚本（URL 常量，见 REMOTE_SCRIPTS）的内容 hash，与随仓库提交的
// 基线记录（scripts/tavern-drift-baseline.json，相对当前工作目录）比对。酒馆助手
// （JS-Slash-Runner）GitHub 发布版本一并记录。
//
// 用法（在仓库根目录执行）：
//   node scripts/tavern-drift-watch.mjs           比对；有漂移 → 结构化差异 + 退出 1
//   node scripts/tavern-drift-watch.mjs --update  抓取并刷新基线；退出 0
//
// 语义：脚本内容 hash 变化、基线与 URL 常量清单不同步 → status 'drift'，退出 1。
// 酒馆助手版本变化只记录（kind 'tavern-helper-release'），不触发非零退出——它不是
// 兼容层仿真的依据，只有 inject.js 内容才是。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// 远程注入脚本清单。与 docs/tavern-shim-interface.md 引言、tests/preset-script-gate.test.ts
// （Meowssiah 预设导入时枚举到的远程脚本）一致；新增被监控脚本时改这里并跑 --update。
const REMOTE_SCRIPTS = [
  { name: 'SPreset inject.js', url: 'https://jnai2d9kgnbs6xzx5c.com/regex_bind/inject.js' }
]
const TAVERN_HELPER_REPO = 'N0VI028/JS-Slash-Runner'
const BASELINE_RELPATH = join('scripts', 'tavern-drift-baseline.json')

// 比对基线与抓取结果，返回 { drift, changes }。drift 为 true 时调用方应退出非零。
// 键为脚本 URL；体积变化但 hash 相同不算漂移（hash 才是内容事实）。
export function computeDrift(baseline, current) {
  const changes = []
  const prior = new Map(baseline.scripts.map((s) => [s.url, s]))
  for (const script of current.scripts) {
    const before = prior.get(script.url)
    prior.delete(script.url)
    if (!before) {
      changes.push({ kind: 'script-new', name: script.name, url: script.url })
    } else if (before.sha256 !== script.sha256) {
      changes.push({
        kind: 'script-content',
        name: script.name,
        url: script.url,
        baseline: { sha256: before.sha256, size: before.size },
        current: { sha256: script.sha256, size: script.size }
      })
    }
  }
  // 基线里残留、URL 常量清单已不含的条目：提示基线过期，--update 即可清除
  for (const stale of prior.values()) {
    changes.push({ kind: 'script-removed', name: stale.name, url: stale.url })
  }
  const beforeRelease = baseline.tavernHelper?.release ?? null
  const afterRelease = current.tavernHelper?.release ?? null
  if (beforeRelease !== afterRelease) {
    changes.push({
      kind: 'tavern-helper-release',
      repo: TAVERN_HELPER_REPO,
      baseline: { release: beforeRelease },
      current: { release: afterRelease }
    })
  }
  return { drift: changes.some((c) => c.kind !== 'tavern-helper-release'), changes }
}

async function fetchScript(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`)
  const body = Buffer.from(await res.arrayBuffer())
  return { sha256: createHash('sha256').update(body).digest('hex'), size: body.length }
}

// 返回 tag_name；仓库无任何发布（JS-Slash-Runner 现状：releases 为空）时返回 null。
async function fetchLatestRelease(repo) {
  const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { 'User-Agent': 'tavern-drift-watch', Accept: 'application/vnd.github+json' }
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`)
  const data = await res.json()
  return data.tag_name ?? null
}

async function fetchCurrent() {
  const warnings = []
  const scripts = []
  for (const target of REMOTE_SCRIPTS) {
    try {
      scripts.push({ name: target.name, url: target.url, ...(await fetchScript(target.url)) })
    } catch (err) {
      throw new Error(`抓取远程注入脚本失败 ${target.name} (${target.url}): ${err.message}`)
    }
  }
  let tavernHelper = null
  try {
    tavernHelper = { repo: TAVERN_HELPER_REPO, release: await fetchLatestRelease(TAVERN_HELPER_REPO) }
  } catch (err) {
    warnings.push(`酒馆助手版本抓取失败（不参与比对）: ${err.message}`)
  }
  return { scripts, tavernHelper, warnings }
}

async function main(argv) {
  const baselinePath = join(process.cwd(), BASELINE_RELPATH)
  const out = (report) => console.log(JSON.stringify(report, null, 2))

  if (argv.includes('--update')) {
    const current = await fetchCurrent()
    const baseline = {
      generatedAt: Date.now(),
      scripts: current.scripts,
      tavernHelper: current.tavernHelper ?? { repo: TAVERN_HELPER_REPO, release: null }
    }
    writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n')
    out({ status: 'baseline-updated', baselinePath, baseline, warnings: current.warnings })
    return 0
  }

  if (!existsSync(baselinePath)) {
    out({ status: 'error', error: `基线不存在：${baselinePath}（先在仓库根目录运行 --update 建立）` })
    return 1
  }
  let baseline
  try {
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
  } catch (err) {
    out({ status: 'error', error: `基线解析失败 ${baselinePath}: ${err.message}` })
    return 1
  }
  let current
  try {
    current = await fetchCurrent()
  } catch (err) {
    out({ status: 'error', error: err.message })
    return 1
  }
  const report = computeDrift(baseline, current)
  report.status = report.drift ? 'drift' : 'ok'
  report.warnings = current.warnings
  out(report)
  return report.drift ? 1 : 0
}

const invokedAsCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedAsCli) {
  main(process.argv.slice(2)).then(
    (code) => process.exitCode = code,
    (err) => {
      console.error(err)
      process.exitCode = 1
    }
  )
}
