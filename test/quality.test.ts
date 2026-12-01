import { describe, expect, it } from 'vitest'
import { normalizeLevel } from '$api'

describe('normalizeLevel', () => {
  it('未指定时默认 jymaster', () => {
    expect(normalizeLevel(undefined)).toBe('jymaster')
    expect(normalizeLevel('')).toBe('jymaster')
    expect(normalizeLevel(null as unknown as undefined)).toBe('jymaster')
  })

  it('旧数字参数兼容映射', () => {
    expect(normalizeLevel(128)).toBe('standard')
    expect(normalizeLevel(192)).toBe('higher')
    expect(normalizeLevel(320)).toBe('exhigh')
    expect(normalizeLevel(999)).toBe('jymaster')
    expect(normalizeLevel('128')).toBe('standard')
    expect(normalizeLevel('999')).toBe('jymaster')
  })

  it('档位名原样返回', () => {
    for (const level of ['jymaster', 'hires', 'lossless', 'exhigh', 'higher', 'standard', 'sky', 'jyeffect']) {
      expect(normalizeLevel(level)).toBe(level)
    }
  })

  it('大小写与空格容错', () => {
    expect(normalizeLevel(' JYMaster ')).toBe('jymaster')
  })

  it('无法识别时回退 jymaster', () => {
    expect(normalizeLevel('whatever')).toBe('jymaster')
  })
})