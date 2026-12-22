import { useSettingsStore } from '../../state/settingsStore'
import { noRootsNotice } from './noRootsNotice'

export function useNoRootsNotice(): string | null {
  const roots = useSettingsStore((s) => s.roots)
  const configPath = useSettingsStore((s) => s.configPath)
  return noRootsNotice(roots, configPath)
}
