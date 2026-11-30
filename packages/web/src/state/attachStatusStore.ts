import { create } from 'zustand'

type AttachStatus = 'retrying' | 'failed' | 'already-attached'

/** Per-browser pane attach status, written by the terminal registry. */
interface AttachStatusStore {
  statuses: ReadonlyMap<string, AttachStatus>
  setStatus: (id: string, status: AttachStatus) => void
  clearStatus: (id: string) => void
}

export const useAttachStatusStore = create<AttachStatusStore>((set) => ({
  statuses: new Map(),
  setStatus: (id, status) =>
    set((state) => ({ statuses: new Map(state.statuses).set(id, status) })),
  clearStatus: (id) =>
    set((state) => {
      if (!state.statuses.has(id)) return state
      const next = new Map(state.statuses)
      next.delete(id)
      return { statuses: next }
    }),
}))
