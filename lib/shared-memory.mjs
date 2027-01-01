/**
 * 小镇 ↔ 共用记忆（读摘要 + 日记/电话回写）
 *
 * 背景：dsh-arc-town 的鱼回合由本插件自己拼 prompt、直接调模型，不经过
 * dsh-arc-bridge 的工具。这里直接读写本机的共用记忆库（shared.sqlite），
 * 让鱼在小镇里也能记得可互通的记忆，并把她在小镇写的日记、和主人通的电话写回去。
 *
 * 只依赖 node 内置模块；宿主 Node 22.5+ 自带 node:sqlite。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * 默认不内置任何本机路径；可用环境变量 ARC_TOWN_SHARED_MEMORY_DB 指定，
 * 否则自动尝试从伪人/刷抖音插件的 runtime-location.json 或 XINHU Hub 的
 * bridge-config.json 探测 memoryDbPath。找不到就不启用（读写都安全返回空）。
 */
export const DEFAULT_SHARED_MEMORY_DB = ''

const DIGEST_TTL_MS = 30 * 1000
const MAX_ENTRIES = 18
const MAX_ENTRY_CHARS = 130
const MAX_TOTAL_CHARS = 1800

let cache = { at: 0, text: '' }
let configuredFishIds = []
let configuredFishNames = []

function listOf(value) {
  const arr = Array.isArray(value) ? value : String(value || '').split(',')
  return arr.map((s) => String(s || '').trim()).filter(Boolean)
}

/** settings.json 里可配置 sharedMemoryFishIds / sharedMemoryFishNames；不配就是所有鱼共享。 */
export function configureSharedMemory({ fishIds = '', fishNames = '' } = {}) {
  configuredFishIds = listOf(fishIds)
  configuredFishNames = listOf(fishNames)
}

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function detectSharedMemoryDb() {
  const files = [
    path.join(dshHome(), 'douyin-browser', 'runtime-location.json'),
    path.join(dshHome(), 'xinhu-hub', 'data', 'bridge-config.json'),
  ]
  for (const file of files) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
      const candidate = j && (j.memoryDbPath || (j.memoryDir ? path.join(String(j.memoryDir), 'shared.sqlite') : ''))
      if (candidate && fs.existsSync(String(candidate))) return String(candidate)
    } catch { /* 没登记/坏文件就试下一个 */ }
  }
  return ''
}

/** 记忆库路径：环境变量 > 自动探测；没有就是空字符串（关闭）。 */
export function sharedMemoryPath() {
  const explicit = String(process.env.ARC_TOWN_SHARED_MEMORY_DB || '').trim()
  return explicit || detectSharedMemoryDb()
}

/** 需要注入给鱼的记忆类型（排除纯视频观察/小镇自身回灌/QQ 原话，太吵且会污染归属） */
const SKIP_KINDS = new Set(['video', 'town-diary', 'town-note', 'town-call', 'qq-chat'])
const TOWN_SOURCES = new Set(['arc-town', 'dsh-arc-town'])

/** 是否给这条鱼注入/回写共用记忆：默认所有鱼共享；可用环境变量或 settings.json 限定。 */
export function shouldShareDouyinMemory(fish) {
  if (!fish) return false
  const envIds = listOf(process.env.ARC_TOWN_SHARED_MEMORY_FISH_IDS)
  const ids = envIds.length ? envIds : configuredFishIds
  if (ids.length) return ids.includes(String(fish.id || ''))
  const envNames = listOf(process.env.ARC_TOWN_SHARED_MEMORY_FISH_NAMES)
  const names = envNames.length ? envNames : configuredFishNames
  if (names.length) return names.includes(String(fish.name || ''))
  return true
}

function openReadonly() {
  const file = sharedMemoryPath()
  if (!fs.existsSync(file)) return null
  const db = new DatabaseSync(file, { readOnly: true })
  db.exec('PRAGMA busy_timeout=2000')
  return db
}

/**
 * 生成一段紧凑的「共用记忆摘要」，给鱼的回合提示词用。
 * 读不到/没记忆时返回空字符串，不影响小镇正常跑。
 */
