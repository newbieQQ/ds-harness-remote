/**
 * Host-side, read-only data-saving projection for Remote outbound payloads.
 *
 * The projection never mutates the upstream history or stored Session data.
 * `off` keeps the existing behaviour (including the per-connection
 * `remote.history.configure` projection). `go` trims the initial history
 * screen, compresses large tool payloads with explicit preservation rules,
 * and bounds plugin projections. `pro` inherits `go` and additionally removes
 * historical reasoning while leaving live streams and active stream baselines
 * untouched.
 */

export type DataSavingMode = 'off' | 'go' | 'pro'

export interface DataSavingPolicy {
  mode: DataSavingMode
}

export const DATA_SAVING_MODES = ['off', 'go', 'pro'] as const
export const DATA_SAVING_DEFAULT_MODE: DataSavingMode = 'go'

export function isDataSavingMode(value: unknown): value is DataSavingMode {
  return value === 'off' || value === 'go' || value === 'pro'
}

export function createDataSavingPolicy(mode: DataSavingMode = DATA_SAVING_DEFAULT_MODE): DataSavingPolicy {
  return { mode }
}

const FIRST_SCREEN_RECORDS = 30
const FIRST_SCREEN_HARD_LIMIT = 60
const PROJECTION_MAX_BYTES = 16 * 1024
const PROJECTION_FRAME_BUDGET_BYTES = 256 * 1024
const PROJECTION_EXEMPT_MAX_BYTES = 512 * 1024
const PROJECTION_FRAME_SAFETY_BYTES = 1024 * 1024
const MAX_TRAVERSAL_DEPTH = 32
const TOOL_SUMMARY_LIMIT = 512
const TOOL_OUTPUT_MARKER = '\n[Compact history: output omitted]'
const NESTED_CONTENT_MARKER = '[Data saving: nested content omitted]'
const NESTED_PAYLOAD_MARKER = '[Data saving: nested payload omitted]'

const UI_RENDER_TOOLS = new Set([
  'ui_render',
  'ui_patch',
  'ui_compose',
  'ui_render_widget',
])

const ATTACHMENT_BLOCK_TYPES = new Set([
  'image',
  'file',
  'audio',
  'video',
  'document',
  'attachment',
])

const TOOL_SUMMARY_FIELDS = new Set([
  'arguments',
  'input',
  'rawInput',
  'output',
  'result',
  'rawOutput',
  'argumentsDelta',
  'code',
])

const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

const PRESERVED_PROJECTION_KEYS = new Set([
  'permissions',
  'remoteStatusKnown',
  'codexStatus',
  'inbox',
  'agentTeam',
  'turnOutline',
  'imageLimits',
  'turn',
  'turnState',
  'model',
  'status',
  'activeTurnId',
  'modelSelection',
  'userQuestions',
  'agentPreset',
  'sessionListMetadata',
  'title',
  'sessionTitle',
  'conversationTitle',
  'label',
  'name',
  'summary',
  'metadata',
  'session',
  'data',
  'view',
  'sessionStats',
  'tokenUsage',
  'contextPressure',
  'todos',
  'contextUsage',
  'subagentCatalog',
  'subagentTiming',
  'subagent',
])

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isEventLike(value: unknown): value is JsonRecord {
  return isRecord(value) && typeof value.type === 'string'
    && (typeof value.seq === 'number' || Object.hasOwn(value, 'data'))
}

/**
 * Recursively normalize outbound objects: drop dangerous own keys, replace
 * polluted prototypes, cut circular/deeply nested containers fail-safe, and
 * return the input unchanged when nothing needs rewriting.
 */
function sanitizeOutbound(value: unknown, depth = 0, seen?: WeakSet<object>): unknown {
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_TRAVERSAL_DEPTH) return Array.isArray(value) ? [] : { truncated: true }
  const tracked = seen ?? new WeakSet<object>()
  if (tracked.has(value)) return { truncated: true }
  tracked.add(value)
  try {
    if (Array.isArray(value)) {
      let changed = false
      const next: unknown[] = []
      for (const item of value) {
        const clean = sanitizeOutbound(item, depth + 1, tracked)
        if (clean !== item) changed = true
        next.push(clean)
      }
      return changed ? next : value
    }
    const prototype = Object.getPrototypeOf(value)
    let changed = prototype !== Object.prototype && prototype !== null
    const keys = Object.keys(value)
    const out: JsonRecord = {}
    for (const key of keys) {
      if (DANGEROUS_KEYS.has(key)) {
        changed = true
        continue
      }
      const raw = (value as JsonRecord)[key]
      const clean = sanitizeOutbound(raw, depth + 1, tracked)
      if (clean !== raw) changed = true
      out[key] = clean
    }
    return changed ? out : value
  } finally {
    tracked.delete(value)
  }
}

function jsonBytes(value: unknown): number | undefined {
  try {
    const serialized = JSON.stringify(value)
    return serialized === undefined ? undefined : Buffer.byteLength(serialized, 'utf8')
  } catch {
    return undefined
  }
}

function summarizeText(text: string): string {
  return text.length > TOOL_SUMMARY_LIMIT ? text.slice(0, TOOL_SUMMARY_LIMIT) + TOOL_OUTPUT_MARKER : text
}

