import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { computeDrift } from '../scripts/tavern-drift-watch.mjs'

const SCRIPT_URL = 'https://jnai2d9kgnbs6xzx5c.com/regex_bind/inject.js'
const SCRIPT_NAME = 'SPreset inject.js'
const SCRIPT_SHA = '399e7f3affa9d9204b7ce7ab57dbeba915420468821e570a7cea55d0d2b89fef'
const SCRIPT_SHA_CHANGED = 'a'.repeat(64)
const HELPER_REPO = 'N0VI028/JS-Slash-Runner'

// 基线与抓取结果同构：scripts 为远程注入脚本清单，tavernHelper 为酒馆助手发布版本。
const baselineOf = (sha: string, release: string | null) => ({
  generatedAt: 0,
  scripts: [{ name: SCRIPT_NAME, url: SCRIPT_URL, sha256: sha, size: 283078 }],
  tavernHelper: { repo: HELPER_REPO, release }
})
const fetchedOf = (sha: string, release: string | null) => ({
  scripts: [{ name: SCRIPT_NAME, url: SCRIPT_URL, sha256: sha, size: 283078 }],
  tavernHelper: { repo: HELPER_REPO, release }
})

describe('漂移哨兵：基线比对（computeDrift）', () => {
  it('脚本内容与版本号均未变化时无漂移', () => {
    expect(computeDrift(baselineOf(SCRIPT_SHA, 'v1.0.0'), fetchedOf(SCRIPT_SHA, 'v1.0.0'))).toEqual({
      drift: false,
      changes: []
    })
  })

  it('脚本内容 hash 变化 → 漂移，给出结构化差异（含基线与当前 hash/体积）', () => {
    const result = computeDrift(baselineOf(SCRIPT_SHA, 'v1.0.0'), fetchedOf(SCRIPT_SHA_CHANGED, 'v1.0.0'))
    expect(result.drift).toBe(true)
    expect(result.changes).toEqual([
      {
        kind: 'script-content',
        name: SCRIPT_NAME,
        url: SCRIPT_URL,
        baseline: { sha256: SCRIPT_SHA, size: 283078 },
        current: { sha256: SCRIPT_SHA_CHANGED, size: 283078 }
      }
    ])
  })

  it('基线缺少的脚本条目（远程新增 URL）→ 漂移', () => {
    const current = fetchedOf(SCRIPT_SHA, 'v1.0.0')
    current.scripts.push({ name: '新脚本', url: 'https://example.com/new.js', sha256: 'b'.repeat(64), size: 1 })
    const result = computeDrift(baselineOf(SCRIPT_SHA, 'v1.0.0'), current)
    expect(result.drift).toBe(true)
    expect(result.changes).toEqual([
      { kind: 'script-new', name: '新脚本', url: 'https://example.com/new.js' }
    ])
  })

  it('酒馆助手版本变化 → 记录为结构化差异但不计漂移（内容 hash 才是硬失败信号）', () => {
    const result = computeDrift(baselineOf(SCRIPT_SHA, 'v1.0.0'), fetchedOf(SCRIPT_SHA, 'v1.2.0'))
    expect(result.drift).toBe(false)
    expect(result.changes).toEqual([
      {
        kind: 'tavern-helper-release',
        repo: HELPER_REPO,
        baseline: { release: 'v1.0.0' },
        current: { release: 'v1.2.0' }
      }
    ])
  })

  it('脚本体积或条目名变化但 hash 相同 → 不算漂移', () => {
    const current = fetchedOf(SCRIPT_SHA, 'v1.0.0')
    current.scripts[0].size = 300000
    expect(computeDrift(baselineOf(SCRIPT_SHA, 'v1.0.0'), current)).toEqual({ drift: false, changes: [] })
  })
})

describe('漂移哨兵：CLI', () => {
  const scriptPath = fileURLToPath(new URL('../scripts/tavern-drift-watch.mjs', import.meta.url))

  it('基线缺失 → 退出 1，输出结构化错误且不发起网络请求', () => {
    const dir = mkdtempSync(join(tmpdir(), 'drift-watch-'))
    try {
      const run = spawnSync(process.execPath, [scriptPath], { cwd: dir, encoding: 'utf8', timeout: 20000 })
      expect(run.status).toBe(1)
      const report = JSON.parse(run.stdout)
      expect(report.status).toBe('error')
      expect(report.error).toContain('baseline')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
