import path from 'node:path'
import { READ_ALOUD_LOCAL_VOICES, READ_ALOUD_PRESET_INFO, type ReadAloudInstallState, type ReadAloudPreset, type ReadAloudRequest, type ReadAloudResult } from '../../shared/read-aloud'
import { shouldBypassVoiceProxy, type VoiceDownloadSource, type VoiceSecretState } from '../../shared/voice'
import { speakInCloud } from './cloud-speech'
import type { VoiceFetch } from './openai-stt-client'
import type { ExtractArchiveFn } from './sherpa-runtime'
import { speakLocally } from './speech-runner'
import { SpeechRuntimeManager } from './speech-runtime'
import { VoiceSecretStore, type SecretCipher } from './voice-secret-store'

export type ReadAloudServiceDeps = {
  voiceDir: string
  platform: string
  arch: string
  cipher: SecretCipher
  // Voice input's, for the services both use.
  voiceSecrets: VoiceSecretStore
  fetchImpl: VoiceFetch
  directFetchImpl?: VoiceFetch
  extractArchive?: ExtractArchiveFn
  onInstallStateChanged?: (state: ReadAloudInstallState) => void
}

export class ReadAloudService {
  readonly runtime: SpeechRuntimeManager
  // A file of its own: voice input's, read by an older Antumi, is dropped whole for one service it
  // does not know.
  private readonly ownSecrets: VoiceSecretStore
  private speaking = new AbortController()

  constructor(private readonly deps: ReadAloudServiceDeps) {
    this.ownSecrets = new VoiceSecretStore(path.join(deps.voiceDir, 'read-aloud-secrets.json'), deps.cipher)
    this.runtime = new SpeechRuntimeManager({
      dir: path.join(deps.voiceDir, 'read-aloud'),
      platform: deps.platform,
      arch: deps.arch,
      fetchImpl: deps.fetchImpl,
      directFetchImpl: deps.directFetchImpl,
      extractArchive: deps.extractArchive,
      onStateChange: deps.onInstallStateChanged
    })
  }

  install(source: VoiceDownloadSource): Promise<ReadAloudInstallState> {
    return this.runtime.install(source)
  }

  async uninstall(): Promise<ReadAloudInstallState> {
    this.stop()
    return this.runtime.uninstall()
  }

  private secrets(preset: ReadAloudPreset): VoiceSecretStore {
    return READ_ALOUD_PRESET_INFO[preset].sharesVoiceKey ? this.deps.voiceSecrets : this.ownSecrets
  }

  async getSecretState(preset: ReadAloudPreset): Promise<VoiceSecretState> {
    const secrets = this.secrets(preset)
    return { hasApiKey: await secrets.hasKey(preset), encryptionAvailable: secrets.isEncryptionAvailable() }
  }

  async saveApiKey(preset: ReadAloudPreset, apiKey: string): Promise<VoiceSecretState> {
    await this.secrets(preset).setKey(preset, apiKey)
    return this.getSecretState(preset)
  }

  async speak({ text, voice }: ReadAloudRequest): Promise<ReadAloudResult> {
    const { signal } = this.speaking
    if (voice.engine === 'local') {
      const installed = await this.runtime.installed()
      if (!installed) return { ok: false, code: 'not-installed', message: 'The local voice is not installed' }
      return speakLocally(installed, READ_ALOUD_LOCAL_VOICES[voice.speaker], text, this.deps.platform, signal)
    }
    const baseUrl = voice.preset === 'custom' ? voice.baseUrl : READ_ALOUD_PRESET_INFO[voice.preset].baseUrl
    return speakInCloud({
      config: voice,
      apiKey: await this.secrets(voice.preset).getKey(voice.preset),
      text,
      fetchImpl: shouldBypassVoiceProxy(baseUrl) ? (this.deps.directFetchImpl ?? this.deps.fetchImpl) : this.deps.fetchImpl,
      signal
    })
  }

  // Everything being made now; what is asked for next is not touched.
  stop(): void {
    this.speaking.abort()
    this.speaking = new AbortController()
  }

  dispose(): void {
    this.runtime.cancel()
    this.speaking.abort()
  }
}
