import { chunk, delay } from 'es-toolkit'
import Api from 'NeteaseCloudMusicApi'
import pmap from 'promise.map'
import { COOKIE_CONTENT } from '$auth/cookie'
import { baseDebug } from '$common'
import type { Album, DjradioProgram, LyricResponse, Playlist, SongData, SongPlayUrlInfo } from '$define'

const debug = baseDebug.extend('api:index')

// 下载接口未在 interface.d.ts 中声明，取一次类型
const songDownloadUrlV1 = (Api as unknown as {
  song_download_url_v1: (
    query: Record<string, unknown>,
  ) => Promise<{ body: { data?: SongPlayUrlInfo | SongPlayUrlInfo[] | null } }>
}).song_download_url_v1

type Id = string | number

/**
 * 分片处理
 * songData / songUrl 需要分片, id 太多报错
 * 分片处理，避免 id 太多一次请求报错
 */

export const BATCH_ID_SIZE = 200
export const BATCH_ID_CONCURRENCY = 4

const getApiBaseConfig = (): Api.RequestBaseConfig => {
  return { cookie: COOKIE_CONTENT }
}

/**
 * {
		"body": {
			"code": 406
			"message": "操作频繁，请稍候再试"
			"msg": "操作频繁，请稍候再试"
		}
		"cookie": []
		"status": 406
	}

	貌似只有 dj_program 有影响...
	先不包其他接口了
 */
export function handleRequestLimit<T extends (...args: any[]) => any>(fn: T, label: string) {
  return async function (...args: Parameters<T>) {
    let ret: ReturnType<T>

    const limitReached = (err: any) =>
      err &&
      typeof err === 'object' &&
      err.status === 406 &&
      err.body?.code === 406 &&
      /操作频繁/.test(err.body?.message || '')

    let wait = 1
    while (true) {
      let err: any

      try {
        ret = await fn(...args)
      } catch (e) {
        err = e
      }

      if (limitReached(err)) {
        debug('handleRequestLimit: 406-操作频繁 for %s, staring wait  %s seconds', label, wait)
        await delay(1000 * wait++)
        continue
      }

      if (err) {
        throw err
      } else {
        debug('handleRequestLimit: success for %s', label)
        return ret!
      }
    }
  }
}

/**
 * 歌单详情
 */

export async function playlistDetail(id: string) {
  const res = await Api.playlist_detail({ ...getApiBaseConfig(), id })
  const playlist = res.body.playlist as Playlist
  return playlist
}

/**
 * song 详情
 */

export async function songDetail(ids: Id[]) {
  const singleRequest = async (idsStr: string) => {
    const res = await Api.song_detail({ ...getApiBaseConfig(), ids: idsStr })
    const songDatas = res.body.songs as SongData[]
    return songDatas
  }

  // 500 首做一次 request
  const chunks = chunk(ids, BATCH_ID_SIZE)
  const songDatasArray = await pmap(
    chunks,
    (chunk) => {
      return singleRequest(chunk.join(','))
    },
    BATCH_ID_CONCURRENCY,
  )

  return songDatasArray.flat()
}

/**
 * song 播放地址
 */

/**
 * 音质档位（与网易 v1 接口的 level 对应）
 * standard / exhigh / lossless / hires / jyeffect(高清环绕声) / sky(沉浸环绕声) / jymaster(超清母带)
 */
const QUALITY_LEVELS = ['standard', 'higher', 'exhigh', 'lossless', 'hires', 'jyeffect', 'sky', 'jymaster'] as const

/**
 * 把旧的 br 数值（128/192/320/999）或档位名统一成 level
 * 未指定或无法识别时默认 jymaster（最高可用音质）
 */
export function normalizeLevel(quality?: string | number): string {
  if (quality === undefined || quality === null || quality === '') return 'jymaster'

  const asNumber =
    typeof quality === 'number'
      ? quality
      : /^\d+$/.test(String(quality).trim())
        ? Number(String(quality).trim())
        : Number.NaN
  if (!Number.isNaN(asNumber)) {
    if (asNumber === 128 || asNumber === 128000) return 'standard'
    if (asNumber === 192 || asNumber === 192000) return 'higher'
    if (asNumber === 320 || asNumber === 320000) return 'exhigh'
    return 'jymaster'
  }

  const level = String(quality).trim().toLowerCase()
  return (QUALITY_LEVELS as readonly string[]).includes(level) ? level : 'jymaster'
}

/**
 * 高档位（母带/Hi-Res）请求需要移动端客户端参数，
 * 否则服务端可能按 PC 客户端降档
 */
