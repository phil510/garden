// @vitest-environment happy-dom
import { aSession } from '@garden/shared/fixtures'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionRow } from './SessionRow'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('SessionRow hover card', () => {
  let container: HTMLElement
  let outside: HTMLElement
  let root: Root
  // happy-dom does no layout, so each test says what is under the pointer.
  let underPointer: Element | null

  const render = () =>
    act(() => {
      root.render(
        createElement(SessionRow, {
          session: aSession({ id: 'a' }),
          onStage: false,
          focused: false,
          now: 0,
          onSelect: () => undefined,
          activeSwarms: [],
        }),
      )
    })

  const find = (selector: string): Element => {
    const element = container.querySelector(selector)
    if (element === null) throw new Error(`nothing matches ${selector}`)
    return element
  }
  const card = () => container.querySelector('.hover-card')

  /** Fires what a browser does when the pointer crosses from one element to another. */
  const movePointerTo = (target: Element) =>
    act(() => {
      const from = underPointer
      underPointer = target
      from?.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: target }))
      target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: from }))
      target.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))
    })

  const mouseEvent = (type: string, clientX: number) =>
    new MouseEvent(type, { bubbles: true, clientX })

  const openMenu = () =>
    act(() => {
      find('.session-row').dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      )
    })

  const pressEscape = () =>
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })

  beforeEach(() => {
    container = document.createElement('div')
    outside = document.createElement('div')
    document.body.append(container, outside)
    root = createRoot(container)
    underPointer = outside
    document.elementFromPoint = vi.fn(() => underPointer)
    render()
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    outside.remove()
    Reflect.deleteProperty(document, 'elementFromPoint')
  })

  it('shows the card while the pointer is on the row and hides it once the pointer moves off', () => {
    movePointerTo(find('.row-title'))
    expect(card()).not.toBeNull()
    movePointerTo(outside)
    expect(card()).toBeNull()
  })

  it.each([
    ['onto the page', () => outside.dispatchEvent(mouseEvent('mouseover', 500))],
    ['out of the window', () => document.documentElement.dispatchEvent(new Event('mouseleave'))],
  ])('hides the card when the pointer goes %s before the row has re-rendered', (_, leave) => {
    const title = find('.row-title')
    document.elementFromPoint = (x) => (x === 10 ? title : outside)
    act(() => {
      title.dispatchEvent(mouseEvent('mouseover', 10))
      title.dispatchEvent(mouseEvent('mouseout', 10))
      leave()
    })
    expect(card()).toBeNull()
  })

  it('keeps the card closed when the menu closes under a pointer that is off the row', () => {
    movePointerTo(find('.row-title'))
    openMenu()
    movePointerTo(find('.context-menu-item'))
    underPointer = outside
    pressEscape()
    expect(find('.session-row').querySelector('.context-menu')).toBeNull()
    expect(card()).toBeNull()
  })

  it('brings the card back when the menu closes with the pointer still on the row', () => {
    movePointerTo(find('.row-title'))
    openMenu()
    expect(card()).toBeNull()
    pressEscape()
    expect(card()).not.toBeNull()
  })

  it('closes the card when a re-render moves the row away from a still pointer', () => {
    movePointerTo(find('.row-title'))
    underPointer = outside
    render()
    expect(card()).toBeNull()
  })
})
