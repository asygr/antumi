import { ReadAloudInstallState, ReadAloudResult, type ReadAloudPreset, type ReadAloudRequest } from '../../../shared/read-aloud'
import { VoiceSecretState, type VoiceDownloadSource } from '../../../shared/voice'

export function canReadAloud(): boolean {
  return typeof window !== 'undefined' && typeof window.antumi?.readAloudSpeak === 'function'
}

const installState = (raw: unknown): ReadAloudInstallState | null => ReadAloudInstallState.safeParse(raw).data ?? null
const secretState = (raw: unknown): VoiceSecretState | null => VoiceSecretState.safeParse(raw).data ?? null

export async function getReadAloudInstallState(): Promise<ReadAloudInstallState | null> {
  return installState(await window.antumi?.readAloudInstallState?.().catch(() => null))
}

export async function installReadAloud(source: VoiceDownloadSource): Promise<ReadAloudInstallState | null> {
  return installState(await window.antumi?.readAloudInstallStart?.({ source }).catch(() => null))
}

export async function cancelReadAloudInstall(): Promise<void> {
  await window.antumi?.readAloudInstallCancel?.().catch(() => {})
}

export async function uninstallReadAloud(): Promise<ReadAloudInstallState | null> {
  return installState(await window.antumi?.readAloudUninstall?.().catch(() => null))
}

export function onReadAloudInstallState(listener: (state: ReadAloudInstallState) => void): () => void {
  return window.antumi?.onReadAloudInstallState?.((raw) => {
    const state = installState(raw)
    if (state) listener(state)
  }) ?? (() => {})
}

export async function getReadAloudSecretState(preset: ReadAloudPreset): Promise<VoiceSecretState | null> {
  return secretState(await window.antumi?.readAloudSecretState?.(preset).catch(() => null))
}

export async function saveReadAloudKey(preset: ReadAloudPreset, apiKey: string): Promise<VoiceSecretState | null> {
  return secretState(await window.antumi?.readAloudSaveKey?.({ preset, apiKey }).catch(() => null))
}

export async function speakPiece(request: ReadAloudRequest): Promise<ReadAloudResult> {
  const parsed = ReadAloudResult.safeParse(await window.antumi?.readAloudSpeak?.(request).catch(() => null))
  return parsed.data ?? { ok: false, code: 'invalid-response', message: 'No answer from the main process' }
}

export function stopSpeaking(): void {
  void window.antumi?.readAloudStop?.().catch(() => {})
}
