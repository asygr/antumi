import { useEffect, useState } from 'react'
import { READ_ALOUD_LOCAL_VOICES, READ_ALOUD_PRESET_INFO, READ_ALOUD_PRESETS, ReadAloudLocalVoice, ReadAloudPreset, type ReadAloudEngine } from '../../../shared/read-aloud'
import { askConfirm } from '../confirm-dialog'
import { t } from '../i18n'
import { setPreference, usePreferences } from '../preferences'
import { cancelReadAloudInstall, installReadAloud, saveReadAloudKey, uninstallReadAloud } from '../read-aloud/read-aloud-bridge'
import { readAloud, stopReading, useReading } from '../read-aloud/read-aloud-player'
import type { ReadAloudPreferences } from '../read-aloud/read-aloud-preferences'
import { askReadAloudSecret, followReadAloudInstall, isReady, setReadAloudSecret, useReadAloudReadiness } from '../read-aloud/read-aloud-readiness'
import { openVoiceExternalLink } from '../voice/voice-bridge'
import { publishVoiceSecretState } from '../voice/voice-readiness'
import { formatBytes } from '../wire-entries'
import { ChatPicker } from './ChatPicker'
import { CloudIcon, SpeakerIcon } from './icons'
import { Segmented, SettingsGroup, SettingsRow, Toggle } from './SettingsControls'
import './voice-input.css'

const SPEEDS = ['0.75', '1', '1.25', '1.5', '1.75', '2'] as const
const PREVIEW = 'settings-preview'

const patch = (next: Partial<ReadAloudPreferences>) => setPreference('readAloud', { ...usePreferences.getState().readAloud, ...next })

export function ReadAloudSettings() {
  const prefs = usePreferences((state) => state.readAloud)
  const ready = useReadAloudReadiness((state) => isReady(prefs, state))
  const previewing = useReading(({ reading }) => reading?.key === PREVIEW)
  useEffect(followReadAloudInstall, [])
  // A preview says what the page is set to now, so a change to that ends it, as leaving does.
  useEffect(() => () => { if (useReading.getState().reading?.key === PREVIEW) stopReading() }, [prefs.engine, prefs.localVoice, prefs.preset, prefs.voice, prefs.model, prefs.baseUrl])
  return (
    <div className="voice-settings-stack">
      <SettingsGroup title={t('ReadAloud.sectionReading')} icon={<SpeakerIcon />}>
        <SettingsRow
          label={t('ReadAloud.enableLabel')}
          description={t('ReadAloud.enableDescription')}
          control={(labelId) => <Toggle labelId={labelId} checked={prefs.enabled} onChange={(enabled) => patch({ enabled })} />}
        />
        <SettingsRow
          label={t('ReadAloud.autoLabel')}
          description={t('ReadAloud.autoDescription')}
          control={(labelId) => <Toggle labelId={labelId} checked={prefs.auto} disabled={!prefs.enabled} onChange={(auto) => patch({ auto })} />}
        />
        <SettingsRow
          label={t('ReadAloud.speedLabel')}
          control={(labelId) => <Segmented labelId={labelId} value={String(prefs.speed)} options={SPEEDS.map((value) => ({ value, label: `${value}×` }))} onChange={(speed) => patch({ speed: Number(speed) })} />}
        />
        <SettingsRow
          label={t('ReadAloud.previewLabel')}
          description={t('ReadAloud.previewDescription')}
          control={() => previewing
            ? <button type="button" className="button" onClick={() => stopReading()}>{t('ReadAloud.previewStop')}</button>
            : <button type="button" className="button" disabled={!ready} onClick={() => void readAloud({ key: PREVIEW, conversationId: null, markdown: t('ReadAloud.previewText') })}>{t('ReadAloud.previewPlay')}</button>}
        />
      </SettingsGroup>
      <SettingsGroup title={t('ReadAloud.sectionVoice')} icon={<CloudIcon />}>
        <SettingsRow
          label={t('ReadAloud.engineLabel')}
          description={prefs.engine === 'cloud' ? t('ReadAloud.cloudDescription') : undefined}
          control={(labelId) => (
            <Segmented<ReadAloudEngine>
              labelId={labelId}
              value={prefs.engine}
              options={[{ value: 'local', label: t('ReadAloud.engineLocal') }, { value: 'cloud', label: t('ReadAloud.engineCloud') }]}
              onChange={(engine) => patch({ engine })}
            />
          )}
        />
        {prefs.engine === 'local' ? <LocalRows prefs={prefs} /> : <CloudRows key={prefs.preset} prefs={prefs} />}
      </SettingsGroup>
    </div>
  )
}

