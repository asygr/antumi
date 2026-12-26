import { useEffect } from 'react'
import { create } from 'zustand'
import { READ_ALOUD_PRESET_INFO, type ReadAloudInstallState, type ReadAloudPreset } from '../../../shared/read-aloud'
import type { VoiceSecretState } from '../../../shared/voice'
import { canReadAloud, getReadAloudInstallState, getReadAloudSecretState, onReadAloudInstallState } from './read-aloud-bridge'
import type { ReadAloudPreferences } from './read-aloud-preferences'

type Readiness = { install: ReadAloudInstallState | null; secrets: Partial<Record<ReadAloudPreset, VoiceSecretState>> }

// Held once for the window: every reply asks whether there is a voice to read it.
export const useReadAloudReadiness = create<Readiness>()(() => ({ install: null, secrets: {} }))

let following = false
const asked = new Set<ReadAloudPreset>()

export function followReadAloudInstall(): void {
  if (following) return
  following = true
  onReadAloudInstallState((install) => useReadAloudReadiness.setState({ install }))
  void getReadAloudInstallState().then((install) => { if (install) useReadAloudReadiness.setState({ install }) })
}

export function setReadAloudSecret(preset: ReadAloudPreset, state: VoiceSecretState): void {
  useReadAloudReadiness.setState(({ secrets }) => ({ secrets: { ...secrets, [preset]: state } }))
}

// `again`: a key shared with voice input may have been saved or cleared there since.
export function askReadAloudSecret(preset: ReadAloudPreset, again = false): void {
  if (asked.has(preset) && !again) return
  asked.add(preset)
  void getReadAloudSecretState(preset).then((state) => { if (state) setReadAloudSecret(preset, state) })
}

export function isReady(prefs: ReadAloudPreferences, { install, secrets }: Readiness): boolean {
  if (prefs.engine === 'local') return install?.ready ?? false
  return Boolean(prefs.model.trim() && prefs.voice.trim()) && (!READ_ALOUD_PRESET_INFO[prefs.preset].requiresKey || (secrets[prefs.preset]?.hasApiKey ?? false))
}

// Asks main nothing while reading aloud is off.
export function useCanReadAloud(prefs: ReadAloudPreferences): boolean {
  const on = prefs.enabled && canReadAloud()
  const ready = useReadAloudReadiness((state) => isReady(prefs, state))
  useEffect(() => {
    if (!on) return
    if (prefs.engine === 'local') followReadAloudInstall()
    else askReadAloudSecret(prefs.preset)
  }, [on, prefs.engine, prefs.preset])
  return on && ready
}
