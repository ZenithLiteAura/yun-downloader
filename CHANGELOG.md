# 更新记录

## 2026-12-01

- fix: `-q/--quality` 改为档位参数（默认 `jymaster` 超清母带），修复只能下载到无损的问题
  - 改用 `song_url_v1`（level 档位接口），旧的 br 接口没有母带档
  - 高档位请求带移动端客户端参数（`os=android`），与官方 App 一致
  - 请求母带被降档时逐首重试，并走下载接口兜底
  - 旧数字参数 `-q 128/192/320/999` 继续可用，内部映射到档位（999 → jymaster）
- test: 新增 `normalizeLevel` 单测
- feat: 下载前打印被降档的歌曲清单（请求档位 vs 实际返回档位）
- chore: 新增 `scripts/quality-ab.mjs` 音质 A/B 排查脚本（老接口 / v1 / v1+android / 下载接口 四种请求对比，带歌名）

## 2026-11-26

- feat: 新增 `-l, --lyric`，下载音频时一并下载网易云官方歌词为同名 `.lrc`
  - 首行写 `[by:ZenithLiteAura]`
  - 原词 / 译文按时间轴交错（`[mm:ss.xx]`），无译文只写原词
  - 已存在且非空的 `.lrc` 默认跳过，`--skip false` 覆盖
- feat: 新增 `songLyric` 接口封装（406 退避、502 重试）
- feat: ink 进度界面新增「获取歌词中」阶段与完成行歌词状态
- feat: `Song` 模型补充 `id`
- test: 新增歌词格式化单测与网络集成测试
- docs: README 补充歌词用法与示例