function summarizeField(value: unknown): unknown {
  if (typeof value === 'string') return summarizeText(value)
  if (value === null || typeof value !== 'object') return value
  const clean = sanitizeOutbound(value)
  try {
    const serialized = JSON.stringify(clean)
    if (serialized === undefined) return clean
    if (serialized.length <= TOOL_SUMMARY_LIMIT) return clean
    return { summary: summarizeText(serialized) }
  } catch {
    return { summary: NESTED_PAYLOAD_MARKER }
  }
}

function isUiToolName(value: unknown): value is string {
  return typeof value === 'string' && UI_RENDER_TOOLS.has(value)
}

function toolNamesIn(value: unknown, depth = 0, names: string[] = []): string[] {
  if (depth > 6 || names.length > 16) return names
  if (Array.isArray(value)) {
    for (const item of value) toolNamesIn(item, depth + 1, names)
    return names
  }
  if (!isRecord(value)) return names
  for (const key of ['name', 'toolName', 'tool', 'title']) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.length > 0 && candidate.length <= 128) names.push(candidate)
  }
  for (const key of ['message', 'content', 'source', 'data', 'view', 'call']) {
    const child = value[key]
    if (Array.isArray(child) || isRecord(child)) toolNamesIn(child, depth + 1, names)
  }
  return names
}

function mentionsUiTool(data: unknown, record?: unknown, event?: unknown): boolean {
  return toolNamesIn(data).some(isUiToolName)
    || toolNamesIn(record).some(isUiToolName)
    || toolNamesIn(event).some(isUiToolName)
}

type UiToolMap = ReadonlyMap<string, string>

function collectUiTools(records: unknown[]): UiToolMap {
  const map = new Map<string, string>()
  const learn = (ids: readonly unknown[], name: unknown): void => {
    if (!isUiToolName(name)) return
    for (const id of ids) {
      if (typeof id === 'string' && id.length > 0) map.set(id, name)
    }
  }
  const blockIds = (block: JsonRecord): unknown[] => {
    if (block.type === 'tool-call') return [block.id, block.callId, block.toolCallId]
    if (block.type === 'tool-result') return [block.toolCallId, block.callId, block.id]
    return []
  }
  for (const entry of records) {
    const event = eventOfEntry(entry)
    if (event === undefined) continue
    const data = isRecord(event.data) ? event.data : undefined
    if (data === undefined) continue
    const dataIds: unknown[] = [data.callId, data.toolCallId]
    const dataNames: unknown[] = [data.name, data.toolName, data.tool]
    if (isRecord(data.message)) {
      if (isRecord(data.message.source)) dataIds.push(data.message.source.callId)
      dataNames.push(data.message.name, data.message.toolName)
      if (Array.isArray(data.message.content)) {
        for (const block of data.message.content) {
          if (!isRecord(block)) continue
          learn(blockIds(block), block.name ?? block.toolName)
        }
      }
    }
    if (Array.isArray(data.content)) {
      for (const block of data.content) {
        if (!isRecord(block)) continue
        learn(blockIds(block), block.name ?? block.toolName)
      }
    }
    for (const name of dataNames) learn(dataIds, name)
  }
  return map
}

function isUiCallId(uiTools: UiToolMap, ids: readonly unknown[]): boolean {
  return ids.some(id => typeof id === 'string' && isUiToolName(uiTools.get(id)))
}

function isReasoningChunkType(type: unknown): boolean {
  return type === 'reasoning-delta' || type === 'reasoning'
    || type === 'thinking-delta' || type === 'thinking'
}

function isReasoningStreamRow(row: unknown): boolean {
  if (!isRecord(row)) return false
  if (row.type === 'reasoning-chunks' || row.type === 'chunkrow/reasoning-chunks') return true
  if (isReasoningChunkType(row.type)) return true
  if (row.type === 'chunk' && isRecord(row.chunk) && isReasoningChunkType(row.chunk.type)) return true
  return false
}

function filterReasoningRows(stream: unknown[]): { value: unknown[]; changed: boolean } {
  const filtered = stream.filter(row => !isReasoningStreamRow(row))
  return filtered.length === stream.length
    ? { value: stream, changed: false }
    : { value: filtered, changed: true }
}