function LocalRows({ prefs }: { prefs: ReadAloudPreferences }) {
  const install = useReadAloudReadiness((state) => state.install)
  const status = !install ? null
    : !install.supported ? t('ReadAloud.statusUnsupported')
    : install.ready ? t('ReadAloud.statusReady', { size: formatBytes(install.diskBytes) })
    : t('ReadAloud.statusMissing', { size: formatBytes(install.bytesTotal) })
  const progress = install?.downloading && install.bytesTotal > 0 ? Math.min(100, Math.round((install.bytesDownloaded / install.bytesTotal) * 100)) : 0
  const uninstall = async () => {
    if (await askConfirm({ message: t('ReadAloud.uninstallConfirm'), confirm: t('Voice.uninstallLocal'), danger: true })) await uninstallReadAloud()
  }
  return (
    <>
      <SettingsRow
        label={t('ReadAloud.localLabel')}
        description={
          <>
            {t('ReadAloud.localDescription')}
            {install?.downloading && (
              <span className="voice-progress read-aloud-progress">
                <span className="voice-progress-meta">
                  <span>{install.extracting ? t('ReadAloud.extracting') : t('ReadAloud.downloadFrom', { source: install.sourceLabel ?? '' })}</span>
                  <span>{formatBytes(install.bytesDownloaded)} / {formatBytes(install.bytesTotal)}</span>
                </span>
                <span className="voice-progress-track"><span className="voice-progress-fill" style={{ width: `${progress}%` }} /></span>
              </span>
            )}
            {install?.error && <span className="voice-settings-inline-error" role="alert">{install.error}</span>}
          </>
        }
        control={() => (
          <div className="voice-settings-actions">
            {status && !install?.downloading && <span className="voice-settings-status-pill" data-tone={install?.ready ? 'ready' : !install?.supported ? 'warning' : undefined}>{status}</span>}
            {install?.downloading
              ? <button type="button" className="button" onClick={() => void cancelReadAloudInstall()}>{t('Voice.cancelDownload')}</button>
              : install?.supported && !install.ready && <button type="button" className="button primary" onClick={() => void installReadAloud(prefs.downloadSource)}>{t('ReadAloud.download')}</button>}
            {install && !install.downloading && install.diskBytes > 0 && <button type="button" className="button ghost" onClick={() => void uninstall()}>{t('Voice.uninstallLocal')}</button>}
          </div>
        )}
      />
      {install?.supported && !install.ready && (
        <SettingsRow
          label={t('Voice.downloadSourceLabel')}
          description={t('Voice.downloadSourceDescription')}
          control={() => (
            <ChatPicker
              label={t('Voice.downloadSourceLabel')} placeholder={t('Voice.sourceMirror')} value={prefs.downloadSource} size="large"
              options={[{ value: 'mirror', label: t('Voice.sourceMirror') }, { value: 'github', label: t('Voice.sourceGithub') }]}
              onChange={(source) => patch({ downloadSource: source === 'github' ? 'github' : 'mirror' })}
            />
          )}
        />
      )}
      <SettingsRow
        label={t('ReadAloud.voiceLabel')}
        control={() => (
          <ChatPicker
            label={t('ReadAloud.voiceLabel')} placeholder={t('ReadAloud.voiceLabel')} value={prefs.localVoice} size="large"
            options={Object.keys(READ_ALOUD_LOCAL_VOICES).map((value) => {
              const number = value.slice(-1)
              return { value, label: value.startsWith('female') ? t('ReadAloud.femaleVoice', { number }) : t('ReadAloud.maleVoice', { number }) }
            })}
            onChange={(value) => {
              const speaker = ReadAloudLocalVoice.safeParse(value)
              if (speaker.success) patch({ localVoice: speaker.data })
            }}
          />
        )}
      />
    </>
  )
}

const presetLabel = (preset: ReadAloudPreset): string => {
  switch (preset) {
    case 'siliconflow': return t('ReadAloud.presetSiliconflow')
    case 'aliyun': return t('ReadAloud.presetAliyun')
    case 'openai': return t('ReadAloud.presetOpenai')
    case 'custom': return t('ReadAloud.presetCustom')
  }
}

