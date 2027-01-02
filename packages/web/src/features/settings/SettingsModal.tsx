import { useEffect, useRef, useState, type ChangeEvent, type MouseEvent } from 'react'
import { getSettings, updateSettings } from '../../api/client'
import { reportCommandFailure } from '../../api/reportCommandFailure'
import { saveSettings } from './saveSettings'
import {
  fieldsFromSettings,
  settingsProblem,
  toSettingsRequest,
  type SettingsFields,
} from './settingsFields'
import './settings.css'

interface SettingsModalProps {
  onClose: () => void
}

export function SettingsModal({ onClose }: SettingsModalProps) {
  const [fields, setFields] = useState<SettingsFields>({
    harness: 'claude',
    launchCommand: '',
    reviewPrompt: '',
    ignoreAuthors: '',
    quietWindowMinutes: '',
    pollIntervalMinutes: '',
    manageCompaction: false,
  })
  const commandName = fields.harness === 'codex' ? 'Codex' : 'Claude Code'
  const commandEnv = fields.harness === 'codex' ? 'GARDEN_CODEX_COMMAND' : 'GARDEN_CLAUDE_COMMAND'
  const request = toSettingsRequest(fields)
  const problem = settingsProblem(fields)
  const setField =
    (key: Exclude<keyof SettingsFields, 'manageCompaction'>) =>
    (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setFields((prev) => ({ ...prev, [key]: event.target.value }))
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)

  // Always fetches on mount rather than trusting a value carried over from a prior open —
  // config.json may have changed on disk since then.
  useEffect(() => {
    let cancelled = false
    getSettings()
      .then((settings) => {
        if (!cancelled) {
          setFields(fieldsFromSettings(settings))
          setLoaded(true)
        }
      })
      .catch((err: unknown) => {
        reportCommandFailure(err)
        if (!cancelled) setLoadFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  // Closing (or Escape) while a save is in flight must not set state on an unmounted modal.
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  function onOverlayClick(event: MouseEvent<HTMLDivElement>) {
    if (event.target === event.currentTarget) onClose()
  }

  function save() {
    if (request === null) return
    setSaving(true)
    void saveSettings(request, { update: updateSettings, reread: getSettings })
      .then((settings) => {
        if (settings !== null && mountedRef.current) setFields(fieldsFromSettings(settings))
      })
      .finally(() => {
        if (mountedRef.current) setSaving(false)
      })
  }

  return (
    <div className="modal-overlay settings-overlay" onClick={onOverlayClick}>
      <div
        className="modal-box settings-box"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
      >
        <h2 id="settings-title" className="settings-title">
          Settings
        </h2>
        <div className="settings-field">
          <label htmlFor="settings-launch-command">
            {loaded ? `${commandName} launch command` : 'Launch command'}
          </label>
          <input
            id="settings-launch-command"
            type="text"
            autoComplete="off"
            autoFocus
            disabled={!loaded || saving}
            placeholder={loaded ? (fields.harness === 'codex' ? 'codex' : 'claude') : ''}
            value={fields.launchCommand}
            onChange={setField('launchCommand')}
          />
        </div>
        <div className="settings-note faint">
          A saved command applies to the next new or resumed session, no restart required.
          {loaded && ` ${commandEnv} still overrides a saved value when set.`}
        </div>
        <div className="settings-field">
          <label htmlFor="settings-review-prompt">PR review command</label>
          <textarea
            id="settings-review-prompt"
            aria-describedby="settings-review-prompt-help"
            rows={2}
            disabled={!loaded || saving}
            value={fields.reviewPrompt}
            onChange={setField('reviewPrompt')}
          />
        </div>
        <div id="settings-review-prompt-help" className="settings-note faint">
          Used when Start creates a review session. {'{number}'} becomes the PR number. Leave blank
          to start without an initial prompt.
        </div>
        <div className="settings-field">
          <label htmlFor="settings-ignore-authors">Ignored PR authors</label>
          <input
            id="settings-ignore-authors"
            type="text"
            autoComplete="off"
            placeholder="dependabot, renovate"
            disabled={!loaded || saving}
            value={fields.ignoreAuthors}
            onChange={setField('ignoreAuthors')}
          />
        </div>
        <div className="settings-note faint">
          Comma or space separated. Watches do not report these authors' comments or reviews.
        </div>
        <div className="settings-row">
          <div className="settings-field">
            <label htmlFor="settings-quiet-window">Quiet window (minutes)</label>
            <input
              id="settings-quiet-window"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              disabled={!loaded || saving}
              value={fields.quietWindowMinutes}
              onChange={setField('quietWindowMinutes')}
            />
          </div>
          <div className="settings-field">
            <label htmlFor="settings-poll-interval">Poll interval (minutes)</label>
            <input
              id="settings-poll-interval"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              disabled={!loaded || saving}
              value={fields.pollIntervalMinutes}
              onChange={setField('pollIntervalMinutes')}
            />
          </div>
        </div>
        <div className="settings-check">
          <input
            id="settings-manage-compaction"
            type="checkbox"
            aria-describedby="settings-manage-compaction-help"
            disabled={!loaded || saving}
            checked={fields.manageCompaction}
            onChange={(event) => {
              const { checked } = event.target
              setFields((prev) => ({ ...prev, manageCompaction: checked }))
            }}
          />
          <label htmlFor="settings-manage-compaction">Let Garden manage compaction</label>
        </div>
        <div id="settings-manage-compaction-help" className="settings-note faint">
          Sessions compact near 217K tokens, or earlier on models with smaller context windows, and
          are asked to save a status note first. Overrides your own compaction settings
          {loaded && fields.harness === 'claude' && ', and /autocompact has no effect'}. Applies to
          the next new or resumed session.
        </div>
        {loaded && problem !== null && (
          <div className="settings-note settings-error">{problem}</div>
        )}
        {loadFailed && <div className="settings-note settings-error">Could not load settings.</div>}
        <div className="settings-actions">
          <button className="ghost" onClick={onClose}>
            Close
          </button>
          <button disabled={!loaded || saving || request === null} onClick={save}>
            Save
          </button>
        </div>
      </div>
    </div>
  )
}
