import { describe, expect, it, vi } from 'vitest'
import type { Config, ResolvedConfig } from '../src/config.js'
import { resolveConfig } from '../src/config.js'
import {
  applyDataSavingFollowFrame,
  applyDataSavingHistory,
  applyDataSavingProjections,
} from '../src/data-saving.js'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import { CodexPeerBridge } from '../src/codex/peer-bridge.js'
import { AcpPeerBridge } from '../src/acp/peer-bridge.js'
import { PluginControlRuntime, type PluginSettingsBinding } from '../src/control-runtime.js'
import type { ControlResult } from '../src/control-result.js'
import { CONTROL_RPC_PREFIX } from '../src/control-route.js'

const output = 'sensitive tool output '.repeat(300)
const MARKER = '\n[Compact history: output omitted]'
const PRESERVED_KEYS = new Set([
  'permissions', 'remoteStatusKnown', 'codexStatus', 'inbox', 'agentTeam', 'turnOutline',
  'imageLimits', 'turn', 'turnState', 'model', 'status', 'activeTurnId', 'modelSelection',
  'userQuestions', 'agentPreset', 'sessionListMetadata', 'title', 'sessionTitle',
  'conversationTitle', 'label', 'name', 'summary', 'metadata', 'session', 'data', 'view',
  'sessionStats', 'tokenUsage', 'contextPressure', 'todos', 'contextUsage',
  'subagentCatalog', 'subagentTiming', 'subagent',
])

function record(seq: number, type: string, data: unknown, extra: Record<string, unknown> = {}) {
  const { event, ...entry } = extra
  return {
    type: 'event',
    event: {
      type,
      seq,
      time: seq,
      data,
      ...(event as Record<string, unknown> | undefined),
    },
    ...entry,
  }
}

function page(records: unknown[], extra: Record<string, unknown> = {}) {
  return {
    cursor: 170,
    throughSeq: 170,
    hasMore: false,
    ...extra,
    records,
  }
}

function gateway(overrides: Record<string, unknown> = {}) {
  return {
    dispatch: vi.fn(async () => ({ ok: true as const, value: {} })),
    open: vi.fn(async () => (async function* () { return })()),
    failure: () => ({ code: 'FAILED', message: '', details: {} }),
    supportsCarrier: true,
    ...overrides,
  } as never
}

describe('data saving configuration', () => {
  it('defaults the plugin runtime to Go while standalone bridges remain off until injected', () => {
    expect(resolveConfig({}).dataSavingMode).toBe('go')
    expect(resolveConfig({ dataSavingMode: 'off' }).dataSavingMode).toBe('off')
    expect(resolveConfig({ dataSavingMode: 'pro' }).dataSavingMode).toBe('pro')
    expect(() => resolveConfig({ dataSavingMode: 'fast' as never })).toThrow()
    const publish = vi.fn(async () => undefined)
    expect(new HarnessRemoteBridge(gateway(), publish).dataSavingMode).toBe('off')
    expect(new CodexPeerBridge({} as never, {} as never, publish as never).dataSavingMode).toBe('off')
    expect(new AcpPeerBridge({} as never, {} as never, publish as never).dataSavingMode).toBe('off')
  })
})

