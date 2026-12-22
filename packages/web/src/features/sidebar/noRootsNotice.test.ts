import { describe, expect, it } from 'vitest'
import { noRootsNotice } from './noRootsNotice.js'

describe('noRootsNotice', () => {
  it('names the config file when the loaded roots are empty', () => {
    expect(noRootsNotice([], '/app/config.json')).toContain('/app/config.json')
  })

  it('says nothing when a root is loaded', () => {
    expect(noRootsNotice(['/work'], '/app/config.json')).toBeNull()
  })

  it('says nothing before settings have loaded', () => {
    expect(noRootsNotice(undefined, undefined)).toBeNull()
  })
})
