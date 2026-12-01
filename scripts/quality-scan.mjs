#!/usr/bin/env node
/**
 * 音质对比扫描：本地曲库 vs 当前 cookie 能拿到的最高音质（最新 v1 接口）
 *
 * - 只读本地音乐文件夹（默认 G:\.0116Ayaka\World\Music\01_我喜欢的音乐）
 * - 用 SVIP cookie + v1 level=jymaster + 移动端参数请求
 * - 对拿到的官方 flac 发 Range 请求读文件头，解析真实采样率/位深
 * - 输出 CSV + 控制台汇总，不下载音频、不改任何文件
 *
 * 用法：
 *   node scripts/quality-scan.mjs \
 *     --cookie "G:\.0116Ayaka\World\Tools\Cookies\WangYiYunMusic.txt" \
 *     --library "G:\.0116Ayaka\World\Music\01_我喜欢的音乐" \
 *     --playlist 2879400278 \
 *     --out "01_projects\网易云音质检测\output\音质对比.csv"
 */
import { createRequire } from 'node:module'
import { promises as fs } from 'node:fs'
import { basename, extname, join } from 'node:path'

const require = createRequire(import.meta.url)
const Api = require('NeteaseCloudMusicApi')
const { cookieToJson } = require('NeteaseCloudMusicApi/util')

// ---------- 参数 ----------
const argv = process.argv.slice(2)
const get = (name) => {
  const i = argv.indexOf(`--${name}`)
  return i !== -1 ? argv[i + 1] : undefined
}
const cookieFile = get('cookie')
const libraryDir = get('library')
const playlist = get('playlist')
const outFile = get('out') || 'quality-scan.csv'
const limit = Number(get('limit') || 0)
const concurrency = Number(get('concurrency') || 3)

if (!cookieFile || !libraryDir || !playlist) {
  console.error('用法: node scripts/quality-scan.mjs --cookie <cookie文件> --library <音乐文件夹> --playlist <歌单ID> [--out csv] [--limit N]')
  process.exit(1)
}

// ---------- cookie ----------
function parseNetscapeCookie(text) {
  if (!text.includes('\t')) return text.trim()
  const pairs = []
  for (let line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const httpOnly = line.startsWith('#HttpOnly_')
    if (line.startsWith('#') && !httpOnly) continue
    if (httpOnly) line = line.slice('#HttpOnly_'.length)
    const parts = line.split('\t')
    if (parts.length < 7) continue
    if (!parts[0].includes('163.com')) continue
    pairs.push(`${parts[5]}=${parts[6]}`)
  }
  return pairs.join('; ')
}

const cookieStr = parseNetscapeCookie(await fs.readFile(cookieFile, 'utf8'))
const cookieBase = cookieToJson(cookieStr)
const mobileCookie = { ...cookieBase, os: 'android', appver: '8.10.05' }

// ---------- 请求（406 / -460 / 5xx / 断连 退避） ----------
async function requestLimit(fn, label, maxTry = 8) {
  let wait = 2
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (e) {
      const status = e?.status ?? e?.response?.status
      const code = e?.body?.code
      const msg = String(e?.body?.message || e?.body?.msg || e?.message || '')
      const transient =
        status === 406 ||
        code === 406 ||
        /操作频繁/.test(msg) ||
        code === -460 ||
        /网络环境存在风险/.test(msg) ||
        status >= 500 ||
        /ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|fetch failed|network/i.test(msg)
      if (transient && attempt < maxTry) {
        console.warn(`  ! ${label} ${status || code || '网络错误'}，等 ${wait}s 重试 (${attempt}/${maxTry})`)
        await new Promise((r) => setTimeout(r, 1000 * wait))
        wait = Math.min(wait * 2, 30)
        continue
      }
      throw e
    }
  }
}