function trimProjectionValues(values: JsonRecord): JsonRecord {
  const keys = Object.keys(values)
  if (keys.length === 0) return values
  interface Entry {
    key: string
    value: unknown
    bytes: number
    intelligent: boolean
    protectedKey: boolean
  }
  let changed = false
  let normalBudget = 0
  const entries: Entry[] = []
  for (const key of keys) {
    if (DANGEROUS_KEYS.has(key)) {
      changed = true
      continue
    }
    const raw = values[key]
    const value = sanitizeOutbound(raw)
    if (value !== raw) changed = true
    const bytes = jsonBytes(value)
    if (bytes === undefined) {
      changed = true
      continue
    }
    const intelligent = key.startsWith('intelligent-ui.')
    const protectedKey = intelligent || PRESERVED_PROJECTION_KEYS.has(key)
    if (protectedKey) {
      if (bytes > PROJECTION_EXEMPT_MAX_BYTES) {
        changed = true
        continue
      }
      entries.push({ key, value, bytes, intelligent, protectedKey })
      continue
    }
    if (bytes > PROJECTION_MAX_BYTES || normalBudget + bytes > PROJECTION_FRAME_BUDGET_BYTES) {
      changed = true
      continue
    }
    normalBudget += bytes
    entries.push({ key, value, bytes, intelligent, protectedKey })
  }
  let total = entries.reduce((sum, entry) => sum + entry.bytes, 0)
  if (total > PROJECTION_FRAME_SAFETY_BYTES) {
    const dropToFit = (predicate: (entry: Entry) => boolean): void => {
      for (let index = entries.length - 1; index >= 0 && total > PROJECTION_FRAME_SAFETY_BYTES; index -= 1) {
        const entry = entries[index]!
        if (!predicate(entry)) continue
        total -= entry.bytes
        entries.splice(index, 1)
        changed = true
      }
    }
    // Prefer preserving whitelisted UI/realtime keys and intelligent-ui keys
    // over ordinary plugin state, but enforce the frame safety ceiling on all.
    dropToFit(entry => !entry.protectedKey)
    dropToFit(entry => entry.intelligent)
    dropToFit(entry => entry.protectedKey)
  }
  if (!changed) return values
  const kept: JsonRecord = {}
  for (const entry of entries) kept[entry.key] = entry.value
  return kept
}

function trimProjectionObject(projection: JsonRecord): JsonRecord {
  if (!isRecord(projection.values)) return projection
  const nextValues = trimProjectionValues(projection.values)
  return nextValues === projection.values ? projection : { ...projection, values: nextValues }
}

/**
 * Bound plugin projections on outbound snapshot/projection payloads. Whitelisted
 * UI/realtime keys and `intelligent-ui.*` projections do not consume the normal
 * 16 KiB / 256 KiB plugin-state budget, but both obey the per-entry 512 KiB and
 * per-frame 1 MiB safety ceilings so an abnormally large exempt value cannot
 * break the secure frame limit.
 */
export function applyDataSavingProjections<T>(value: T, mode: DataSavingMode, options: { direct?: boolean } = {}): T {
  if (mode === 'off') return value
  if (options.direct === true && isRecord(value) && isRecord(value.values)) {
    return trimProjectionObject(value) as T
  }
  const project = (input: unknown, depth: number): unknown => {
    if (depth >= MAX_TRAVERSAL_DEPTH) {
      if (Array.isArray(input)) return []
      if (isRecord(input)) return { truncated: true }
      return input
    }
    if (Array.isArray(input)) {
      let changed = false
      const rows = input.map(item => {
        const next = project(item, depth + 1)
        if (next !== item) changed = true
        return next
      })
      return changed ? rows : input
    }
    if (!isRecord(input)) return input
    let changed = false
    let out: JsonRecord = input
    if (isRecord(input.projections) && isRecord(input.projections.values)) {
      const projections = trimProjectionObject(input.projections)
      if (projections !== input.projections) {
        out = { ...out, projections }
        changed = true
      }
    }
    for (const key of ['items', 'sessions', 'value'] as const) {
      const child = out[key]
      if (!Array.isArray(child) && !isRecord(child)) continue
      const next = project(child, depth + 1)
      if (next !== child) {
        out = { ...out, [key]: next }
        changed = true
      }
    }
    return changed ? out : input
  }
  return project(value, 0) as T
}

function nestedContentMarker(): Record<string, unknown> {
  return { type: 'text', text: NESTED_CONTENT_MARKER }
}

