import { describe, expect, it } from 'vitest'
import { READ_ALOUD_PRESET_INFO } from '../../../shared/read-aloud'
import { DEFAULT_READ_ALOUD_PREFERENCES, ReadAloudPreferences, voiceOf } from './read-aloud-preferences'
import { isReady } from './read-aloud-readiness'

const cloud = { ...DEFAULT_READ_ALOUD_PREFERENCES, engine: 'cloud' as const }

describe('ReadAloudPreferences', () => {
  it('is off by default, and keeps the rest when one value is unreadable', () => {
    expect(DEFAULT_READ_ALOUD_PREFERENCES).toMatchObject({ enabled: false, auto: false, engine: 'local' })
    expect(ReadAloudPreferences.parse({ enabled: true, speed: 9, localVoice: 'gone' })).toMatchObject({ enabled: true, speed: 1.25, localVoice: 'female-1' })
    expect(ReadAloudPreferences.parse(null)).toEqual(DEFAULT_READ_ALOUD_PREFERENCES)
  })

  it('starts on the first service’s own model and a voice it has', () => {
    const { model, voices } = READ_ALOUD_PRESET_INFO.siliconflow
    expect(DEFAULT_READ_ALOUD_PREFERENCES.model).toBe(model)
    expect(voices.map(({ id }) => id)).toContain(DEFAULT_READ_ALOUD_PREFERENCES.voice)
  })

  it('asks for the speaker or the service picked', () => {
    expect(voiceOf(DEFAULT_READ_ALOUD_PREFERENCES)).toEqual({ engine: 'local', speaker: 'female-1' })
    expect(voiceOf(cloud)).toMatchObject({ engine: 'cloud', preset: 'siliconflow', voice: 'claire' })
  })
})

describe('isReady', () => {
  const saved = { hasApiKey: true, encryptionAvailable: true }
  it('wants a key only where the service does', () => {
    expect(isReady(cloud, { install: null, secrets: {} })).toBe(false)
    expect(isReady(cloud, { install: null, secrets: { aliyun: saved } })).toBe(false)
    expect(isReady(cloud, { install: null, secrets: { siliconflow: saved } })).toBe(true)
    expect(isReady({ ...cloud, preset: 'custom' }, { install: null, secrets: {} })).toBe(true)
    expect(isReady({ ...cloud, preset: 'custom', model: ' ' }, { install: null, secrets: {} })).toBe(false)
  })
})