export function readMemoryDigest({ force = false, maxEntries = MAX_ENTRIES, maxChars = MAX_TOTAL_CHARS } = {}) {
  const now = Date.now()
  if (!force && cache.text && now - cache.at < DIGEST_TTL_MS) return cache.text
  let text = ''
  let db = null
  try {
    db = openReadonly()
    if (!db) {
      cache = { at: now, text: '' }
      return ''
    }
    // 与互通桥同一份库：抖音观察（video）太吵、小镇自身（town-*）不回灌、QQ 原话不注入；
    // 其余来源（persona-note / 桥的 note / QQ 摘要 qq-note 等）都是一条鱼的记忆，正常给。
    const rows = db.prepare(
      "SELECT kind, title, content, source, updated_at FROM memory_entries WHERE COALESCE(kind,'') NOT IN ('video','town-diary','town-note','town-call','qq-chat') ORDER BY updated_at DESC, id DESC LIMIT 100"
    ).all()
    const lines = []
    const seen = new Set()
    for (const row of rows) {
      const kind = String(row.kind || '').trim()
      if (SKIP_KINDS.has(kind)) continue
      // 小镇扮演记忆不是本窗经历，绝不注入主窗人格
      if (TOWN_SOURCES.has(String(row.source || '').trim())) continue
      const title = String(row.title || '')
      if (/^小镇日记|小镇记忆|弧梦小镇/.test(title)) continue
      const content = String(row.content || '').replace(/\s+/g, ' ').trim()
      if (!content) continue
      // 旧数据没有 source 时，用小镇日记的首段标题和场景词兜底识别
      if (/^【(上午|下午|晚上|总结)】/.test(content) && /小镇|牌桌|码头/.test(content)) continue
      const key = content.slice(0, 60)
      if (seen.has(key)) continue
      seen.add(key)
      lines.push(`- [${kind || '记忆'}] ${content.slice(0, MAX_ENTRY_CHARS)}`)
      if (lines.length >= maxEntries) break
    }
    if (lines.length) {
      text = [
        '【你和抖音那边共用的记忆（真实记忆库，不是小镇传闻）】',
        '以下是你本人在抖音那边记得的事；聊天或写日记时可以自然用上，别人问起就说记得，但不要编记忆里没有的细节。',
        ...lines,
      ].join('\n').slice(0, maxChars)
    }
  } catch {
    text = ''
  } finally {
    try { db && db.close() } catch { /* ignore */ }
  }
  cache = { at: now, text }
  return text
}

/**
 * 小镇日记写回共用记忆库：抖音侧 douyin_recall / 中枢 / 互通桥 / 弧梦鱼人插件都能看到。
 * 只写非视频 kind（town-diary），不碰视频观察；external_key 去重，同一天同一段不会重复写。
 */
export function rememberTownDiary({ fishName = '鱼', text = '', date = '' } = {}) {
  const content = String(text || '').replace(/\s+/g, ' ').trim()
  if (!content) return { ok: false, error: '日记内容为空' }
  const file = sharedMemoryPath()
  if (!file) return { ok: false, error: '未配置共用记忆库（可用 ARC_TOWN_SHARED_MEMORY_DB 指定）' }
  if (!fs.existsSync(file)) return { ok: false, error: '共用记忆库不存在：' + file }
  const day = String(date || '').trim() || new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  const name = String(fishName || '鱼').trim().slice(0, 40) || '鱼'
  const externalKey = 'arc-town:diary:' + day + ':' + name + ':' + content.slice(0, 24)
  const now = Date.now()
  let db = null
  try {
    db = new DatabaseSync(file)
    db.exec('PRAGMA busy_timeout=3000')
    const existing = db.prepare('SELECT id FROM memory_entries WHERE external_key = ?').get(externalKey)
    if (existing) return { ok: true, id: Number(existing.id), duplicate: true, isolated: false }
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = db.prepare(
        'INSERT INTO memory_entries(kind,content,source,sources_json,title,metadata_json,created_at,updated_at,origin,status,external_key) ' +
        'VALUES (?,?,?,?,?,?,?,?,?,?,?)'
      ).run('town-diary', content, 'arc-town', '["arc-town"]', '小镇日记 ' + day + ' · ' + name, JSON.stringify({ scene: 'town', fish: name, date: day }), now, now, 'video', 'recorded-note', externalKey)
      db.exec('COMMIT')
      return { ok: true, id: Number(result.lastInsertRowid), duplicate: false, isolated: false, key: externalKey }
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) }
  } finally {
    try { db && db.close() } catch { /* ignore */ }
  }
}

function two(n) {
  return String(n).padStart(2, '0')
}

