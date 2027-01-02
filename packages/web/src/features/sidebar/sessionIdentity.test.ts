import { aSession } from '@garden/shared/fixtures'
import { describe, expect, it } from 'vitest'
import { metaLineSegmentClassName, metaLineSegments } from './sessionIdentity'

describe('metaLineSegments', () => {
  const now = 1_000_000

  it('names a session by its tmux name, not by the name its harness gave it', () => {
    const session = aSession({ tmuxName: 'repo-3', sessionName: 'Scout', lastActivity: now })
    expect(metaLineSegments(session, now)).toEqual([
      { key: 'name', text: 'repo-3' },
      { key: 'time', text: 'just now' },
    ])
  })

  it('leaves only the time segment when the session has no tmux name', () => {
    const session = aSession({ tmuxName: null, sessionName: 'Scout', lastActivity: now })
    expect(metaLineSegments(session, now)).toEqual([{ key: 'time', text: 'just now' }])
  })
})

describe('metaLineSegmentClassName', () => {
  it('gives the name segment its overflow-truncation layout class', () => {
    expect(metaLineSegmentClassName({ key: 'name', text: 'scout' })).toBe('row-name')
  })

  it('gives the time segment its layout class plus mono', () => {
    expect(metaLineSegmentClassName({ key: 'time', text: 'just now' })).toBe('row-time mono')
  })
})