function summarizeToolResultBlocks(
  blocks: unknown[],
  uiTools: UiToolMap,
  depth = 0,
  fallbackCallId?: unknown,
): unknown[] {
  if (depth >= MAX_TRAVERSAL_DEPTH) return [nestedContentMarker()]
  let changed = false
  let textPreviews = 0
  const out: unknown[] = []
  for (const block of blocks) {
    if (typeof block === 'string') {
      if (textPreviews >= 2) {
        changed = true
        continue
      }
      textPreviews += 1
      const next = summarizeText(block)
      if (next !== block) changed = true
      out.push(next)
      continue
    }
    if (!isRecord(block)) {
      out.push(block)
      continue
    }
    if (ATTACHMENT_BLOCK_TYPES.has(String(block.type)) || isRecord(block.attachment)) {
      out.push(block)
      continue
    }
    if (block.type === 'tool-result') {
      const ids = [block.toolCallId, block.callId, block.id, fallbackCallId]
      if (isUiCallId(uiTools, ids) || isUiToolName(block.toolName) || isUiToolName(block.name)) {
        out.push(block)
        continue
      }
      let nextBlock: JsonRecord = block
      let blockChanged = false
      if (Array.isArray(block.content)) {
        const nextContent = summarizeToolResultBlocks(
          block.content,
          uiTools,
          depth + 1,
          block.toolCallId ?? block.callId ?? block.id ?? fallbackCallId,
        )
        if (nextContent !== block.content) {
          nextBlock = { ...nextBlock, content: nextContent }
          blockChanged = true
        }
      }
      if (block.isError !== true && Array.isArray(nextBlock.content)) {
        const errorBlock = nextBlock.content.some(item => isRecord(item) && item.isError === true)
        if (errorBlock) {
          nextBlock = { ...nextBlock, isError: true }
          blockChanged = true
        }
      }
      if (blockChanged) changed = true
      out.push(nextBlock)
      continue
    }
    if (block.type === 'tool-call') {
      const ids = [block.id, block.callId, block.toolCallId]
      if (isUiToolName(block.name) || isUiCallId(uiTools, ids)) {
        out.push(block)
        continue
      }
      let nextBlock = block
      let blockChanged = false
      for (const key of ['arguments', 'input', 'argumentsDelta'] as const) {
        if (!Object.hasOwn(block, key)) continue
        const nextValue = summarizeField(block[key])
        if (nextValue !== block[key]) {
          nextBlock = { ...nextBlock, [key]: nextValue }
          blockChanged = true
        }
      }
      if (blockChanged) changed = true
      out.push(nextBlock)
      continue
    }
    if (block.type === 'text' || (block.type === undefined && typeof block.text === 'string')) {
      if (block.isError === true) {
        textPreviews += 1
        const nextBlock = typeof block.text === 'string' && block.text.length > TOOL_SUMMARY_LIMIT
          ? { ...block, text: summarizeText(block.text) }
          : block
        if (nextBlock !== block) changed = true
        out.push(nextBlock)
        continue
      }
      if (textPreviews >= 2) {
        changed = true
        continue
      }
      textPreviews += 1
      const nextBlock = typeof block.text === 'string' && block.text.length > TOOL_SUMMARY_LIMIT
        ? { ...block, text: summarizeText(block.text) }
        : block
      if (nextBlock !== block) changed = true
      out.push(nextBlock)
      continue
    }
    out.push(block)
  }
  if (!changed && out.length === blocks.length) {
    const errorPresent = out.some(block => isRecord(block) && block.isError === true)
    const first = out[0]
    if (errorPresent && isRecord(first) && first.isError !== true) {
      out[0] = { ...first, isError: true }
      return out
    }
    return blocks
  }
  const errorPresent = out.some(block => isRecord(block) && block.isError === true)
  if (errorPresent && isRecord(out[0]) && out[0].isError !== true) {
    out[0] = { ...out[0], isError: true }
  }
  return out
}

function transformToolMessage(message: JsonRecord, uiTools: UiToolMap, depth: number): JsonRecord {
  if (!Array.isArray(message.content)) return message
  const fallback = isRecord(message.source) ? message.source.callId : undefined
  const content = summarizeToolResultBlocks(message.content, uiTools, depth, fallback)
  return content === message.content ? message : { ...message, content }
}

function transformToolEventData(
  data: JsonRecord,
  mode: DataSavingMode,
  uiTools: UiToolMap,
  depth: number,
): JsonRecord {
  if (depth >= MAX_TRAVERSAL_DEPTH) return { content: [nestedContentMarker()] }
  let out = data
  let changed = false
  const fallbackCallId = data.callId ?? data.toolCallId
  for (const key of Object.keys(data)) {
    if (DANGEROUS_KEYS.has(key)) {
      changed = true
      continue
    }
    if (key === 'meta' || key === 'uiResultMeta') continue
    const value = data[key]
    let next: unknown = value
    if (TOOL_SUMMARY_FIELDS.has(key)) {
      next = summarizeField(value)
    } else if (key === 'content' && Array.isArray(value)) {
      next = summarizeToolResultBlocks(value, uiTools, depth + 1, fallbackCallId)
    } else if (key === 'message' && isRecord(value)) {
      next = transformToolMessage(value, uiTools, depth + 1)
    } else if (key === 'stream' && mode === 'pro' && Array.isArray(value)) {
      next = filterReasoningRows(value).value
    }
    if (next !== value) {
      if (!changed) out = { ...data }
      out[key] = next
      changed = true
    }
  }
  return changed ? out : data
}

function transformMessageContent(
  content: unknown[],
  mode: DataSavingMode,
  uiTools: UiToolMap,
  depth: number,
): unknown[] {
  let changed = false
  const out: unknown[] = []
  for (const block of content) {
    if (!isRecord(block)) {
      out.push(block)
      continue
    }
    if (mode === 'pro' && block.type === 'reasoning') {
      changed = true
      continue
    }
    if (block.type === 'tool-call') {
      if (isUiToolName(block.name) || isUiCallId(uiTools, [block.id, block.callId])) {
        out.push(block)
        continue
      }
      let nextBlock = block
      let blockChanged = false
      for (const key of ['arguments', 'input', 'argumentsDelta'] as const) {
        if (!Object.hasOwn(block, key)) continue
        const nextValue = summarizeField(block[key])
        if (nextValue !== block[key]) {
          nextBlock = { ...nextBlock, [key]: nextValue }
          blockChanged = true
        }
      }
      if (blockChanged) changed = true
      out.push(nextBlock)
      continue
    }
    if (block.type === 'tool-result') {
      const ids = [block.toolCallId, block.callId, block.id]
      if (isUiCallId(uiTools, ids) || isUiToolName(block.toolName) || isUiToolName(block.name)) {
        out.push(block)
        continue
      }
      let nextBlock = block
      let blockChanged = false
      if (Array.isArray(block.content)) {
        const nextContent = summarizeToolResultBlocks(
          block.content,
          uiTools,
          depth + 1,
          block.toolCallId ?? block.callId ?? block.id,
        )
        if (nextContent !== block.content) {
          nextBlock = { ...nextBlock, content: nextContent }
          blockChanged = true
        }
      }
      if (block.isError !== true && Array.isArray(nextBlock.content)) {
        const errorBlock = nextBlock.content.some(item => isRecord(item) && item.isError === true)
        if (errorBlock) {
          nextBlock = { ...nextBlock, isError: true }
          blockChanged = true
        }
      }
      if (blockChanged) changed = true
      out.push(nextBlock)
      continue
    }
    out.push(block)
  }
  return changed ? out : content
}