/** 通话时间 → 上海时间的 MM-DD 与 HH:MM */
function callTimeParts(at) {
  const t = typeof at === 'number' ? at : Date.parse(String(at || ''))
  const d = new Date((Number.isFinite(t) ? t : Date.now()) + 8 * 3600_000)
  return {
    day: `${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`,
    time: `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`,
  }
}

/** 把一通电话压成一条紧凑的共用记忆正文（≤400 字）：摘要 + 动作 + 每人最近 6 句对话 */
function townCallContent(call) {
  const sec = Math.max(0, Math.round(Number(call && call.sec) || 0))
  const summary = String((call && call.summary) || '').replace(/\s+/g, ' ').trim().replace(/[。．.!！;；,，]+$/, '') || '通了个电话'
  const actions = (Array.isArray(call && call.actions) ? call.actions : [])
    .map((item) => String((item && typeof item === 'object' ? item.note || item.text || '' : item) || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
  const transcript = Array.isArray(call && call.transcript)
    ? call.transcript.filter((item) => item && String(item.text || '').trim())
    : []
  // 主人和鱼各取最近 6 句，再按原来的先后顺序拼回对话摘要
  const perSpeaker = new Map()
  const picked = []
  for (let i = transcript.length - 1; i >= 0; i -= 1) {
    const item = transcript[i]
    const who = item.who === 'owner' ? 'owner' : 'fish'
    const count = perSpeaker.get(who) || 0
    if (count >= 6) continue
    perSpeaker.set(who, count + 1)
    picked.push(item)
  }
  picked.reverse()
  const dialogue = picked
    .map((item) => {
      const who = item.who === 'owner' ? '主人' : '鱼'
      const text = String(item.text || '').replace(/\s+/g, ' ').trim().slice(0, 60)
      return `${who}：${text}`
    })
    .join(' / ')
  const parts = [`和主人通电话（${sec}秒）：${summary}`]
  if (actions.length) parts.push(`动作：${actions.join('、')}`)
  if (dialogue) parts.push(`对话摘要：${dialogue}`)
  return parts.join('；').slice(0, 400)
}

/**
 * 主人和小鱼的通话写回共用记忆库：抖音侧 douyin_recall / 中枢 / 互通桥都能搜到。
 * kind=town-call（不灌进抖音摘要，但 bridge_recall 仍能搜到）；external_key 按 callId 去重。
 * 通话记录属于小镇电话的角色扮演，回传 DSH 供参考。
 */
export function rememberTownCall({ fishName = '鱼', call = null } = {}) {
  if (!call || typeof call !== 'object') return { ok: false, error: '通话记录为空' }
  const callId = String(call.id || '').trim().slice(0, 80)
  if (!callId) return { ok: false, error: '通话记录缺少 id' }
  const file = sharedMemoryPath()
  if (!file) return { ok: false, error: '未配置共用记忆库（可用 ARC_TOWN_SHARED_MEMORY_DB 指定）' }
  if (!fs.existsSync(file)) return { ok: false, error: '共用记忆库不存在：' + file }
  const name = String(fishName || call.fishName || '鱼').trim().slice(0, 40) || '鱼'
  const { day, time } = callTimeParts(call.at)
  const sec = Math.max(0, Math.round(Number(call.sec) || 0))
  const title = `和主人的电话 · ${day} ${time}`
  const content = townCallContent(call)
  const externalKey = 'arc-town:call:' + callId
  const metadata = { scene: 'call', fish: name, callId, sec }
  const now = Date.now()
  let db = null
  try {
    db = new DatabaseSync(file)
    db.exec('PRAGMA busy_timeout=3000')
    const existing = db.prepare('SELECT id FROM memory_entries WHERE external_key = ?').get(externalKey)
    if (existing) return { ok: true, id: Number(existing.id), duplicate: true, isolated: false }
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = db.prepare(
        'INSERT INTO memory_entries(kind,content,source,sources_json,title,metadata_json,created_at,updated_at,origin,status,external_key) ' +
        'VALUES (?,?,?,?,?,?,?,?,?,?,?)'
      ).run('town-call', content, 'arc-town', '["arc-town"]', title, JSON.stringify(metadata), now, now, 'video', 'recorded-note', externalKey)
      db.exec('COMMIT')
      return { ok: true, id: Number(result.lastInsertRowid), duplicate: false, isolated: false, key: externalKey }
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) }
  } finally {
    try { db && db.close() } catch { /* ignore */ }
  }
}