// ---------- FLAC / MP3 头解析 ----------
function parseFlacInfo(data) {
  if (data.length < 42 || data.toString('latin1', 0, 4) !== 'fLaC') return null
  let pos = 4
  while (pos + 4 <= data.length) {
    const header = data[pos]
    const type = header & 0x7f
    const len = data.readUIntBE(pos + 1, 3)
    pos += 4
    if (pos + len > data.length) return null
    if (type === 0 && len >= 18) {
      const b = data.subarray(pos, pos + len)
      const packed = b.readBigUInt64BE(10)
      const sr = Number((packed >> 44n) & 0xfffffn)
      const ch = Number((packed >> 41n) & 0x7n) + 1
      const bits = Number((packed >> 36n) & 0x1fn) + 1
      return { sampleRate: sr, bits, channels: ch }
    }
    pos += len
  }
  return null
}

const MP3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
const MP3_RATES = [44100, 48000, 32000]

function parseMp3Info(data) {
  // 跳过 ID3v2
  let pos = 0
  if (data.toString('latin1', 0, 3) === 'ID3' && data.length > 10) {
    const size = ((data[6] & 0x7f) << 21) | ((data[7] & 0x7f) << 14) | ((data[8] & 0x7f) << 7) | (data[9] & 0x7f)
    pos = 10 + size
  }
  for (let i = pos; i + 4 < data.length; i++) {
    if (data[i] === 0xff && (data[i + 1] & 0xe0) === 0xe0) {
      const verBits = (data[i + 1] >> 3) & 0x3
      const layerBits = (data[i + 1] >> 1) & 0x3
      const brIdx = (data[i + 2] >> 4) & 0xf
      const srIdx = (data[i + 2] >> 2) & 0x3
      if (verBits === 3 && layerBits === 1 && brIdx > 0 && brIdx < 15 && srIdx < 3) {
        return { bitrate: MP3_BITRATES[brIdx] * 1000, sampleRate: MP3_RATES[srIdx], bits: 0 }
      }
    }
  }
  return null
}

async function readLocalSpec(path) {
  const ext = extname(path).toLowerCase()
  let fh
  try {
    fh = await fs.open(path, 'r')
    const buf = Buffer.alloc(65536)
    const { bytesRead } = await fh.read(buf, 0, 65536, 0)
    const data = buf.subarray(0, bytesRead)
    if (ext === '.flac') return { format: 'flac', ...(parseFlacInfo(data) ?? {}) }
    if (ext === '.mp3') return { format: 'mp3', ...(parseMp3Info(data) ?? {}) }
    return { format: ext.replace('.', '') || 'unknown' }
  } catch {
    return { format: ext.replace('.', '') || 'unknown' }
  } finally {
    await fh?.close()
  }
}

// ---------- 官方信息 ----------
async function fetchFlacStreaminfo(url) {
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': 'NeteaseMusic/9.1.65.240927161425(9001065)', range: 'bytes=0-65535' },
    })
    if (!res.ok || !res.body) return null
    // 只取前 64KB（有的 CDN 忽略 Range 会返回整文件，必须主动截断）
    const reader = res.body.getReader()
    const chunks = []
    let received = 0
    while (received < 65536) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(Buffer.from(value))
      received += value.length
    }
    reader.cancel().catch(() => {})
    return parseFlacInfo(Buffer.concat(chunks))
  } catch {
    return null
  }
}

function normKey(text) {
  return String(text)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_\-.,()（）\[\]【】·、,，。！!？?]+/g, '')
}

function baseNameOf(song) {
  const artists = (song.ar || []).map((a) => a.name).filter(Boolean)
  return `${song.name}_${artists[0] || ''}`
}

// ---------- 主流程 ----------
const playlistId = String(playlist).match(/\d+/)?.[0] ?? String(playlist)

// 本地文件
const entries = await fs.readdir(libraryDir, { withFileTypes: true })
const audioFiles = entries
  .filter((e) => e.isFile() && ['.flac', '.mp3', '.m4a', '.ogg', '.wav', '.ape'].includes(extname(e.name).toLowerCase()))
  .map((e) => join(libraryDir, e.name))
const localIndex = new Map()
for (const f of audioFiles) localIndex.set(normKey(basename(f, extname(f))), f)
console.log(`本地音频文件：${audioFiles.length} 个`)