function transformAssistantMessageData(data: JsonRecord, mode: DataSavingMode, uiTools: UiToolMap): JsonRecord {
  let out = data
  let changed = false
  const message = isRecord(data.message) ? data.message : undefined
  if (message !== undefined) {
    let nextMessage = message
    let messageChanged = false
    if (Array.isArray(message.content)) {
      const nextContent = transformMessageContent(message.content, mode, uiTools, 1)
      if (nextContent !== message.content) {
        nextMessage = { ...nextMessage, content: nextContent }
        messageChanged = true
      }
    }
    if (messageChanged) {
      out = { ...out, message: nextMessage }
      changed = true
    }
  }
  if (mode === 'pro' && Array.isArray(data.stream)) {
    const filtered = filterReasoningRows(data.stream)
    if (filtered.changed) {
      out = { ...out, stream: filtered.value }
      changed = true
    }
  }
  return changed ? out : data
}

function transformEvent(event: JsonRecord, mode: DataSavingMode, record: unknown, uiTools: UiToolMap): JsonRecord {
  const type = typeof event.type === 'string' ? event.type : ''
  if (type === 'assistant/message') {
    if (!isRecord(event.data)) return event
    const nextData = transformAssistantMessageData(event.data, mode, uiTools)
    return nextData === event.data ? event : { ...event, data: nextData }
  }
  if (type === 'chunkrow/reasoning-chunks' && mode === 'pro') {
    if (!isRecord(event.data) || !Array.isArray(event.data.texts) || event.data.texts.length === 0) return event
    return { ...event, data: { ...event.data, texts: [] } }
  }
  if (type.startsWith('tool/')) {
    if (!isRecord(event.data)) return event
    const callIds = toolCallIdsOfEvent(event)
    if (mentionsUiTool(event.data, record, event)
      || isUiCallId(uiTools, callIds)
      || (type === 'tool/result' && record !== undefined && mentionUiFromView(record))) {
      return event
    }
    const nextData = transformToolEventData(event.data, mode, uiTools, 1)
    return nextData === event.data ? event : { ...event, data: nextData }
  }
  return event
}

function mentionUiFromView(record: unknown): boolean {
  if (!isRecord(record) || !isRecord(record.view)) return false
  const view = isRecord(record.view.view) ? record.view.view : record.view
  for (const key of ['title', 'toolName', 'name']) {
    if (isUiToolName(view[key])) return true
  }
  return false
}

function transformEntry(entry: unknown, mode: DataSavingMode, uiTools: UiToolMap): unknown {
  if (isRecord(entry) && isRecord(entry.event)) {
    const event = entry.event
    if (!isRecord(event)) return entry
    const nextEvent = transformEvent(event, mode, entry, uiTools)
    return nextEvent === event ? entry : { ...entry, event: nextEvent }
  }
  if (isEventLike(entry)) return transformEvent(entry, mode, undefined, uiTools)
  return entry
}

function eventOfEntry(entry: unknown): JsonRecord | undefined {
  if (isRecord(entry) && isRecord(entry.event) && isEventLike(entry.event)) return entry.event
  if (isEventLike(entry)) return entry
  return undefined
}

function seqOfEntry(entry: unknown): number | undefined {
  const event = eventOfEntry(entry)
  return event !== undefined && typeof event.seq === 'number' ? event.seq : undefined
}

function sameId(left: unknown, right: unknown): boolean {
  return left !== undefined && right !== undefined && String(left) === String(right)
}

function toolCallIdsOfEvent(event: JsonRecord): string[] {
  const ids = new Set<string>()
  const data = isRecord(event.data) ? event.data : undefined
  if (data !== undefined) {
    for (const key of ['callId', 'toolCallId'] as const) {
      if (typeof data[key] === 'string' && data[key] !== '') ids.add(data[key] as string)
    }
    if (isRecord(data.message)) {
      if (isRecord(data.message.source) && typeof data.message.source.callId === 'string') ids.add(data.message.source.callId)
      if (Array.isArray(data.message.content)) {
        for (const block of data.message.content) {
          if (!isRecord(block)) continue
          for (const key of ['toolCallId', 'callId', 'id'] as const) {
            if ((block.type === 'tool-result' || block.type === 'tool-call') && typeof block[key] === 'string' && block[key] !== '') {
              ids.add(block[key] as string)
            }
          }
        }
      }
    }
  }
  return [...ids]
}

function assistantContainsCallId(event: JsonRecord, callId: string): boolean {
  const data = isRecord(event.data) ? event.data : undefined
  if (data === undefined || !isRecord(data.message) || !Array.isArray(data.message.content)) return false
  return data.message.content.some(block => isRecord(block) && block.type === 'tool-call' && sameId(block.id ?? block.callId, callId))
}

