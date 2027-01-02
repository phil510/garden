import type { Alert, SessionMap, Status, WatchSummary } from '@garden/shared'

export interface HarnessSignal {
  readonly sessionId: string
  readonly cwd: string
  readonly transcriptPath: string | null
  readonly reported?: ReportedStatus
  /** null preserves the current ended fact. */
  readonly ended: boolean | null
  readonly conversationCleared: boolean
  readonly resetConversation?: boolean
  readonly retainedRecap?: string
}

export interface TranscriptRecord {
  sessionId: string | null
  cwd: string | null
  title: string | null
  lastPrompt: string | null
  recap: string | null
  /** Epoch ms of the last line carrying a `timestamp`; null when no line carries one. */
  lastActivity: number | null
}

export interface TmuxSessionFact {
  name: string
  paneDead: boolean
  exitCode: number | null
}

/** The status a hook reported, with the reason that came with it. */
export interface ReportedStatus {
  status: Status
  reason: string | null
}

export type GardenEvent =
  | { type: 'store-loaded'; tmuxNames: Record<string, string> }
  | {
      type: 'session-registered'
      id: string
      tmuxName: string
      cwd: string
      reported?: ReportedStatus
      sessionName?: string
    }
  | { type: 'session-unregistered'; id: string }
  | { type: 'transcript-changed'; path: string; record: TranscriptRecord }
  /** Boot's whole transcript scan as one event, in listing order; folds like the same records
   *  as `transcript-changed` events but derives once. */
  | { type: 'transcripts-replayed'; records: TranscriptRecord[] }
  | { type: 'repo-root-resolved'; cwd: string; repoRoot: string }
  | { type: 'branch-resolved'; cwd: string; branch: string | null }
  | { type: 'session-retention-sweep'; cutoff: number; protectedIds: ReadonlySet<string> }
  | { type: 'harness-signal'; signal: HarnessSignal }
  | { type: 'tmux-snapshot'; sessions: TmuxSessionFact[] }
  | {
      type: 'session-metadata-loaded'
      names: Record<string, string>
      nativeTitles: Record<string, string>
    }
  /** The full, current summary list for one session; an empty list means it has none. */
  | { type: 'watches-changed'; sessionId: string; watches: WatchSummary[] }
  /** A session's current alert; null clears it. */
  | { type: 'alert-changed'; sessionId: string; alert: Alert | null }
  /** Whether a pipe is connected for one session, and when one last was. */
  | { type: 'pipe-changed'; sessionId: string; connected: boolean; lastConnectedAt: number | null }

export interface PipeFact {
  connected: boolean
  lastConnectedAt: number | null
}

export interface GardenState {
  sessions: SessionMap
  /** The overlay fact from `state.json`: session id to tmux session name. */
  tmuxNames: Record<string, string>
  tmux: Record<string, TmuxSessionFact>
  /** Resolved repo root by cwd. Keyed by directory rather than by session because that is
   *  what the root is a function of: sessions sharing a cwd share one answer, and an answer
   *  that lands before the session it describes is still waiting when the session appears. */
  repoRoots: Record<string, string>
  /** Resolved branch by cwd, keyed the same way as `repoRoots`. Unlike a repo root, a branch
   *  can stop being current for a cwd that stays a valid git directory, so a failed lookup is
   *  recorded as `null` here rather than left unresolved — see `app/branches.ts`. */
  branches: Record<string, string | null>
  ended: Record<string, boolean>
  /** The latest status-bearing hook per session, by session id. */
  reported: Record<string, ReportedStatus>
  /** The latest Claude registry names or Codex handles, by Garden session id. */
  sessionNames: Record<string, string>
  /** The last title or prompt from each conversation's transcript, by Garden session id. */
  transcriptTitles: Record<string, string>
  /** The latest harness-native conversation titles, by Garden session id. */
  nativeTitles: Record<string, string>
  /** Watch summaries by session id, keyed like `repoRoots` so an entry that lands before its
   *  session is still waiting when the session appears. A session with no watches has no key. */
  watches: Record<string, WatchSummary[]>
  /** Open alerts by session id, keyed like `watches`. A session with none has no key. */
  alerts: Record<string, Alert>
  /** Pipe connection facts by session id, keyed like `watches`. A session with no entry has
   *  never had a pipe as far as garden knows. */
  pipes: Record<string, PipeFact>
}
