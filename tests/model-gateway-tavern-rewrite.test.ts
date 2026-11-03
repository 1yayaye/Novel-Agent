import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConnectionStore, calculateContentTargetFingerprint } from '../src/main/connection-store'
import { ModelGateway } from '../src/main/model-gateway'
import { DiagnosticsService } from '../src/main/diagnostics'

/**
 * 直通路径的网关接入（票据 T4）：ModelGateway 经构造期注入的改写协作对象（TavernRuntime）
 * 把最终请求体送进兼容层改写往返（wire 级挂点），流式与非流式两条路径一致；
 * 协作对象产出的告警写入诊断与模型通信日志（5 秒超时照发的告警由 TavernRuntime 产生，
 * 形状一致——这里验证的是网关侧的传播）。
 */

type Rewriter = (payload: Record<string, unknown>) => Promise<{ payload: unknown; warnings: string[] }>

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve(`http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/v1`)
    })
  })
}

function createHarness(rewriter: Rewriter, handler?: (reqBody: Record<string, unknown>, res: import('node:http').ServerResponse) => void) {
  const requests: Record<string, unknown>[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      try { requests.push(JSON.parse(raw)) } catch { requests.push({}) }
      if (handler) {
        handler(requests[requests.length - 1], res)
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }))
    })
  })
  const tempDir = mkdtempSync(join(tmpdir(), 'gw-tavern-rewrite-'))
  const store = new ConnectionStore(tempDir)
  const diagnostics = new DiagnosticsService(tempDir)
  // 协作对象按生产形状注入：TavernRuntime.rewriteWirePayload 的结构签名（构造期注入）
  const gateway = new ModelGateway(store, diagnostics, { rewriteWirePayload: rewriter })
  return {
    requests,
    diagnostics,
    gateway,
    server,
    async connect(serverUrl: string) {
      const connection = store.create({
        name: '测试连接', kind: 'generation', baseUrl: serverUrl, model: 'test-model',
        isLocalService: true, contextWindow: 128000, maxOutputTokens: 1024, safetyMarginRatio: 0.1, tokenEstimationRatio: 1.5
      })
      store.confirmContentTarget(connection.id, calculateContentTargetFingerprint(connection.baseUrl, connection.model))
      return connection
    },
    cleanup() {
      server.close()
      try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
    }
  }
}

describe('ModelGateway × 兼容层改写协作对象', () => {
  it('非流式：请求体先经改写协作对象再出网，模型日志记录改写后的载荷', async () => {
    const h = createHarness(async (payload) => ({ payload: { ...payload, stop: ['###'] }, warnings: [] }))
    const serverUrl = await listen(h.server)
    const connection = await h.connect(serverUrl)
    try {
      const result = await h.gateway.chatCompletion({
        connectionId: connection.id,
        messages: [{ role: 'user', content: '写一段' }]
      })
      expect(result.text).toBe('ok')
      expect(h.requests[0].stop).toEqual(['###'])
      // 模型通信日志记录的是实际出网的（改写后）载荷
      const entry = h.diagnostics.getModelLogs().at(-1)
      expect((entry?.requestPayload as Record<string, unknown>).stop).toEqual(['###'])
    } finally {
      h.cleanup()
    }
  })

  it('流式：同一协作对象改写后的请求体出网', async () => {
    const h = createHarness(
      async (payload) => ({ payload: { ...payload, temperature: 0.42 }, warnings: [] }),
      (_body, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('data: {"choices":[{"delta":{"content":"流式正文"}}]}\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
      }
    )
    const serverUrl = await listen(h.server)
    const connection = await h.connect(serverUrl)
    try {
      const chunks = []
      for await (const chunk of h.gateway.chatCompletionStream({
        connectionId: connection.id,
        messages: [{ role: 'user', content: '写一段' }]
      })) {
        chunks.push(chunk)
      }
      expect(chunks.some((chunk) => chunk.text === '流式正文')).toBe(true)
      expect(h.requests[0].temperature).toBe(0.42)
    } finally {
      h.cleanup()
    }
  })

  it('协作对象告警写入模型通信日志与诊断 events.log', async () => {
    const warning = '兼容层脚本改写超时（5000 毫秒），请求已照发'
    const h = createHarness(async (payload) => ({ payload, warnings: [warning] }))
    const serverUrl = await listen(h.server)
    const connection = await h.connect(serverUrl)
    try {
      await h.gateway.chatCompletion({ connectionId: connection.id, messages: [{ role: 'user', content: '写一段' }] })
      const entry = h.diagnostics.getModelLogs().at(-1)
      expect(entry?.warnings).toEqual([warning])
      // 告警同时写入诊断（未开详细日志时 logDirectory 即日志根目录，events.log 在其下）
      const eventsLog = readFileSync(join(h.diagnostics.getLogState().logDirectory, 'events.log'), 'utf8')
      expect(eventsLog).toContain('兼容层脚本改写超时')
    } finally {
      h.cleanup()
    }
  })
})