function trimFirstScreen(records: unknown[]): { records: unknown[]; trimmed: boolean; firstSeq?: number } {
  if (records.length <= FIRST_SCREEN_RECORDS) {
    const first = seqOfEntry(records[0])
    return { records, trimmed: false, ...(first === undefined ? {} : { firstSeq: first }) }
  }
  const kept = new Set<number>()
  for (let index = records.length - 1; index >= records.length - FIRST_SCREEN_RECORDS; index -= 1) kept.add(index)

  const events = records.map(eventOfEntry)
  const seqToIndex = new Map<number, number>()
  for (let index = 0; index < events.length; index += 1) {
    const seq = seqOfEntry(records[index])
    if (seq !== undefined) seqToIndex.set(seq, index)
  }

  const nearestBefore = (from: number, predicate: (event: JsonRecord) => boolean): number | undefined => {
    for (let index = from - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event !== undefined && predicate(event)) return index
    }
    return undefined
  }

  const findDependencies = (index: number): Array<{ index: number; priority: number }> => {
    const event = events[index]
    if (event === undefined) return []
    const dependencies: Array<{ index: number; priority: number }> = []
    const add = (candidate: number | undefined, priority: number): void => {
      if (candidate !== undefined && candidate < index) dependencies.push({ index: candidate, priority })
    }
    const data = isRecord(event.data) ? event.data : undefined
    const turn = data?.turn
    const step = data?.step
    const type = typeof event.type === 'string' ? event.type : ''

    if (type !== 'turn/start') {
      let turnStart: number | undefined
      if (turn !== undefined) {
        turnStart = nearestBefore(index, candidate => candidate.type === 'turn/start' && sameId(isRecord(candidate.data) ? candidate.data.turn : undefined, turn))
      }
      if (turnStart === undefined && ['assistant/message', 'tool/result', 'tool/call', 'turn/end'].includes(type)) {
        turnStart = nearestBefore(index, candidate => candidate.type === 'turn/start')
      }
      if (turnStart !== undefined) add(turnStart, 0)
    }
    if (type !== 'step/start') {
      let stepStart: number | undefined
      if (turn !== undefined || step !== undefined) {
        stepStart = nearestBefore(index, candidate => {
          if (candidate.type !== 'step/start') return false
          const candidateData = isRecord(candidate.data) ? candidate.data : undefined
          return (turn === undefined || sameId(candidateData?.turn, turn))
            && (step === undefined || sameId(candidateData?.step, step))
        })
      }
      if (stepStart === undefined && ['assistant/message', 'tool/result', 'tool/call', 'tool/ptc-dispatch', 'tool/code-dispatch'].includes(type)) {
        stepStart = nearestBefore(index, candidate => candidate.type === 'step/start')
      }
      if (stepStart !== undefined) add(stepStart, 0)
    }

    if (event.surfaceOp !== undefined) {
      const op = event.surfaceOp
      if (isRecord(op)) {
        for (const key of ['startSeq', 'endSeq', 'start', 'end'] as const) {
          if (typeof op[key] === 'number') add(seqToIndex.get(op[key] as number), 0)
        }
      }
    }
    if (Array.isArray(event.sourceEventSeqs)) {
      for (const seq of event.sourceEventSeqs) {
        if (typeof seq === 'number') add(seqToIndex.get(seq), 2)
      }
    }

    const callIds = toolCallIdsOfEvent(event)
    if (callIds.length > 0 && type !== 'tool/call') {
      for (const callId of callIds) {
        const callIndex = nearestBefore(index, candidate =>
          typeof candidate.type === 'string' && candidate.type.startsWith('tool/')
          && toolCallIdsOfEvent(candidate).includes(callId)
          && (candidate.type === 'tool/call' || candidate.type.startsWith('tool/ptc-') || candidate.type.startsWith('tool/code-')))
        add(callIndex, 1)
        if (type !== 'assistant/message') {
          const assistantIndex = nearestBefore(index, candidate => candidate.type === 'assistant/message' && assistantContainsCallId(candidate, callId))
          add(assistantIndex, 1)
        }
      }
    }
    return dependencies
  }

  let added = true
  while (added && kept.size < FIRST_SCREEN_HARD_LIMIT) {
    added = false
    const candidates = new Map<number, number>()
    for (const index of [...kept]) {
      for (const dependency of findDependencies(index)) {
        if (kept.has(dependency.index)) continue
        const previous = candidates.get(dependency.index)
        if (previous === undefined || dependency.priority < previous) candidates.set(dependency.index, dependency.priority)
      }
    }
    const ordered = [...candidates.entries()]
      .sort((left, right) => left[1] - right[1] || right[0] - left[0])
    for (const [candidate] of ordered) {
      if (kept.size >= FIRST_SCREEN_HARD_LIMIT) break
      kept.add(candidate)
      added = true
    }
  }

  // A hard cap can omit a required older dependency. Drop the dependent record
  // instead of emitting a dangling tool/pair reference, repeating until every
  // kept record's dependencies are present (or the dependent itself is gone).
  let removed = true
  while (removed) {
    removed = false
    const stable = [...kept].sort((left, right) => left - right)
    for (const index of stable) {
      if (!kept.has(index)) continue
      const dependencies = findDependencies(index)
      if (dependencies.some(dependency => !kept.has(dependency.index))) {
        kept.delete(index)
        removed = true
      }
    }
  }

  const keptIndices = [...kept].sort((left, right) => left - right)
  if (keptIndices.length === records.length) {
    const first = seqOfEntry(records[0])
    return { records, trimmed: false, ...(first === undefined ? {} : { firstSeq: first }) }
  }
  const trimmedRecords = keptIndices.map(index => records[index] as unknown)
  // The pagination boundary must be the start of the contiguous retained tail,
  // never an older backfilled dependency separated from it by dropped records.
  let tailStart = keptIndices.at(-1)
  if (tailStart !== undefined) {
    let cursor = tailStart
    for (let index = keptIndices.length - 2; index >= 0; index -= 1) {
      const candidate = keptIndices[index]!
      if (candidate === cursor - 1) cursor = candidate
      else break
    }
    tailStart = cursor
  }
  let boundarySeq: number | undefined
  if (tailStart !== undefined) {
    for (let index = tailStart; index < records.length && boundarySeq === undefined; index += 1) {
      if (kept.has(index)) {
        const seq = seqOfEntry(records[index])
        if (seq !== undefined) boundarySeq = seq
      }
    }
  }
  return {
    records: trimmedRecords,
    trimmed: true,
    ...(boundarySeq === undefined ? {} : { firstSeq: boundarySeq }),
  }
}

