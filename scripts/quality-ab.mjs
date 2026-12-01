#!/usr/bin/env node
/**
 * 音质 A/B 验证脚本
 *
 * 用同一个 SVIP cookie，对同一批歌分别打四种请求，看「超清母带」到底卡在哪一层：
 *   a) 老接口  Api.song_url            br=999000（下载器旧逻辑）
 *   b) v1      Api.song_url_v1          level=jymaster（默认 cookie）
 *   c) v1+端   Api.song_url_v1          level=jymaster，cookie 带 os=android/appver
 *   d) 下载口  Api.song_download_url_v1 level=jymaster（App 下载按钮走的接口）
 *
 * 用法（在仓库根目录）：
 *   node scripts/quality-ab.mjs --cookie yun.cookie.txt --playlist 歌单ID [--limit 15]
 *   node scripts/quality-ab.mjs --cookie yun.cookie.txt --ids songs.txt
 *
 * 只打印接口返回的 level/码率/大小，不下载文件。
 */
import { promises as fs } from 'node:fs'
import Api from 'NeteaseCloudMusicApi'

const METHODS = ['a 老接口br', 'b v1默认', 'c v1+android', 'd 下载接口']

function parseArgs() {
  const args = process.argv.slice(2)
  const get = (name) => {
    const i = args.indexOf(`--${name}`)
    return i !== -1 ? args[i + 1] : undefined
  }
  return {
    cookieFile: get('cookie'),
    playlist: get('playlist'),
    idsFile: get('ids'),
    limit: Number(get('limit') || 15),
    concurrency: Number(get('concurrency') || 3),
  }
}

async function readCookie(file) {
  const raw = await fs.readFile(file, 'utf8')
  return raw.trim().replaceAll('\r', '')
}

async function withLimit(fn, label) {
  let wait = 1
  for (;;) {
    try {
      return await fn()
    } catch (e) {
      const status = e?.status ?? e?.response?.status
      const msg = String(e?.body?.message || e?.message || '')
      if (status === 406 || /操作频繁/.test(msg)) {
        console.log(`  ! ${label} 406 限流，等 ${wait}s 重试`)
        await new Promise((r) => setTimeout(r, 1000 * wait++))
        continue
      }
      throw e
    }
  }
}

const mobileCookie = (cookie) => {
  const obj = {}
  for (const pair of cookie.split(';')) {
    const i = pair.indexOf('=')
    if (i > 0) obj[pair.slice(0, i).trim()] = pair.slice(i + 1).trim()
  }
  obj.os = 'android'
  obj.appver = '8.10.05'
  return obj
}

async function getSongNames(cookie, ids) {
  const nameMap = new Map()
  const chunks = []
  for (let i = 0; i < ids.length; i += 200) chunks.push(ids.slice(i, i + 200))
  for (const c of chunks) {
    const res = await withLimit(
      () => Api.song_detail({ cookie, ids: c.join(',') }),
      `song_detail`,
    )
    for (const s of res.body?.songs ?? []) nameMap.set(String(s.id), `${s.ar?.[0]?.name ?? ''} - ${s.name}`)
  }
  return nameMap
}

async function getSongIds({ cookie, playlist, idsFile }) {
  if (idsFile) {
    const text = await fs.readFile(idsFile, 'utf8')
    return text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  }
  if (!playlist) throw new Error('需要 --playlist 或 --ids')
  const res = await withLimit(
    () => Api.playlist_detail({ cookie, id: playlist, s: 0, limit: 1000, offset: 0 }),
    `playlist_detail(${playlist})`,
  )
  return (res.body?.playlist?.tracksIds ?? []).map(String)
}