function CloudRows({ prefs }: { prefs: ReadAloudPreferences }) {
  const { preset } = prefs
  const info = READ_ALOUD_PRESET_INFO[preset]
  const saved = useReadAloudReadiness((state) => state.secrets[preset]?.hasApiKey ?? false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => askReadAloudSecret(preset, true), [preset])
  const save = async (key: string) => {
    setSaving(true)
    const state = await saveReadAloudKey(preset, key)
    if (state) {
      setReadAloudSecret(preset, state)
      if (preset === 'siliconflow' || preset === 'openai') publishVoiceSecretState(preset, state)
    }
    setDraft('')
    setSaving(false)
  }
  const pick = (value: string) => {
    const next = ReadAloudPreset.safeParse(value)
    if (!next.success || next.data === preset) return
    const { baseUrl, model, voices } = READ_ALOUD_PRESET_INFO[next.data]
    patch({ preset: next.data, baseUrl, model, voice: voices[0]?.id ?? 'alloy' })
  }
  return (
    <>
      <SettingsRow
        label={t('ReadAloud.presetLabel')}
        control={() => <ChatPicker label={t('ReadAloud.presetLabel')} placeholder={t('ReadAloud.presetLabel')} value={preset} size="large" options={READ_ALOUD_PRESETS.map((value) => ({ value, label: presetLabel(value) }))} onChange={pick} />}
      />
      {preset === 'custom' && (
        <SettingsRow
          label={t('Voice.apiBaseUrlLabel')}
          description={t('ReadAloud.customUrlDescription')}
          control={(labelId) => (
            <div className="voice-settings-field-row">
              <input
                type="url" className="input mono" aria-labelledby={labelId} value={prefs.baseUrl} placeholder={info.baseUrl}
                onChange={(event) => {
                  patch({ baseUrl: event.target.value })
                  // A key goes only to the address it was saved for.
                  if (saved) void save('')
                }}
              />
            </div>
          )}
        />
      )}
      <SettingsRow
        label={t('Voice.apiKeyLabel')}
        description={info.sharesVoiceKey ? t('ReadAloud.sharedKey') : t('Voice.apiKeyDescription')}
        control={(labelId) => (
          <div className="voice-settings-actions">
            <div className="voice-settings-field-row">
              <input type="password" className="input mono" aria-labelledby={labelId} value={draft} placeholder={saved ? t('Voice.apiKeySavedPlaceholder') : t('Voice.apiKeyPlaceholder')} onChange={(event) => setDraft(event.target.value)} />
              <button type="button" className="button" disabled={saving || !draft.trim()} onClick={() => void save(draft)}>{t('Voice.apiKeySave')}</button>
            </div>
            {saved && <button type="button" className="button ghost" disabled={saving} onClick={() => void save('')}>{t('Voice.apiKeyClear')}</button>}
            {info.docsUrl && <button type="button" className="link-button" onClick={() => { if (info.docsUrl) void openVoiceExternalLink(info.docsUrl) }}>{t('Voice.apiGetKey')}</button>}
          </div>
        )}
      />
      <SettingsRow
        label={t('Voice.apiModelLabel')}
        control={(labelId) => <div className="voice-settings-field-row"><input type="text" className="input mono" aria-labelledby={labelId} value={prefs.model} placeholder={info.model} onChange={(event) => patch({ model: event.target.value })} /></div>}
      />
      <SettingsRow
        label={t('ReadAloud.voiceLabel')}
        control={(labelId) => info.voices.length === 0
          ? <div className="voice-settings-field-row"><input type="text" className="input mono" aria-labelledby={labelId} value={prefs.voice} onChange={(event) => patch({ voice: event.target.value })} /></div>
          : <ChatPicker
              label={t('ReadAloud.voiceLabel')} placeholder={t('ReadAloud.voiceLabel')} value={prefs.voice} size="large"
              options={info.voices.map(({ id, sounds }) => ({ value: id, label: sounds === 'female' ? t('ReadAloud.femaleNamed', { name: id }) : sounds === 'male' ? t('ReadAloud.maleNamed', { name: id }) : id }))}
              onChange={(voice) => patch({ voice })}
            />}
      />
    </>
  )
}