function transformRecordArray(records: unknown[], mode: DataSavingMode, initial: boolean): {
  records: unknown[]
  changed: boolean
  trimmed: boolean
  firstSeq?: number
} {
  const uiTools = collectUiTools(records)
  let changed = false
  const projected = records.map(entry => {
    const transformed = transformEntry(entry, mode, uiTools)
    const next = sanitizeOutbound(transformed)
    if (next !== entry) changed = true
    return next
  })
  if (!initial || projected.length <= FIRST_SCREEN_RECORDS) {
    const first = seqOfEntry(records[0])
    return {
      records: changed ? projected : records,
      changed,
      trimmed: false,
      ...(first === undefined ? {} : { firstSeq: first }),
    }
  }
  const trimmed = trimFirstScreen(projected)
  return {
    records: trimmed.trimmed || changed ? trimmed.records : records,
    changed: changed || trimmed.trimmed,
    trimmed: trimmed.trimmed,
    ...(trimmed.firstSeq === undefined ? {} : { firstSeq: trimmed.firstSeq }),
  }
}

function applyHistoryPayload(value: unknown, mode: DataSavingMode, initial: boolean, snapshot: boolean): unknown {
  if (Array.isArray(value)) {
    const result = transformRecordArray(value, mode, initial)
    const clean = sanitizeOutbound(result.records)
    return clean === result.records ? result.records : clean
  }
  if (!isRecord(value)) return value
  if (value.ok === true && Object.hasOwn(value, 'value')) {
    const inner = applyHistoryPayload(value.value, mode, initial, snapshot)
    return inner === value.value ? value : { ...value, value: inner }
  }
  let out = value
  let changed = false
  let trimmedAny = false
  let firstSeq: number | undefined

  for (const key of ['records', 'events'] as const) {
    const list = value[key]
    if (!Array.isArray(list)) continue
    const result = transformRecordArray(list, mode, initial)
    if (result.records !== list) {
      out = { ...out, [key]: result.records }
      changed = true
    }
    if (result.trimmed) {
      trimmedAny = true
      if (result.firstSeq !== undefined) firstSeq = result.firstSeq
    }
  }
  if (snapshot && isRecord(out.assistantStream)) {
    const assistantStream = sanitizeOutbound(out.assistantStream)
    if (assistantStream !== out.assistantStream) {
      out = { ...out, assistantStream }
      changed = true
    }
  }
  if (isRecord(out.projections)) {
    const projections = trimProjectionObject(out.projections)
    if (projections !== out.projections) {
      out = { ...out, projections }
      changed = true
    }
  }
  if (trimmedAny) {
    if (out.hasMore !== true) {
      out = { ...out, hasMore: true }
      changed = true
    }
    if (firstSeq !== undefined) {
      out = { ...out, oldestSeq: firstSeq }
      changed = true
    }
  }
  const clean = sanitizeOutbound(out)
  if (clean !== out) {
    out = clean as JsonRecord
    changed = true
  }
  return changed ? out : value
}

export interface DataSavingHistoryOptions {
  initial?: boolean
  snapshot?: boolean
}

/**
 * Apply Go/Pro outbound deductions to a history page or follow snapshot. Only
 * history and initial snapshots pass through this function; live events and
 * active assistant-stream baselines are never filtered here.
 */
export function applyDataSavingHistory<T>(value: T, mode: DataSavingMode, options: DataSavingHistoryOptions = {}): T {
  if (mode === 'off') return value
  const initial = options.initial !== false
  const snapshot = options.snapshot === true || (isRecord(value) && value.type === 'snapshot')
  return applyHistoryPayload(value, mode, initial, snapshot) as T
}

function stripReasoningBlocks(
  blocks: unknown[],
  depth: number,
  seen: WeakSet<object>,
): unknown[] {
  if (depth >= MAX_TRAVERSAL_DEPTH) return [nestedContentMarker()]
  let changed = false
  const out: unknown[] = []
  for (const block of blocks) {
    if (isRecord(block) && block.type === 'reasoning') {
      changed = true
      continue
    }
    const next = stripReasoningDeep(block, depth + 1, seen)
    if (next !== block) changed = true
    out.push(next)
  }
  return changed ? out : blocks
}

