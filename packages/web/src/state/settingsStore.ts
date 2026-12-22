import type { SettingsResponse } from '@garden/shared'
import { create } from 'zustand'

/** Config values the client needs at render time, loaded from `GET /settings` on startup. The
 *  initial values are what the app uses until that arrives, or if it fails. */
interface SettingsStore {
  deadSessionCap: number
  harness: SettingsResponse['harness'] | undefined
  roots: SettingsResponse['roots'] | undefined
  configPath: string | undefined
  setSettings: (
    settings: Pick<SettingsResponse, 'deadSessionCap' | 'harness' | 'roots' | 'configPath'>,
  ) => void
}

export const useSettingsStore = create<SettingsStore>((set) => ({
  deadSessionCap: 10,
  harness: undefined,
  roots: undefined,
  configPath: undefined,
  setSettings: ({ deadSessionCap, harness, roots, configPath }) =>
    set({ deadSessionCap, harness, roots, configPath }),
}))