/** 返回 { level, br, size } 的精简信息 */
async function probe(cookie, id) {
  const mobile = mobileCookie(cookie)
  const out = {}

  // a) 老接口 br=999000
  try {
    const res = await withLimit(
      () => Api.song_url({ cookie, id, br: 999000 }),
      `a(${id})`,
    )
    const d = (res.body?.data ?? [])[0]
    out.a = d ? `${d.level}/${Math.round(d.br / 1000)}kbps/${Math.round(d.size / 1048576)}MB` : '无数据'
  } catch (e) {
    out.a = `ERR ${String(e?.message || e).slice(0, 40)}`
  }

  // b) v1 默认 cookie
  try {
    const res = await withLimit(
      () => Api.song_url_v1({ cookie, id, level: 'jymaster' }),
      `b(${id})`,
    )
    const d = (res.body?.data ?? [])[0]
    out.b = d ? `${d.level}/${Math.round(d.br / 1000)}kbps/${Math.round(d.size / 1048576)}MB` : '无数据'
  } catch (e) {
    out.b = `ERR ${String(e?.message || e).slice(0, 40)}`
  }

  // c) v1 + 移动端参数
  try {
    const res = await withLimit(
      () => Api.song_url_v1({ cookie: mobile, id, level: 'jymaster' }),
      `c(${id})`,
    )
    const d = (res.body?.data ?? [])[0]
    out.c = d ? `${d.level}/${Math.round(d.br / 1000)}kbps/${Math.round(d.size / 1048576)}MB` : '无数据'
  } catch (e) {
    out.c = `ERR ${String(e?.message || e).slice(0, 40)}`
  }

  // d) 下载接口
  try {
    const res = await withLimit(
      () => Api.song_download_url_v1({ cookie, id, level: 'jymaster' }),
      `d(${id})`,
    )
    const d = Array.isArray(res.body?.data) ? res.body.data[0] : res.body?.data
    out.d = d?.url ? `${d.level ?? '?'}/${Math.round((d.br || 0) / 1000)}kbps/${Math.round((d.size || 0) / 1048576)}MB` : '无 url'
  } catch (e) {
    out.d = `ERR ${String(e?.message || e).slice(0, 40)}`
  }

  return out
}

async function mapLimit(items, worker, concurrency) {
  const results = Array.from({ length: items.length })
  let next = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await worker(items[i], i)
    }
  })
  await Promise.all(runners)
  return results
}

const { cookieFile, playlist, idsFile, limit, concurrency } = parseArgs()

if (!cookieFile) {
  console.error('用法: node scripts/quality-ab.mjs --cookie yun.cookie.txt --playlist 歌单ID [--limit 15]')
  process.exit(1)
}

const cookie = await readCookie(cookieFile)
const allIds = await getSongIds({ cookie, playlist, idsFile })
const ids = allIds.slice(0, limit)
const nameMap = await getSongNames(cookie, ids)

console.log(`\n# 音质 A/B：共 ${allIds.length} 首，取前 ${ids.length} 首对比\n`)

const rows = await mapLimit(ids, async (id) => {
  const info = await probe(cookie, id)
  return { id, name: nameMap.get(id) ?? id, ...info }
}, concurrency)

// 表头
const header = ['#', '歌曲', ...METHODS].join('\t')
console.log(header)
console.log('-'.repeat(Math.max(60, header.length)))

for (const [i, r] of rows.entries()) {
  console.log([i + 1, r.name, r.a, r.b, r.c, r.d].join('\t'))
}

// 汇总：每种方法拿到 jymaster 的数量
console.log('\n# 汇总（level=jymaster 的数量）')
for (const m of ['a', 'b', 'c', 'd']) {
  const count = rows.filter((r) => /^jymaster\//.test(r[m] || '')).length
  const levels = {}
  for (const r of rows) {
    const lv = String(r[m] || '').split('/')[0]
    if (lv && lv !== 'ERR' && lv !== '无数据' && lv !== '无 url') levels[lv] = (levels[lv] || 0) + 1
  }
  const detail = Object.entries(levels).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k}:${v}`).join(' ')
  console.log(`  ${m} ${METHODS[['a', 'b', 'c', 'd'].indexOf(m)]}: jymaster=${count}  |  ${detail}`)
}
console.log('')