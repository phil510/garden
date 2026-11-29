import { DEFAULT_UI_STATE, type UiState } from '@garden/shared'
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllEnvs()
})

it('keeps the saved stage in the store while a different session is being captured', async () => {
  vi.stubEnv('VITE_GARDEN_SCREENSHOT_SESSION', 'capture-session')
  const { useUiStore } = await import('./uiStore')
  const serverUiState: UiState = {
    ...DEFAULT_UI_STATE,
    preset: 'two-across',
    slots: ['saved-left', 'saved-right'],
    focusedSlot: 1,
  }

  useUiStore.getState().setUiState(serverUiState)

  expect(useUiStore.getState().uiState).toEqual(serverUiState)
})