function getV1CookieConfig(): Api.RequestBaseConfig {
  const base = getApiBaseConfig()
  const cookieObj: Record<string, string> = {}
  if (COOKIE_CONTENT) {
    for (const pair of COOKIE_CONTENT.split(';')) {
      const idx = pair.indexOf('=')
      if (idx > 0) cookieObj[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim()
    }
  }
  cookieObj.os = 'android'
  cookieObj.appver = '8.10.05'
  return { ...base, cookie: cookieObj as unknown as string }
}

/**
 * song 播放地址
 *
 * 使用 v1 接口（level 档位）获取最高音质：
 * - jymaster（超清母带）/ hires / sky / jyeffect 等高清档位只有 v1 接口支持
 * - 请求 jymaster 但被服务端降档时，逐首重试 + 走下载接口兜底
 * - 批量请求 + 406 限流退避
 */
export async function songUrl(ids: Id[], quality?: string | number) {
  const level = normalizeLevel(quality)
  const isHighEnd = level === 'jymaster' || level === 'hires' || level === 'sky' || level === 'jyeffect'
  const config = isHighEnd ? getV1CookieConfig() : getApiBaseConfig()

  const requestBatch = async (idsStr: string): Promise<SongPlayUrlInfo[]> => {
    const safeRequest = handleRequestLimit(Api.song_url_v1, `song_url_v1(${idsStr.slice(0, 30)})`)
    const res = await safeRequest({ ...config, id: idsStr, level: level as never })
    return ((res as { body: { data?: SongPlayUrlInfo[] } }).body?.data as SongPlayUrlInfo[]) || []
  }

  const requestSingle = async (id: string): Promise<SongPlayUrlInfo[]> => {
    const safeRequest = handleRequestLimit(Api.song_url_v1, `song_url_v1(${id})`)
    const res = await safeRequest({ ...config, id, level: level as never })
    return ((res as { body: { data?: SongPlayUrlInfo[] } }).body?.data as SongPlayUrlInfo[]) || []
  }

  const tryDownloadFallback = async (id: string): Promise<SongPlayUrlInfo[]> => {
    try {
      const safeRequest = handleRequestLimit(songDownloadUrlV1, `dl(${id})`)
      const res = await safeRequest({ ...config, id, level: level as never })
      const data = (res as { body: { data?: SongPlayUrlInfo | SongPlayUrlInfo[] | null } }).body?.data
      const info = Array.isArray(data) ? data[0] : data
      return info?.url ? [info] : []
    } catch (e) {
      debug('songUrl(%s) 下载接口兜底失败: %O', id, e)
      return []
    }
  }

  // 先批量请求
  const chunks = chunk(ids, BATCH_ID_SIZE)
  const infosArr = await pmap(chunks, (c) => requestBatch(c.join(',')), BATCH_ID_CONCURRENCY)
  const allInfos = infosArr.flat()

  // 高档位被降档的歌：逐首重试（单曲 + 下载接口兜底）
  if (isHighEnd) {
    const downgraded = allInfos.filter((x) => x.url && x.level !== level)
    if (downgraded.length) {
      debug('songUrl: %d/%d 首请求 %s 被降档，逐首重试', downgraded.length, allInfos.length, level)
      const retried = await pmap(
        downgraded,
        async (info) => {
          const single = await requestSingle(String(info.id))
          if (single[0]?.url && single[0].level === level) return single
          return tryDownloadFallback(String(info.id))
        },
        3,
      )
      for (const newInfos of retried) {
        const ni = newInfos[0]
        if (ni?.url && ni.level === level) {
          const idx = allInfos.findIndex((x) => String(x.id) === String(ni.id))
          if (idx !== -1) allInfos[idx] = ni
        }
      }
    }
  }

  return allInfos
}

/**
 * 歌词
 *
 * lv/tv/rv = -1 表示全部返回: 原词/翻译/罗马音, 体积很小
 * 无歌词时网易返回 uncollected: true, lrc.lyric = "[00:00.00]暂无歌词"
 * 网易偶发 502(read ECONNRESET), 歌词是尽力而为, 这里简单重试几次
 */
export async function songLyric(id: Id) {
  // 类型声明里只写了 { id }, 接口本身支持 lv/tv/rv
  type LyricQuery = Parameters<typeof Api.lyric>[0] & { lv?: number; tv?: number; rv?: number }
  const query: LyricQuery = {
    ...getApiBaseConfig(),
    id: String(id),
    lv: -1,
    tv: -1,
    rv: -1,
  }

  const RETRY_TIMES = 3
  let lastError: unknown

  for (let attempt = 1; attempt <= RETRY_TIMES; attempt++) {
    try {
      const res = await handleRequestLimit(Api.lyric, `lyric(${id})`)(query as Parameters<typeof Api.lyric>[0])
      return res.body as LyricResponse
    } catch (e) {
      lastError = e
      debug('songLyric(%s) failed, attempt %s/%s: %O', id, attempt, RETRY_TIMES, e)
      if (attempt < RETRY_TIMES) await delay(500 * attempt)
    }
  }

  throw lastError
}

/**
 * 专辑
 */

export async function album(id: Id) {
  const res = await Api.album({ ...getApiBaseConfig(), id })
  const album = res.body.album as Album
  const songs = res.body.songs as SongData[]
  return { album, songs }
}

/**
 * 电台
 */

export async function djradioPrograms(id: Id) {
  let hasMore = true
  const pagesize = 100
  let pagenum = 1
  let allPrograms: DjradioProgram[] = []

  do {
    const res = await handleRequestLimit(
      Api.dj_program,
      `dj_program(${pagenum})`,
    )({
      ...getApiBaseConfig(),
      rid: id,
      limit: pagesize,
      offset: (pagenum - 1) * pagesize,
      asc: 'false', // lastest published first
    })

    const programs = res.body.programs as DjradioProgram
    allPrograms = allPrograms.concat(programs)

    hasMore = res.body.more as boolean
    pagenum++
  } while (hasMore)

  return allPrograms
}
