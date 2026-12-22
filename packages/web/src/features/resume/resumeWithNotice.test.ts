import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../api/client'
import { useToastStore } from '../../state/toastStore'
import { resumeWithNotice } from './resumeWithNotice'

beforeEach(() => {
  useToastStore.setState({ message: null, kind: 'error', token: 0 })
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('resumeWithNotice', () => {
  it('says nothing when the session resumed in its own directory', async () => {
    await resumeWithNotice('abc', () => Promise.resolve({ id: 'abc', tmuxName: 'repo' }))
    expect(useToastStore.getState().message).toBeNull()
  })

  it('names the missing directory and the one used instead', async () => {
    await resumeWithNotice('abc', () =>
      Promise.resolve({
        id: 'abc',
        tmuxName: 'repo',
        cwdFallback: { missing: '/repo/.worktrees/gone', used: '/repo' },
      }),
    )
    expect(useToastStore.getState()).toMatchObject({
      message: '/repo/.worktrees/gone no longer exists. Resumed in the main checkout, /repo.',
      kind: 'success',
    })
  })

  it("shows the server's reason when the resume fails", async () => {
    await resumeWithNotice('abc', () =>
      Promise.reject(new ApiError('cannot resume: /gone no longer exists', 409)),
    )
    expect(useToastStore.getState()).toMatchObject({
      message: 'cannot resume: /gone no longer exists',
      kind: 'error',
    })
  })
})