// 歌单
const plRes = await requestLimit(() => Api.playlist_detail({ cookie: cookieStr, id: playlistId }), `playlist(${playlistId})`)
const trackIds = (plRes.body?.playlist?.trackIds ?? []).map((t) => Number(typeof t === 'object' ? t.id : t))
console.log(`歌单曲目：${trackIds.length} 首`)

// 歌曲信息（分片）
const details = new Map()
for (let i = 0; i < trackIds.length; i += 200) {
  const chunk = trackIds.slice(i, i + 200)
  const res = await requestLimit(() => Api.song_detail({ cookie: cookieStr, ids: chunk.join(',') }), `song_detail(${i})`)
  for (const s of res.body?.songs ?? []) details.set(s.id, s)
  console.log(`  歌曲信息 ${Math.min(i + 200, trackIds.length)}/${trackIds.length}`)
}

// 匹配本地文件
const tasks = []
const matched = new Set()
for (const id of trackIds) {
  const song = details.get(id)
  if (!song) continue
  const path = localIndex.get(normKey(baseNameOf(song)))
  if (!path || matched.has(path)) continue
  matched.add(path)
  tasks.push({ id, name: song.name, artist: (song.ar || []).map((a) => a.name).join(' & '), path })
}
const unmatched = audioFiles.filter((f) => !matched.has(f))
console.log(`匹配到歌单：${tasks.length} 首；本地未匹配：${unmatched.length} 个`)
if (limit > 0) tasks.length = Math.min(tasks.length, limit)

// 批量查官方最高档
const bestMap = new Map()
for (let i = 0; i < tasks.length; i += 50) {
  const chunk = tasks.slice(i, i + 50)
  const ids = chunk.map((t) => t.id).join(',')
  const res = await requestLimit(
    () => Api.song_url_v1({ cookie: mobileCookie, id: ids, level: 'jymaster' }),
    `v1(${i})`,
  )
  for (const d of res.body?.data ?? []) bestMap.set(d.id, d)
  // 被降档的逐首重试 + 下载接口兜底
  for (const t of chunk) {
    const cur = bestMap.get(t.id)
    if (cur?.url && cur.level === 'jymaster') continue
    let got = null
    try {
      const single = await requestLimit(
        () => Api.song_url_v1({ cookie: mobileCookie, id: String(t.id), level: 'jymaster' }),
        `v1single(${t.id})`,
      )
      got = single.body?.data?.[0]
    } catch {}
    if (!got?.url || got.level !== 'jymaster') {
      try {
        const dl = await requestLimit(
          () => Api.song_download_url_v1({ cookie: mobileCookie, id: String(t.id), level: 'jymaster' }),
          `dl(${t.id})`,
        )
        const d = Array.isArray(dl.body?.data) ? dl.body.data[0] : dl.body?.data
        if (d?.url) got = d
      } catch {}
    }
    if (got?.url) bestMap.set(t.id, got)
    await new Promise((r) => setTimeout(r, 200))
  }
  console.log(`  官方最高档 ${Math.min(i + 50, tasks.length)}/${tasks.length}`)
}

// 逐首取本地规格 + 官方 flac 规格
const mapLimit = async (items, worker, n) => {
  const results = Array.from({ length: items.length })
  let next = 0
  const runners = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await worker(items[i], i)
    }
  })
  await Promise.all(runners)
  return results
}

let done = 0
const rows = await mapLimit(
  tasks,
  async (task) => {
    const local = await readLocalSpec(task.path)
    const best = bestMap.get(task.id) || null
    let officialSpec = null
    if (best?.url && (best.type === 'flac' || best.encodeType === 'flac')) {
      officialSpec = await fetchFlacStreaminfo(best.url)
    }
    done++
    if (done % 25 === 0) console.log(`  对比进度 ${done}/${tasks.length}`)
    return { task, local, best, officialSpec }
  },
  Math.min(concurrency, 4),
)

