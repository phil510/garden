import { DEFAULT_UI_STATE } from '@garden/shared'
import type { UiState } from '@garden/shared'
import { create } from 'zustand'

interface UiStore {
  uiState: UiState
  /** False until the server's first `snapshot` lands. The stage will not persist a layout
   *  before then: what it would persist is the placeholder it renders while waiting. */
  hydrated: boolean
  /** Applies a `snapshot` or `ui-state` message arriving over `WS /events`. */
  setUiState: (uiState: UiState) => void
}

const initialUiState: UiState = { ...DEFAULT_UI_STATE, slots: [], layout: null }

// The screenshot tool starts a separate Vite server for each capture.
const captureSession: unknown = import.meta.env.DEV
  ? import.meta.env.VITE_GARDEN_SCREENSHOT_SESSION
  : undefined
export const screenshotSessionId =
  typeof captureSession === 'string' && captureSession !== '' ? captureSession : undefined

export const useUiStore = create<UiStore>((set) => ({
  uiState: initialUiState,
  hydrated: false,
  setUiState: (uiState) =>
    set({
      uiState:
        screenshotSessionId === undefined
          ? uiState
          : {
              ...uiState,
              slots: uiState.slots.map((_, index) => (index === 0 ? screenshotSessionId : null)),
              focusedSlot: 0,
            },
      hydrated: true,
    }),
}))