describe('Go history projection', () => {
  it('keeps the latest 30 records, backfills turn/step/tool/surface dependencies, and preserves paging semantics', async () => {
    const records: unknown[] = []
    for (let index = 0; index < 70; index += 1) {
      const seq = 100 + index
      if (index === 5) records.push(record(seq, 'turn/start', { turn: 1 }))
      else if (index === 6) records.push(record(seq, 'step/start', { turn: 1, step: 1 }))
      else if (index === 10) records.push(record(seq, 'tool/call', { callId: 'old-call', turn: 1, step: 1, name: 'Read', arguments: '{}' }))
      else if (index === 12) records.push(record(seq, 'assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'anchor-a' }] } }))
      else if (index === 13) records.push(record(seq, 'assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'anchor-b' }] } }))
      else if (index === 50) records.push(record(seq, 'tool/result', { callId: 'old-call', turn: 1, step: 1, toolName: 'Read', message: { source: { callId: 'old-call' }, content: [{ type: 'tool-result', toolCallId: 'old-call', content: [{ type: 'text', text: output }] }] } }))
      else if (index === 60) records.push(record(seq, 'assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'replace' }] } }, { event: { surfaceOp: { op: 'replace', startSeq: 112, endSeq: 113 } } }))
      else records.push(record(seq, index % 3 === 0 ? 'user/message' : 'assistant/message', index % 3 === 0
        ? { content: [{ type: 'text', text: `user-${index}` }] }
        : { turn: 1, step: 1, message: { content: [{ type: 'text', text: `msg-${index}` }] } }))
    }
    const input = page(records)
    const original = structuredClone(input)
    const result = applyDataSavingHistory(input, 'go', { initial: true }) as typeof input
    expect(input).toEqual(original)
    expect(result.cursor).toBe(170)
    expect(result.throughSeq).toBe(170)
    expect(result.hasMore).toBe(true)
    const seqs = result.records.map(row => (row as { event: { seq: number } }).event.seq)
    expect(seqs.length).toBeGreaterThanOrEqual(30)
    expect(seqs.length).toBeLessThanOrEqual(60)
    expect(seqs).toEqual([...seqs].sort((left, right) => left - right))
    expect(seqs.slice(-30)).toEqual(Array.from({ length: 30 }, (_, index) => 140 + index))
    expect(seqs).toContain(105)
    expect(seqs).toContain(106)
    expect(seqs).toContain(110)
    expect(seqs).toContain(112)
    expect(seqs).toContain(113)

    const dispatch = vi.fn(async () => ({ ok: true as const, value: input }))
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
    bridge.dataSavingMode = 'go'
    const older = await bridge.call({ endpoint: 'session/page', payload: { args: { request: { sessionId: 's', beforeSeq: 171, throughSeq: 170 } } } }) as { ok: boolean; value: typeof input }
    expect(older.ok).toBe(true)
    expect(older.value.records).toHaveLength(70)
    expect(older.value.hasMore).toBe(false)
  })

  it('enforces the 60-record hard cap while retaining every latest-30 record', () => {
    const records: unknown[] = []
    for (let index = 0; index < 80; index += 1) {
      const seq = 100 + index
      if (index === 0) records.push(record(seq, 'turn/start', { turn: 1 }))
      else if (index === 1) records.push(record(seq, 'step/start', { turn: 1, step: 1 }))
      else if (index >= 2 && index < 32) records.push(record(seq, 'tool/call', { callId: `c${index - 2}`, turn: 1, step: 1, name: 'Read', arguments: '{}' }))
      else if (index >= 50) records.push(record(seq, 'tool/result', { callId: `c${index - 50}`, turn: 1, step: 1, toolName: 'Read', message: { source: { callId: `c${index - 50}` }, content: [{ type: 'tool-result', toolCallId: `c${index - 50}`, content: [{ type: 'text', text: 'ok' }] }] } }))
      else records.push(record(seq, 'user/message', { content: [{ type: 'text', text: `filler-${index}` }] }))
    }
    const result = applyDataSavingHistory(page(records), 'go', { initial: true }) as { records: unknown[]; hasMore: boolean }
    expect(result.records.length).toBeLessThanOrEqual(60)
    expect(result.hasMore).toBe(true)
    const seqs = result.records.map(row => (row as { event: { seq: number } }).event.seq)
    expect(seqs).toContain(179)
    expect(seqs).toContain(100)
    expect(seqs).toContain(101)
    expect(seqs).not.toContain(150)
    expect(seqs).not.toContain(151)
    const bySeq = new Map(seqs.map(seq => [seq, result.records.find(row => (row as { event: { seq: number } }).event.seq === seq) as { event: { type?: string; data?: Record<string, unknown> } }]))
    for (const row of bySeq.values()) {
      if (row.event.type !== 'tool/result') continue
      const callId = String(row.event.data?.callId)
      expect([...bySeq.values()].some(candidate => candidate.event.type === 'tool/call' && String(candidate.event.data?.callId) === callId)).toBe(true)
    }
  })

  it('compresses large tool payloads while preserving attachments, meta, UI tools, errors and correlations', () => {
    const meta = { huge: 'm'.repeat(3_000) }
    const uiResultMeta = { panel: 'u'.repeat(3_000) }
    const attachment = (id: string, type: string) => ({ type, attachment: { attachmentId: id, bytes: 12 } })
    const toolResult = record(200, 'tool/result', {
      callId: 'call-9',
      toolName: 'Read',
      turn: 1,
      step: 1,
      meta,
      uiResultMeta,
      message: {
        source: { callId: 'call-9' },
        content: [{
          type: 'tool-result',
          toolCallId: 'call-9',
          content: [
            { type: 'text', text: 'a'.repeat(2_000) },
            { type: 'text', text: 'b'.repeat(2_000) },
            { type: 'text', text: 'c'.repeat(2_000) },
            { type: 'text', text: 'error output', isError: true },
            attachment('img', 'image'),
            attachment('file', 'file'),
            attachment('audio', 'audio'),
            attachment('video', 'video'),
          ],
        }],
      },
    }, { view: { for: 'result', view: { title: 'Read', raw: 'v'.repeat(2_000) } } })
    const uiTools = ['ui_render', 'ui_patch', 'ui_compose', 'ui_render_widget'].flatMap((name, index) => [
      record(210 + index * 2, 'tool/call', { callId: `ui-${index}`, name, arguments: JSON.stringify({ definition: 'x'.repeat(4_000) }), meta }, { view: { for: 'call', view: { title: name, raw: 'x'.repeat(4_000) } } }),
      record(211 + index * 2, 'tool/result', { callId: `ui-${index}`, toolName: name, output: 'y'.repeat(4_000), meta, uiResultMeta, message: { source: { callId: `ui-${index}` }, content: [{ type: 'tool-result', toolCallId: `ui-${index}`, content: [{ type: 'text', text: 'z'.repeat(4_000) }] }] } }, { view: { for: 'result', view: { title: name, raw: 'z'.repeat(4_000) } } }),
    ])
    const originalUi = structuredClone(uiTools)
    const result = applyDataSavingHistory(page([toolResult, ...uiTools]), 'go', { initial: false }) as { records: unknown[] }
    const transformed = result.records[0] as unknown as {
      event: {
        data: {
          meta: unknown
          uiResultMeta: unknown
          callId: string
          message: { content: Array<{ toolCallId: string; isError?: boolean; content: Array<Record<string, unknown>> }> }
        }
      }
    }
    const text = JSON.stringify(transformed)
    expect(text).not.toContain('a'.repeat(2_000))
    expect(transformed.event.data.meta).toEqual(meta)
    expect(transformed.event.data.uiResultMeta).toEqual(uiResultMeta)
    expect(transformed.event.data.callId).toBe('call-9')
    const blocks = transformed.event.data.message.content[0]!
    expect(blocks.toolCallId).toBe('call-9')
    expect(blocks.isError).toBe(true)
    expect(blocks.content.some(block => block.isError === true)).toBe(true)
    expect((blocks.content[0] as { text: string }).text).toContain(MARKER)
    expect(blocks.content.find(block => block.type === 'image')).toEqual(attachment('img', 'image'))
    expect(blocks.content.find(block => block.type === 'file')).toEqual(attachment('file', 'file'))
    expect(blocks.content.find(block => block.type === 'audio')).toEqual(attachment('audio', 'audio'))
    expect(blocks.content.find(block => block.type === 'video')).toEqual(attachment('video', 'video'))
    expect(result.records.slice(1)).toEqual(originalUi)
  })
})

describe('Go projection budget', () => {
  it('bounds projections by 16 KiB per entry and 256 KiB per frame while preserving whitelist and intelligent-ui.*', () => {
    const values: Record<string, unknown> = {
      title: 'Session',
      permissions: { currentValue: 'default' },
      remoteStatusKnown: true,
      codexStatus: 'idle',
      inbox: { 'next-turn': [] },
      imageLimits: { maxBytes: 1024 },
      sessionListMetadata: { blank: false },
      agentPreset: 'ptc',
      turnOutline: 't'.repeat(20_000),
      contextPanel: 'p'.repeat(20_000),
      'intelligent-ui.panel': 'i'.repeat(200_000),
    }
    for (let index = 0; index < 40; index += 1) values[`plugin${index}`] = 'q'.repeat(10 * 1024)
    const result = applyDataSavingProjections({ items: [{ projections: { asOfSeq: 1, values } }] }, 'go') as {
      items: Array<{ projections: { asOfSeq: number; values: Record<string, unknown> } }>
    }
    const filtered = result.items[0]!.projections.values
    expect(filtered.title).toBe('Session')
    expect(filtered.permissions).toEqual({ currentValue: 'default' })
    expect(filtered.turnOutline).toBe('t'.repeat(20_000))
    expect(filtered['intelligent-ui.panel']).toBe('i'.repeat(200_000))
    expect(filtered.contextPanel).toBeUndefined()
    expect(filtered.plugin0).toBeDefined()
    expect(filtered.plugin39).toBeUndefined()
    let normalUsed = 0
    for (const [key, value] of Object.entries(filtered)) {
      if (key.startsWith('intelligent-ui.') || PRESERVED_KEYS.has(key)) continue
      normalUsed += Buffer.byteLength(JSON.stringify(value))
    }
    expect(normalUsed).toBeLessThanOrEqual(256 * 1024)
  })

  it('applies projection pruning on outbound Harness list/projection responses', async () => {
    const session = {
      sessionId: 's1',
      projections: {
        asOfSeq: 1,
        values: {
          title: 'Titled',
          contextPanel: 'p'.repeat(20 * 1024),
          'intelligent-ui.context': 'i'.repeat(20 * 1024),
        },
      },
    }
    const dispatch = vi.fn(async () => ({ ok: true as const, value: { items: [session] } }))
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
    bridge.dataSavingMode = 'go'
    const result = await bridge.call({ endpoint: 'session/list', payload: { args: {} } }) as { ok: boolean; value: { items: Array<{ projections: { values: Record<string, unknown> } }> } }
    const values = result.value.items[0]!.projections.values
    expect(values.title).toBe('Titled')
    expect(values.contextPanel).toBeUndefined()
    expect(values['intelligent-ui.context']).toBe('i'.repeat(20 * 1024))
    expect(applyDataSavingFollowFrame({
      type: 'projection',
      key: 'contextPanel',
      value: 'p'.repeat(20 * 1024),
    }, 'go')).toMatchObject({ drop: true })
    expect(applyDataSavingFollowFrame({
      type: 'projection',
      key: 'intelligent-ui.context',
      value: 'i'.repeat(20 * 1024),
    }, 'go')).toMatchObject({ drop: false })
  })
})

describe('Pro reasoning filtering', () => {
  it('strips historical reasoning blocks and replay chunks while preserving message content, usage, source and tool calls', () => {
    const assistant = record(1, 'assistant/message', {
      turn: 1,
      step: 1,
      usage: { inputTokens: 10, outputTokens: 5 },
      stream: [
        { type: 'reasoning-chunks', texts: ['secret thinking'] },
        { type: 'text-chunks', texts: ['final'] },
        { type: 'tool-call-chunks', callId: 'c1', deltas: ['{}'] },
      ],
      message: {
        id: 'm1',
        role: 'assistant',
        source: { kind: 'model', provider: 'openai', model: 'gpt-test' },
        content: [
          { type: 'reasoning', text: 'secret thinking' },
          { type: 'text', text: 'final answer' },
          { type: 'tool-call', id: 'c1', name: 'Read', arguments: '{}' },
        ],
      },
    }, { event: { surfaceOp: 'append' } })
    const snapshot = {
      type: 'snapshot',
      cursor: 10,
      throughSeq: 10,
      hasMore: false,
      records: [assistant],
      assistantStream: {
        revision: 3,
        activeAttempt: {
          attemptId: 'a1',
          nextIndex: 3,
          stream: [
            { type: 'reasoning-chunks', texts: ['secret'] },
            { type: 'text-chunks', texts: ['visible'] },
          ],
        },
      },
    }
    const result = applyDataSavingHistory(snapshot, 'pro', { initial: true }) as unknown as {
      records: Array<{ event: { seq: number; surfaceOp: unknown; data: { usage: unknown; stream: Array<{ type: string }>; message: { source: unknown; content: Array<{ type: string }> } } } }>
      assistantStream: { revision: number; activeAttempt: { nextIndex: number; stream: Array<{ type: string }> } }
      cursor: number
      throughSeq: number
    }
    const event = result.records[0]!.event
    expect(event.seq).toBe(1)
    expect(event.surfaceOp).toBe('append')
    expect(event.data.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
    expect(event.data.stream.map(row => row.type)).toEqual(['text-chunks', 'tool-call-chunks'])
    expect(event.data.message.source).toEqual({ kind: 'model', provider: 'openai', model: 'gpt-test' })
    expect(event.data.message.content.map(block => block.type)).toEqual(['text', 'tool-call'])
    expect(result.assistantStream.revision).toBe(3)
    expect(result.assistantStream.activeAttempt.nextIndex).toBe(3)
    expect(result.assistantStream.activeAttempt.stream.map(row => row.type)).toEqual(['reasoning-chunks', 'text-chunks'])
    expect(result.cursor).toBe(10)
    expect(result.throughSeq).toBe(10)
  })

  it('never filters live session/follow assistant stream frames', async () => {
    const snapshot = {
      type: 'snapshot',
      cursor: 2,
      throughSeq: 2,
      hasMore: false,
      records: [record(1, 'assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: 'hist' }, { type: 'text', text: 'answer' }] } })],
      assistantStream: { revision: 0 },
    }
    const liveEvent = { type: 'event', event: { type: 'assistant/chunk', seq: 3, time: 3, data: { chunk: { type: 'reasoning-delta', text: 'live-think' } } } }
    const liveAssistantStream = { type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'stream-think' } } }
    const publish = vi.fn(async (_event: string, _data: unknown) => undefined)
    const source = async function* () {
      yield snapshot
      yield liveEvent
      yield liveAssistantStream
    }
    const bridge = new HarnessRemoteBridge(gateway({ open: vi.fn(async () => source()) }), publish)
    bridge.dataSavingMode = 'pro'
    await bridge.openStream({ streamId: 'follow', endpoint: 'session/follow', payload: { args: { request: { address: { kind: 'session', sessionId: 's' } } } } })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', expect.objectContaining({ streamId: 'follow' })))
    const frames = publish.mock.calls
      .filter(([event]) => event === 'harness.remote.frame')
      .map(([, frame]) => frame as { value?: unknown })
    expect(frames).toHaveLength(3)
    expect(JSON.stringify(frames[0]!.value)).not.toContain('hist')
    expect(frames[1]!.value).toBe(liveEvent)
    expect(frames[2]!.value).toBe(liveAssistantStream)
  })
})

describe('CodeX and ACP dsh/sessionHistory coverage', () => {
  it('applies Go trimming and Pro reasoning removal to CodeX history', async () => {
    const records = Array.from({ length: 40 }, (_, index) => record(index + 1, index === 39 ? 'assistant/message' : 'user/message', index === 39
      ? { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: 'think' }, { type: 'text', text: 'reply' }] } }
      : { content: [{ type: 'text', text: `u${index}` }] }))
    const domain = { call: vi.fn(async () => ({ header: { id: 'codex:t' }, cursor: 40, nextTurn: 2, records, hasMore: false })) }
    const goBridge = new CodexPeerBridge(domain as never, { connectionId: 'c' } as never, vi.fn(async () => undefined), undefined, { mode: 'go' })
    const go = await goBridge.call({ method: 'dsh/sessionHistory', params: { threadId: 't' } }) as { records: Array<{ event: { seq: number } }>; hasMore: boolean }
    expect(go.records.length).toBeGreaterThanOrEqual(30)
    expect(go.records.length).toBeLessThanOrEqual(60)
    expect(go.hasMore).toBe(true)
    expect(go.records.at(-1)!.event.seq).toBe(40)
    const proBridge = new CodexPeerBridge(domain as never, { connectionId: 'c' } as never, vi.fn(async () => undefined), undefined, { mode: 'pro' })
    const pro = await proBridge.call({ method: 'dsh/sessionHistory', params: { threadId: 't', beforeSeq: 41 } }) as { records: Array<{ event: { data: { message?: { content: Array<{ type: string }> } } } }> }
    const finalEvent = pro.records.at(-1)!
    expect(finalEvent.event.data.message!.content.map(block => block.type)).toEqual(['text'])
  })

  it('applies Go trimming plus oldestSeq and Pro reasoning removal to ACP history', async () => {
    const events = Array.from({ length: 45 }, (_, index) => ({
      event: {
        type: index === 44 ? 'assistant/message' : 'user/message',
        seq: index + 1,
        time: index + 1,
        data: index === 44
          ? { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: 'acp-think' }, { type: 'text', text: 'acp-reply' }] } }
          : { content: [{ type: 'text', text: `acp-${index}` }] },
      },
    }))
    const domain = { call: vi.fn(async () => ({ events, hasMore: false, running: false })) }
    const goBridge = new AcpPeerBridge(domain as never, { connectionId: 'c' } as never, vi.fn(async () => undefined), undefined, { mode: 'go' })
    const go = await goBridge.call({ method: 'dsh/sessionHistory', params: { sessionId: 's', backend: 'claude' } }) as { events: Array<{ event: { seq: number } }>; hasMore: boolean; oldestSeq?: number }
    expect(go.events.length).toBeGreaterThanOrEqual(30)
    expect(go.events.length).toBeLessThanOrEqual(60)
    expect(go.hasMore).toBe(true)
    expect(go.oldestSeq).toBe(go.events[0]!.event.seq)
    expect(go.events.at(-1)!.event.seq).toBe(45)
    const proBridge = new AcpPeerBridge(domain as never, { connectionId: 'c' } as never, vi.fn(async () => undefined), undefined, { mode: 'pro' })
    const pro = await proBridge.call({ method: 'dsh/sessionHistory', params: { sessionId: 's', backend: 'claude', beforeSeq: 46 } }) as { events: Array<{ event: { data: { message?: { content: Array<{ type: string }> } } } }> }
    expect(pro.events.at(-1)!.event.data.message!.content.map(block => block.type)).toEqual(['text'])
  })
})

describe('off mode and control plane', () => {
  it('leaves history untouched in off mode and still honors per-connection compact history', async () => {
    const original = page([
      record(1, 'turn/start', { turn: 1 }),
      record(2, 'assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: 'keep' }, { type: 'text', text: 'hello' }] } }),
    ])
    expect(applyDataSavingHistory(original, 'off', { initial: true })).toBe(original)
    const dispatch = vi.fn(async () => ({ ok: true as const, value: original }))
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
    expect(await bridge.call({ endpoint: 'session/page', payload: { args: {} } })).toEqual({ ok: true, value: original })
    bridge.compactHistoryEnabled = true
    const compacted = await bridge.call({ endpoint: 'session/page', payload: { args: {} } }) as { ok: boolean; value: { records: Array<{ event: { data: { message?: { content: Array<{ type: string }> } } } }> } }
    expect(compacted.value.records[1]!.event.data.message!.content.map(block => block.type)).toEqual(['reasoning', 'text'])
  })

  it('validates and persists settings.dataSaving.set and hot-updates the Host runtime policy', async () => {
    let stored: Config = {}
    const settings: PluginSettingsBinding = {
      get: () => structuredClone(stored),
      replace: async section => { stored = structuredClone(section as Config) },
    }
    const setDataSavingMode = vi.fn()
    let handler: ((endpoint: string, payload: unknown, signal: AbortSignal) => Promise<ControlResult<unknown>>) | undefined
    const control = new PluginControlRuntime(
      resolveConfig(stored),
      'unused-directory',
      settings,
      undefined,
      { setDataSavingMode } as never,
    )
    control.register({
      rpc: {
        handle: (channel: string, next: typeof handler) => {
          expect(channel).toBe(CONTROL_RPC_PREFIX)
          handler = next
          return async () => undefined
        },
      },
    } as never)
    expect(handler).toBeDefined()
    const signal = new AbortController().signal
    const initial = await handler!('settings.get', {}, signal) as { ok: boolean; value: { config: { dataSavingMode?: string } } }
    expect(initial).toMatchObject({ ok: true, value: { config: { dataSavingMode: 'go' } } })
    await expect(handler!('settings.dataSaving.set', { mode: 'fast' }, signal)).resolves.toMatchObject({ ok: false })
    await expect(handler!('settings.dataSaving.set', { mode: 'go', extra: true }, signal)).resolves.toMatchObject({ ok: false })
    await expect(handler!('settings.dataSaving.set', {}, signal)).resolves.toMatchObject({ ok: false })
    expect(setDataSavingMode).not.toHaveBeenCalled()
    expect(stored.dataSavingMode ?? 'go').toBe('go')
    const updated = await handler!('settings.dataSaving.set', { mode: 'pro' }, signal) as { ok: boolean; value: { config: { dataSavingMode?: string } } }
    expect(updated).toMatchObject({ ok: true, value: { config: { dataSavingMode: 'pro' } } })
    expect(setDataSavingMode).toHaveBeenCalledWith('pro')
    expect(stored.dataSavingMode).toBe('pro')
    expect(resolveConfig(stored).dataSavingMode).toBe('pro')
  })
})

describe('reviewer regression cases', () => {
  it('M1: paginates sparse history without gaps using the contiguous tail boundary', async () => {
    const seqOf = (entry: unknown): number => (entry as { event: { seq: number } }).event.seq
    const oldDeps = [
      record(10, 'turn/start', { turn: 1 }),
      record(12, 'step/start', { turn: 1, step: 1 }),
      record(15, 'assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'anchor-a' }] } }),
      record(16, 'assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'anchor-b' }] } }),
      record(20, 'tool/call', { callId: 'old', turn: 1, step: 1, name: 'Read', arguments: '{}' }),
    ]
    const latest = Array.from({ length: 31 }, (_, index) => {
      const seq = 100 + index * 2
      if (index === 5) {
        return record(seq, 'tool/result', {
          callId: 'old', turn: 1, step: 1, toolName: 'Read',
          message: { source: { callId: 'old' }, content: [{ type: 'tool-result', toolCallId: 'old', content: [{ type: 'text', text: 'ok' }] }] },
        })
      }
      if (index === 10) {
        return record(seq, 'assistant/message', {
          turn: 1, step: 1, message: { content: [{ type: 'text', text: 'replace' }] },
        }, { event: { surfaceOp: { op: 'replace', startSeq: 15, endSeq: 16 } } })
      }
      return record(seq, 'user/message', { content: [{ type: 'text', text: `latest-${index}` }] })
    })
    const middle = Array.from({ length: 35 }, (_, index) => record(30 + index * 2, 'user/message', {
      content: [{ type: 'text', text: `middle-${index}` }],
    }))
    const full = [...oldDeps, ...middle, ...latest]
    const initialRecords = [...oldDeps, ...latest]
    const dispatch = vi.fn(async (_endpoint: string, payload: { args: { request: { beforeSeq?: number; maxMessages?: number } } }) => {
      const request = payload.args.request
      if (request.beforeSeq === undefined) return { ok: true as const, value: page(initialRecords, { hasMore: true }) }
      const eligible = full.filter(entry => seqOf(entry) < request.beforeSeq!)
      const limit = request.maxMessages ?? 20
      const slice = eligible.slice(Math.max(0, eligible.length - limit))
      return { ok: true as const, value: page(slice, { hasMore: eligible.length > slice.length, cursor: seqOf(slice.at(-1) ?? { event: { seq: -1 } }) }) }
    })
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
    bridge.dataSavingMode = 'go'
    const initial = await bridge.call({ endpoint: 'session/page', payload: { args: { request: { sessionId: 's', maxMessages: 60 } } } }) as {
      ok: boolean
      value: { records: unknown[]; hasMore: boolean; oldestSeq?: number }
    }
    expect(initial.ok).toBe(true)
    expect(initial.value.hasMore).toBe(true)
    expect(initial.value.oldestSeq).toBe(102)
    const seen = new Set(initial.value.records.map(seqOf))
    expect(seen.has(10)).toBe(true)
    expect(seen.has(20)).toBe(true)
    expect(seen.has(15)).toBe(true)
    let beforeSeq = initial.value.oldestSeq
    let rounds = 0
    while (beforeSeq !== undefined && beforeSeq > 0 && rounds < 20) {
      const older = await bridge.call({
        endpoint: 'session/page',
        payload: { args: { request: { sessionId: 's', beforeSeq, maxMessages: 10 } } },
      }) as { ok: boolean; value: { records: unknown[]; hasMore?: boolean } }
      expect(older.ok).toBe(true)
      for (const row of older.value.records) seen.add(seqOf(row))
      rounds += 1
      if (older.value.hasMore !== true) break
      const next = Math.min(...older.value.records.map(seqOf))
      expect(next).toBeLessThan(beforeSeq)
      beforeSeq = next
    }
    expect(rounds).toBeGreaterThan(1)
    for (const entry of full) expect(seen.has(seqOf(entry))).toBe(true)
  })

  it('M2: never emits dangling tool/result references under the hard cap', () => {
    const records: unknown[] = []
    for (let index = 0; index < 90; index += 1) {
      const seq = 200 + index
      if (index === 0) records.push(record(seq, 'turn/start', { turn: 1 }))
      else if (index === 1) records.push(record(seq, 'step/start', { turn: 1, step: 1 }))
      else if (index >= 5 && index < 35) records.push(record(seq, 'tool/call', { callId: `p${index - 5}`, turn: 1, step: 1, name: 'Read', arguments: '{}' }))
      else if (index >= 60) records.push(record(seq, 'tool/result', { callId: `p${index - 60}`, turn: 1, step: 1, toolName: 'Read', message: { source: { callId: `p${index - 60}` }, content: [{ type: 'tool-result', toolCallId: `p${index - 60}`, content: [{ type: 'text', text: 'x'.repeat(600) }] }] } }))
      else records.push(record(seq, 'user/message', { content: [{ type: 'text', text: `spacer-${index}` }] }))
    }
    const result = applyDataSavingHistory(page(records), 'go', { initial: true }) as { records: unknown[]; hasMore: boolean }
    expect(result.records.length).toBeLessThanOrEqual(60)
    const events = result.records.map(row => (row as { event: { type: string; data?: Record<string, unknown> } }).event)
    const calls = new Set(events.filter(event => event.type === 'tool/call').map(event => String(event.data?.callId)))
    const results = events.filter(event => event.type === 'tool/result')
    expect(results.length).toBeGreaterThan(0)
    for (const event of results) expect(calls.has(String(event.data?.callId))).toBe(true)
  })

  it('M3: keeps complete CodeX historyDetail in Go and filters its reasoning in Pro', async () => {
    const detailOutput = 'detail-output-'.repeat(500)
    const rawDetail = record(1, 'tool/result', {
      callId: 'detail-call',
      toolName: 'Read',
      message: {
        source: { callId: 'detail-call' },
        content: [{
          type: 'tool-result',
          toolCallId: 'detail-call',
          content: [
            { type: 'text', text: detailOutput },
            { type: 'reasoning', text: 'detail-secret-thinking' },
          ],
        }],
      },
    })
    const domain = {
      call: vi.fn(async (_connectionId: string, input: { method: string }) => {
        if (input.method === 'thread/read') return { thread: { id: 't' } }
        return { header: { id: 'codex:t' }, cursor: 1, nextTurn: 2, records: [rawDetail], hasMore: false }
      }),
    }
    const stage = async (bridge: CodexPeerBridge): Promise<string> => {
      const preview = await bridge.call({
        method: 'dsh/sessionHistory',
        params: { threadId: 't', maxMessages: 10 },
        previewHistory: true,
      }) as { records: Array<{ event: { data: { remoteDetail?: { detailId: string } } } }> }
      return preview.records[0]!.event.data.remoteDetail!.detailId
    }
    const goBridge = new CodexPeerBridge(domain as never, { connectionId: 'c1' } as never, vi.fn(async () => undefined), undefined, { mode: 'go' })
    const goDetailId = await stage(goBridge)
    const goDetail = await goBridge.call({ method: 'dsh/historyDetail', params: { threadId: 't', detailId: goDetailId } })
    expect(goDetail).toEqual(rawDetail)
    const proBridge = new CodexPeerBridge(domain as never, { connectionId: 'c2' } as never, vi.fn(async () => undefined), undefined, { mode: 'pro' })
    const proDetailId = await stage(proBridge)
    const proDetail = await proBridge.call({ method: 'dsh/historyDetail', params: { threadId: 't', detailId: proDetailId } })
    const serialized = JSON.stringify(proDetail)
    expect(serialized).not.toContain('detail-secret-thinking')
    expect(serialized).toContain(detailOutput)
  })

  it('M4/M5: preserves activeAttempt alignment, handles all-reasoning messages, and keeps resync snapshots consistent', () => {
    const snapshot = {
      type: 'snapshot',
      cursor: 7,
      throughSeq: 7,
      hasMore: false,
      records: [record(1, 'assistant/message', {
        turn: 1,
        step: 1,
        usage: { inputTokens: 3, outputTokens: 2 },
        stream: [{ type: 'reasoning-chunks', texts: ['history-think'] }],
        message: {
          id: 'm1',
          role: 'assistant',
          source: { kind: 'model', provider: 'openai', model: 'gpt-test' },
          content: [{ type: 'reasoning', text: 'history-think' }],
        },
      })],
      assistantStream: {
        revision: 7,
        activeAttempt: {
          attemptId: 'attempt-1',
          turn: 1,
          step: 1,
          nextIndex: 4,
          stream: [
            { type: 'reasoning-chunks', texts: ['live-think'] },
            { type: 'text-chunks', texts: ['live-text'] },
          ],
        },
      },
    }
    const first = applyDataSavingHistory(snapshot, 'pro', { initial: true, snapshot: true }) as unknown as {
      records: Array<{ event: { seq: number; data: { usage: unknown; stream: unknown[]; message: { source: unknown; content: unknown[] } } } }>
      assistantStream: unknown
      cursor: number
      throughSeq: number
    }
    const event = first.records[0]!.event
    expect(event.seq).toBe(1)
    expect(event.data.usage).toEqual({ inputTokens: 3, outputTokens: 2 })
    expect(event.data.stream).toEqual([])
    expect(event.data.message.source).toEqual({ kind: 'model', provider: 'openai', model: 'gpt-test' })
    expect(event.data.message.content).toEqual([])
    expect(first.assistantStream).toEqual(snapshot.assistantStream)
    expect(first.cursor).toBe(7)
    expect(first.throughSeq).toBe(7)
    const second = applyDataSavingHistory(first, 'pro', { initial: true, snapshot: true })
    expect(second).toEqual(first)
  })

  it('M6: enforces safety ceilings on exempt projections and truncates deep nested containers', () => {
    const single = applyDataSavingProjections({
      projections: {
        asOfSeq: 1,
        values: {
          title: 'T',
          'intelligent-ui.huge': 'h'.repeat(600 * 1024),
          plugin: 'p'.repeat(10 * 1024),
        },
      },
    }, 'go') as { projections: { values: Record<string, unknown> } }
    expect(single.projections.values.title).toBe('T')
    expect(single.projections.values['intelligent-ui.huge']).toBeUndefined()
    expect(single.projections.values.plugin).toBe('p'.repeat(10 * 1024))

    const multi = applyDataSavingProjections({
      projections: {
        asOfSeq: 1,
        values: {
          title: 'T',
          'intelligent-ui.a': 'a'.repeat(400 * 1024),
          'intelligent-ui.b': 'b'.repeat(400 * 1024),
          'intelligent-ui.c': 'c'.repeat(400 * 1024),
          plugin: 'p'.repeat(10 * 1024),
        },
      },
    }, 'go') as { projections: { values: Record<string, unknown> } }
    expect(multi.projections.values.title).toBe('T')
    expect(multi.projections.values['intelligent-ui.a']).toBeDefined()
    expect(multi.projections.values['intelligent-ui.c']).toBeUndefined()
    expect(Buffer.byteLength(JSON.stringify(multi.projections.values))).toBeLessThanOrEqual(1024 * 1024)

    let deepProjection: unknown = { leaf: 'z'.repeat(20 * 1024) }
    for (let depth = 0; depth < 80; depth += 1) deepProjection = { value: deepProjection }
    const projected = applyDataSavingProjections(deepProjection, 'go')
    const projectedText = JSON.stringify(projected)
    expect(projectedText).not.toContain('z'.repeat(1024))
    expect(projectedText.length).toBeLessThan(4096)

    let deepBlock: unknown = { type: 'text', text: `deep-secret-${'d'.repeat(2_000)}` }
    for (let depth = 0; depth < 80; depth += 1) {
      deepBlock = { type: 'tool-result', toolCallId: 'deep', content: [deepBlock] }
    }
    const deepEntry = record(1, 'tool/result', {
      callId: 'deep',
      toolName: 'Read',
      message: { source: { callId: 'deep' }, content: [deepBlock] },
    })
    const deepResult = applyDataSavingHistory(page([deepEntry]), 'go', { initial: false })
    const deepText = JSON.stringify(deepResult)
    expect(deepText).not.toContain('deep-secret-')
    expect(deepText.length).toBeLessThan(64 * 1024)
  })

  it('M7: preserves embedded UI tool-result blocks using callId/name mappings in the batch', () => {
    const callEntry = record(1, 'tool/call', {
      callId: 'ui-1',
      name: 'ui_render',
      turn: 1,
      step: 1,
      arguments: JSON.stringify({ definition: 'x'.repeat(4_000) }),
    }, { view: { for: 'call', view: { title: 'ui_render', raw: 'v'.repeat(2_000) } } })
    const assistantEntry = record(2, 'assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'm1',
        role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
        content: [
          { type: 'text', text: 'answer' },
          {
            type: 'tool-result',
            toolCallId: 'ui-1',
            content: [{ type: 'text', text: 'u'.repeat(4_000) }],
            extra: { raw: 'r'.repeat(4_000) },
          },
        ],
      },
    })
    const resultEntry = record(3, 'tool/result', {
      callId: 'ui-1',
      turn: 1,
      step: 1,
      message: {
        source: { callId: 'ui-1' },
        content: [{ type: 'tool-result', toolCallId: 'ui-1', content: [{ type: 'text', text: 'v'.repeat(4_000) }] }],
      },
    })
    const original = structuredClone([callEntry, assistantEntry, resultEntry])
    const result = applyDataSavingHistory(page(original), 'go', { initial: false }) as { records: unknown[] }
    expect(result.records).toEqual(original)
  })

  it('M8: serializes concurrent settings.dataSaving.set writes and keeps mode snapshots for in-flight requests', async () => {
    let stored: Config = {}
    const applied: string[] = []
    let active = 0
    let maxActive = 0
    const settings: PluginSettingsBinding = {
      get: () => structuredClone(stored),
      replace: async section => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise(resolve => setTimeout(resolve, 20))
        stored = structuredClone(section as Config)
        active -= 1
      },
    }
    const hostModes: string[] = []
    let handler: ((endpoint: string, payload: unknown, signal: AbortSignal) => Promise<ControlResult<unknown>>) | undefined
    const control = new PluginControlRuntime(
      resolveConfig(stored),
      'unused-directory',
      settings,
      undefined,
      { setDataSavingMode: (mode: string) => { hostModes.push(mode) } } as never,
    )
    control.register({
      rpc: {
        handle: (channel: string, next: typeof handler) => {
          expect(channel).toBe(CONTROL_RPC_PREFIX)
          handler = next
          return async () => undefined
        },
      },
    } as never)
    const signal = new AbortController().signal
    const responses = await Promise.all([
      handler!('settings.dataSaving.set', { mode: 'off' }, signal),
      handler!('settings.dataSaving.set', { mode: 'go' }, signal),
      handler!('settings.dataSaving.set', { mode: 'pro' }, signal),
    ]) as Array<{ ok: boolean; value: { config: { dataSavingMode?: string } } }>
    expect(maxActive).toBe(1)
    expect(hostModes).toEqual(['off', 'go', 'pro'])
    expect(stored.dataSavingMode).toBe('pro')
    expect(responses.map(response => response.value.config.dataSavingMode)).toEqual(['off', 'go', 'pro'])
    applied.push(...hostModes)
    expect(applied).toEqual(['off', 'go', 'pro'])

    const records = Array.from({ length: 40 }, (_, index) => index === 39
      ? record(40, 'assistant/message', { turn: 1, step: 1, message: { source: { kind: 'model' }, content: [{ type: 'reasoning', text: 'mid-think' }, { type: 'text', text: 'reply' }] } })
      : record(index + 1, 'user/message', { content: [{ type: 'text', text: `u${index}` }] }))
    let releaseHarness!: () => void
    const dispatch = vi.fn(() => new Promise(resolve => {
      releaseHarness = () => resolve({ ok: true as const, value: page(records) })
    }))
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
    bridge.dataSavingMode = 'go'
    const pending = bridge.call({ endpoint: 'session/page', payload: { args: {} } })
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalled())
    bridge.dataSavingMode = 'pro'
    releaseHarness()
    const result = await pending as { ok: boolean; value: { records: Array<{ event: { data: { message?: { content: Array<{ type: string }> } } } }>; hasMore: boolean } }
    expect(result.ok).toBe(true)
    expect(result.value.hasMore).toBe(true)
    expect(result.value.records.length).toBeLessThanOrEqual(30)
    expect(result.value.records.at(-1)!.event.data.message!.content.map(block => block.type)).toEqual(['reasoning', 'text'])

    let releaseCodex!: () => void
    const codexRecords = [
      record(1, 'assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: 'codex-mid' }, { type: 'text', text: 'ok' }] } }),
    ]
    const domain = {
      call: vi.fn(() => new Promise(resolve => {
        releaseCodex = () => resolve({ header: { id: 'codex:t' }, cursor: 1, nextTurn: 2, records: codexRecords, hasMore: false })
      })),
    }
    const peer = new CodexPeerBridge(domain as never, { connectionId: 'c' } as never, vi.fn(async () => undefined), undefined, { mode: 'pro' })
    const codexPending = peer.call({ method: 'dsh/sessionHistory', params: { threadId: 't' } })
    await vi.waitFor(() => expect(domain.call).toHaveBeenCalled())
    peer.dataSavingMode = 'go'
    releaseCodex()
    const codexResult = await codexPending as { records: Array<{ event: { data: { message?: { content: Array<{ type: string }> } } } }> }
    expect(codexResult.records[0]!.event.data.message!.content.map(block => block.type)).toEqual(['text'])
  })

  it('M9: filters dangerous keys from tool events and nested outbound objects', () => {
    const poisoned = JSON.parse('{"__proto__":{"polluted":true},"prototype":"bad","constructor":"bad","nested":{"__proto__":{"deep":true},"value":"ok"}}') as Record<string, unknown>
    const entry = record(1, 'tool/result', {
      callId: 'p1',
      toolName: 'Read',
      turn: 1,
      step: 1,
      extra: poisoned,
      message: {
        source: { callId: 'p1' },
        content: [{
          type: 'tool-result',
          toolCallId: 'p1',
          content: [{ type: 'text', text: 'o'.repeat(2_000) }],
          nested: JSON.parse('{"__proto__":{"x":1},"prototype":1,"constructor":1,"safe":"yes"}'),
        }],
      },
    })
    const result = applyDataSavingHistory(page([entry]), 'go', { initial: false }) as {
      records: Array<{ event: { data: { extra: Record<string, unknown>; message: { content: Array<{ nested: Record<string, unknown> }> } } } }>
    }
    const data = result.records[0]!.event.data
    const extra = data.extra
    expect(Object.hasOwn(extra, '__proto__')).toBe(false)
    expect(Object.hasOwn(extra, 'prototype')).toBe(false)
    expect(Object.hasOwn(extra, 'constructor')).toBe(false)
    const nested = extra.nested as Record<string, unknown>
    expect(Object.getPrototypeOf(nested)).toBe(Object.prototype)
    expect(Object.hasOwn(nested, '__proto__')).toBe(false)
    expect(nested.value).toBe('ok')
    const blockNested = data.message.content[0]!.nested
    expect(Object.hasOwn(blockNested, '__proto__')).toBe(false)
    expect(Object.hasOwn(blockNested, 'prototype')).toBe(false)
    expect(Object.hasOwn(blockNested, 'constructor')).toBe(false)
    expect(blockNested.safe).toBe('yes')
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined()
    const text = JSON.stringify(result)
    expect(text).not.toContain('__proto__')
    expect(text).not.toContain('"prototype"')
    expect(text).not.toContain('"constructor"')
  })

  it('logs never include reasoning text, prompts, private paths, or tool output', async () => {
    const thinking = 'SECRET_THINKING_TOKEN_987'
    const prompt = 'SECRET_PROMPT_TOKEN_654'
    const privatePath = 'C:\\private\\customer\\secret-notes.txt'
    const calls: unknown[] = []
    const logger = {
      debug: (...args: unknown[]) => { calls.push(['debug', ...args]) },
      info: (...args: unknown[]) => { calls.push(['info', ...args]) },
      warn: (...args: unknown[]) => { calls.push(['warn', ...args]) },
      error: (...args: unknown[]) => { calls.push(['error', ...args]) },
    }
    const secretPage = page([
      record(1, 'user/message', { content: [{ type: 'text', text: prompt }, { type: 'file', attachment: { path: privatePath } }] }),
      record(2, 'assistant/message', {
        turn: 1,
        step: 1,
        message: { source: { kind: 'model' }, content: [{ type: 'reasoning', text: thinking }, { type: 'text', text: 'answer' }] },
        stream: [{ type: 'reasoning-chunks', texts: [thinking] }],
      }),
      record(3, 'tool/result', {
        callId: 'c1',
        toolName: 'Read',
        message: { source: { callId: 'c1' }, content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: output }] }] },
      }),
    ])
    const dispatch = vi.fn(async () => ({ ok: true as const, value: secretPage }))
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined), logger as never)
    for (const mode of ['go', 'pro'] as const) {
      bridge.dataSavingMode = mode
      const result = await bridge.call({ endpoint: 'session/page', payload: { args: {} } })
      expect(result.ok).toBe(true)
    }
    const logText = JSON.stringify(calls)
    expect(logText).not.toContain('SECRET_')
    expect(logText).not.toContain(thinking)
    expect(logText).not.toContain(prompt)
    expect(logText).not.toContain(privatePath)
    expect(logText).not.toContain('sensitive tool output')
  })
})