// 判定
function judge(row) {
  const { local, best, officialSpec } = row
  if (!best || !best.url) return '官方拿不到'
  if (best.freeTrialInfo) return '官方仅试听'
  const bestIsFlac = (best.type || '').toLowerCase() === 'flac' || best.encodeType === 'flac'
  const localIsFlac = local.format === 'flac'
  if (!bestIsFlac) {
    if (localIsFlac) return '本地更好'
    return (best.br || 0) / (local.bitrate || 1) >= 1.15 ? '可升级' : '已是最佳'
  }
  if (!localIsFlac) return '可升级'
  const ob = officialSpec?.bits || 0
  const os = officialSpec?.sampleRate || 0
  const lb = local.bits || 0
  const ls = local.sampleRate || 0
  if (ob && lb) {
    if (ob > lb) return '可升级'
    if (ob < lb) return '本地更好'
    if (os && ls) {
      if (os > ls) return '可升级'
      if (os < ls) return '本地更好'
    }
    return '已是最佳'
  }
  const ratio = local.bytes && best.size ? best.size / local.bytes : 0
  return ratio >= 1.25 ? '可升级' : '已是最佳'
}

// 本地大小
for (const row of rows) {
  try {
    row.local.bytes = (await fs.stat(row.task.path)).size
  } catch {
    row.local.bytes = 0
  }
}

for (const row of rows) row.verdict = judge(row)

// CSV
const esc = (v) => {
  const s = String(v ?? '')
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
}
const header = [
  '结论', '文件名', '歌曲', '歌手',
  '本地格式', '本地采样率Hz', '本地位深', '本地码率kbps', '本地大小MB',
  '官方档位', '官方格式', '官方采样率Hz', '官方位深', '官方码率kbps', '官方大小MB', 'song_id',
]
const lines = [header.join(',')]
for (const r of rows) {
  const l = r.local
  const b = r.best || {}
  const s = r.officialSpec || {}
  lines.push([
    r.verdict,
    esc(basename(r.task.path)),
    esc(r.task.name),
    esc(r.task.artist),
    l.format || '',
    l.sampleRate || '',
    l.bits || '',
    l.bitrate ? Math.round(l.bitrate / 1000) : '',
    l.bytes ? (l.bytes / 1048576).toFixed(1) : '',
    b.level || '',
    (b.type || ''),
    s.sampleRate || '',
    s.bits || '',
    b.br ? Math.round(b.br / 1000) : '',
    b.size ? (b.size / 1048576).toFixed(1) : '',
    r.task.id || '',
  ].join(','))
}
await fs.writeFile(outFile, '\uFEFF' + lines.join('\n') + '\n', 'utf8')
console.log(`\nCSV 已写入：${outFile}`)

// ---------- 汇总 ----------
const countBy = (arr, fn) => arr.reduce((m, x) => ((m[fn(x)] = (m[fn(x)] || 0) + 1), m), {})
const verdicts = countBy(rows, (r) => r.verdict)
const specKey = (r) => {
  const s = r.officialSpec
  const b = r.best || {}
  if (!b.url) return '无地址'
  if (!s) return (b.type || '?') + (b.level ? `(${b.level})` : '')
  return `${s.sampleRate / 1000}kHz/${s.bits}bit`
}
const specs = countBy(rows.filter((r) => r.best?.url), specKey)

console.log(`\n===== 汇总 =====`)
console.log(`本地文件 ${audioFiles.length} 个，匹配歌单 ${rows.length} 首，未匹配 ${unmatched.length} 个`)
console.log(`\n结论分布：`)
for (const [k, v] of Object.entries(verdicts).sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${v}`)
console.log(`\n官方「最高可用音质」规格分布（匹配到的歌）：`)
for (const [k, v] of Object.entries(specs).sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${v}`)
const flacRows = rows.filter((r) => r.best?.url && (r.best.type === 'flac' || r.best.encodeType === 'flac'))
const masterRows = flacRows.filter((r) => r.best.level === 'jymaster')
console.log(`\nflac 可下：${flacRows.length} 首，其中 level=jymaster：${masterRows.length} 首`)
const byLevel = countBy(rows.filter((r) => r.best?.url), (r) => r.best.level || '?')
console.log(`官方返回档位分布：`, Object.entries(byLevel).map(([k, v]) => `${k}:${v}`).join('  '))