function stripReasoningStream(
  rows: unknown[],
  depth: number,
  seen: WeakSet<object>,
): unknown[] {
  if (depth >= MAX_TRAVERSAL_DEPTH) return []
  let changed = false
  const out: unknown[] = []
  for (const row of rows) {
    if (isReasoningStreamRow(row)) {
      changed = true
      continue
    }
    const next = stripReasoningDeep(row, depth + 1, seen)
    if (next !== row) changed = true
    out.push(next)
  }
  return changed ? out : rows
}

function stripReasoningDeep(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_TRAVERSAL_DEPTH) return Array.isArray(value) ? [] : { truncated: true }
  if (seen.has(value)) return { truncated: true }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      let changed = false
      const out: unknown[] = []
      for (const item of value) {
        const next = stripReasoningDeep(item, depth + 1, seen)
        if (next !== item) changed = true
        out.push(next)
      }
      return changed ? out : value
    }
    let out: JsonRecord = {}
    let changed = false
    const source = value as JsonRecord
    for (const key of Object.keys(source)) {
      if (DANGEROUS_KEYS.has(key)) {
        changed = true
        continue
      }
      const child = source[key]
      let next: unknown = child
      if (key === 'assistantStream') {
        // The active assistant-stream baseline is live continuation state and
        // must keep its activeAttempt/nextIndex alignment; only sanitize
        // dangerous keys and pathological depth.
        next = sanitizeOutbound(child)
      } else if (key === 'content' && Array.isArray(child)) {
        next = stripReasoningBlocks(child, depth + 1, seen)
      } else if (key === 'stream' && Array.isArray(child)) {
        next = stripReasoningStream(child, depth + 1, seen)
      } else if (key === 'texts' && source.type === 'chunkrow/reasoning-chunks' && Array.isArray(child)) {
        if (child.length > 0) {
          next = []
          changed = true
        }
      } else {
        next = stripReasoningDeep(child, depth + 1, seen)
      }
      if (next !== child) changed = true
      out[key] = next
    }
    return changed ? out : value
  } finally {
    seen.delete(value)
  }
}

/**
 * Remove dangerous keys (and fail-safe truncate pathological depth) without
 * changing the payload shape of an outbound record.
 */
export function applyDataSavingOutbound<T>(value: T): T {
  return sanitizeOutbound(value) as T
}

/**
 * Pro-only reasoning filter for single-record on-demand views such as CodeX
 * `dsh/historyDetail`. It leaves the complete tool payload intact (Go detail
 * semantics) and removes only reasoning blocks/chunks from historical data.
 */
export function applyDataSavingReasoning<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  const stripped = stripReasoningDeep(value, 0, new WeakSet<object>())
  const clean = sanitizeOutbound(stripped)
  return clean as T
}

function hasHistoryCursor(value: unknown): boolean {
  return isRecord(value) && (typeof value.beforeSeq === 'number' || typeof value.throughSeq === 'number')
}

export function dataSavingRequestIsInitial(input: unknown): boolean {
  if (!isRecord(input)) return true
  if (typeof input.method === 'string' && isRecord(input.params)) return !hasHistoryCursor(input.params)
  const args = isRecord(input.args) ? input.args : input
  if (isRecord(args.request)) return !hasHistoryCursor(args.request)
  if (isRecord(args._request)) return !hasHistoryCursor(args._request)
  return !hasHistoryCursor(args)
}

export interface DataSavingFrameResult {
  value: unknown
  drop: boolean
}

/**
 * Apply Host data-saving to a session/follow frame. Snapshots are projected;
 * oversized unprotected projection frames are dropped. Live events and
 * assistant-stream frames are returned completely unchanged.
 */
export function applyDataSavingFollowFrame(value: unknown, mode: DataSavingMode): DataSavingFrameResult {
  if (mode === 'off' || !isRecord(value)) return { value, drop: false }
  if (value.type === 'projection' && typeof value.key === 'string') {
    const key = value.key
    if (DANGEROUS_KEYS.has(key)) return { value: undefined, drop: true }
    const raw = value.value
    const sanitized = sanitizeOutbound(raw)
    const bytes = jsonBytes(sanitized)
    if (bytes === undefined) return { value: undefined, drop: true }
    const protectedKey = key.startsWith('intelligent-ui.') || PRESERVED_PROJECTION_KEYS.has(key)
    const maxBytes = protectedKey ? PROJECTION_EXEMPT_MAX_BYTES : PROJECTION_MAX_BYTES
    if (bytes > maxBytes) return { value: undefined, drop: true }
    return sanitized === raw ? { value, drop: false } : { value: { ...value, value: sanitized }, drop: false }
  }
  if (value.type === 'snapshot') {
    let next = applyDataSavingHistory(value, mode, { initial: true, snapshot: true })
    next = applyDataSavingProjections(next, mode)
    return { value: next, drop: false }
  }
  if (value.type === 'baseline' && isRecord(value.value)) {
    const nextValue = applyDataSavingProjections(value.value, mode)
    return nextValue === value.value ? { value, drop: false } : { value: { ...value, value: nextValue }, drop: false }
  }
  return { value, drop: false }
}
