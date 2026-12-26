import { chmod, mkdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import type { ReadAloudInstallState } from '../../shared/read-aloud'
import type { VoiceDownloadSource } from '../../shared/voice'
import type { VoiceFetch } from './openai-stt-client'
import { defaultExtractTarBz2, directorySize, downloadVerifiedFile, findFile, pathStat, runCommand, shouldDownloadDirectly, type ExtractArchiveFn, type ResolvedLocalRuntime } from './sherpa-runtime'
import { KOKORO_ARCHIVE, orderedGithubUrls, runtimePlatformKey, SPEECH_RUNTIMES, type VerifiedArchive } from './voice-manifest'

export type SpeechModel = { dir: string; model: string; voices: string; tokens: string; lexicons: string[]; rules: string[] }
export type InstalledSpeech = { runtime: ResolvedLocalRuntime; model: SpeechModel }

export type SpeechRuntimeDeps = {
  dir: string
  platform: string
  arch: string
  fetchImpl: VoiceFetch
  directFetchImpl?: VoiceFetch
  extractArchive?: ExtractArchiveFn
  onStateChange?: (state: ReadAloudInstallState) => void
}

const IDLE = { downloading: false, bytesDownloaded: 0, extracting: false, sourceLabel: null, error: null }

export async function findSpeechRuntime(dir: string, platform: string): Promise<ResolvedLocalRuntime | null> {
  const executable = await findFile(dir, [platform === 'win32' ? 'sherpa-onnx-offline-tts.exe' : 'sherpa-onnx-offline-tts'])
  if (!executable) return null
  const binDir = path.dirname(executable)
  const lib = path.join(path.dirname(binDir), 'lib')
  return { executable, binDir, libDir: (await pathStat(lib))?.isDirectory() ? lib : null }
}

export async function findSpeechModel(root: string): Promise<SpeechModel | null> {
  const model = await findFile(root, ['model.int8.onnx'])
  if (!model) return null
  const dir = path.dirname(model)
  const at = (name: string) => path.join(dir, name)
  const found: SpeechModel = {
    dir, model, voices: at('voices.bin'), tokens: at('tokens.txt'),
    lexicons: [at('lexicon-us-en.txt'), at('lexicon-zh.txt')],
    rules: [at('date-zh.fst'), at('number-zh.fst')]
  }
  for (const file of [found.voices, found.tokens, ...found.lexicons, ...found.rules]) {
    if (!(await pathStat(file))?.isFile()) return null
  }
  return found
}

// Downloads, checks and removes what the local voice needs, in a folder of its own beside voice
// input's: removing one never takes the other's files.
export class SpeechRuntimeManager {
  private readonly runtimeDir: string
  private readonly modelDir: string
  private readonly stagingDir: string
  private readonly extract: ExtractArchiveFn
  private active: { controller: AbortController; done: Promise<ReadAloudInstallState> } | null = null
  private progress: Pick<ReadAloudInstallState, 'downloading' | 'bytesDownloaded' | 'extracting' | 'sourceLabel' | 'error'> = IDLE
  private bytesTotal = 0
  private publishedAt = 0

  constructor(private readonly deps: SpeechRuntimeDeps) {
    this.runtimeDir = path.join(deps.dir, 'runtime')
    this.modelDir = path.join(deps.dir, 'model')
    this.stagingDir = path.join(deps.dir, 'staging')
    this.extract = deps.extractArchive ?? defaultExtractTarBz2
  }

  private get runtimeArchive(): VerifiedArchive | null {
    const key = runtimePlatformKey(this.deps.platform, this.deps.arch)
    return key && SPEECH_RUNTIMES[key]
  }

  async installed(): Promise<InstalledSpeech | null> {
    const runtime = await findSpeechRuntime(this.runtimeDir, this.deps.platform)
    const model = await findSpeechModel(this.modelDir)
    return runtime && model ? { runtime, model } : null
  }

  async getState(): Promise<ReadAloudInstallState> {
    const archive = this.runtimeArchive
    return {
      supported: archive !== null,
      ready: archive !== null && (await this.installed()) !== null,
      diskBytes: (await directorySize(this.runtimeDir)) + (await directorySize(this.modelDir)),
      bytesTotal: this.bytesTotal || (archive?.bytes ?? 0) + KOKORO_ARCHIVE.bytes,
      ...this.progress
    }
  }

  install(source: VoiceDownloadSource): Promise<ReadAloudInstallState> {
    if (this.active) return this.active.done
    const controller = new AbortController()
    const done = this.run(source, controller.signal).finally(() => { this.active = null })
    this.active = { controller, done }
    return done
  }

  cancel(): void {
    this.active?.controller.abort()
  }

  async uninstall(): Promise<ReadAloudInstallState> {
    this.cancel()
    await this.active?.done
    await rm(this.deps.dir, { recursive: true, force: true })
    this.progress = IDLE
    return this.publish()
  }

  private async run(source: VoiceDownloadSource, signal: AbortSignal): Promise<ReadAloudInstallState> {
    try {
      const runtime = this.runtimeArchive
      if (!runtime) throw new Error(`Unsupported platform: ${this.deps.platform}/${this.deps.arch}`)
      const parts = [
        ...((await findSpeechRuntime(this.runtimeDir, this.deps.platform)) ? [] : [{ archive: runtime, to: this.runtimeDir, check: (dir: string) => this.prepareRuntime(dir) }]),
        ...((await findSpeechModel(this.modelDir)) ? [] : [{ archive: KOKORO_ARCHIVE, to: this.modelDir, check: async (dir: string) => (await findSpeechModel(dir)) !== null }])
      ]
      this.bytesTotal = parts.reduce((sum, part) => sum + part.archive.bytes, 0)
      let before = 0
      for (const part of parts) {
        await this.installPart(part, before, source, signal)
        before += part.archive.bytes
      }
      this.progress = IDLE
    } catch (error) {
      this.progress = { ...IDLE, error: signal.aborted ? null : error instanceof Error ? error.message : String(error) }
    } finally {
      this.bytesTotal = 0
      await rm(this.stagingDir, { recursive: true, force: true }).catch(() => {})
    }
    return this.publish()
  }

  private async installPart(part: { archive: VerifiedArchive; to: string; check: (dir: string) => Promise<boolean> }, before: number, source: VoiceDownloadSource, signal: AbortSignal): Promise<void> {
    const file = path.join(this.stagingDir, part.archive.filename)
    await this.download(part.archive, file, before, source, signal)
    this.progress = { ...this.progress, bytesDownloaded: before + part.archive.bytes, extracting: true }
    void this.publish()
    const extracted = path.join(this.stagingDir, part.archive.id)
    await this.extract(file, extracted, signal)
    if (!(await part.check(extracted))) throw new Error(`${part.archive.filename} is missing files`)
    await rm(part.to, { recursive: true, force: true })
    await rename(extracted, part.to)
    await rm(file, { force: true })
  }

  private async download(archive: VerifiedArchive, file: string, before: number, source: VoiceDownloadSource, signal: AbortSignal): Promise<void> {
    let failure: unknown = null
    for (const { label, url } of orderedGithubUrls(archive.githubUrl, source)) {
      try {
        await downloadVerifiedFile({
          url, destination: file, expectedSha256: archive.sha256, expectedBytes: archive.bytes, signal,
          fetchImpl: shouldDownloadDirectly(url) ? (this.deps.directFetchImpl ?? this.deps.fetchImpl) : this.deps.fetchImpl,
          onProgress: (loaded) => {
            this.progress = { downloading: true, bytesDownloaded: before + loaded, extracting: false, sourceLabel: label, error: null }
            this.publishProgress()
          }
        })
        return
      } catch (error) {
        if (signal.aborted) throw error
        failure = error
      }
    }
    throw failure instanceof Error ? failure : new Error(`Could not download ${archive.filename}`)
  }

  private async prepareRuntime(dir: string): Promise<boolean> {
    const found = await findSpeechRuntime(dir, this.deps.platform)
    if (!found) return false
    if (this.deps.platform !== 'win32') await chmod(found.executable, 0o755)
    // Best effort: a quarantined binary would be blocked by Gatekeeper without a word.
    if (this.deps.platform === 'darwin') await runCommand('xattr', ['-dr', 'com.apple.quarantine', dir]).catch(() => {})
    return true
  }

  // Several times a second at most, and without looking at the disk.
  private publishProgress(): void {
    const now = Date.now()
    if (now - this.publishedAt < 150) return
    this.publishedAt = now
    this.deps.onStateChange?.({ supported: true, ready: false, diskBytes: 0, bytesTotal: this.bytesTotal, ...this.progress })
  }

  private async publish(): Promise<ReadAloudInstallState> {
    const state = await this.getState()
    this.deps.onStateChange?.(state)
    return state
  }
}
