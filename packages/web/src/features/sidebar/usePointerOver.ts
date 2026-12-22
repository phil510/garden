import { useEffect, useLayoutEffect, useRef, useState } from 'react'

/** Whether the pointer is over `element`. Browsers can skip `mouseleave`, and leave `:hover`
 *  stale, when the DOM changes under a still pointer, so the pointer's last known position is
 *  hit-tested again after every commit of the calling component. */
export function usePointerOver(element: HTMLElement | null): boolean {
  const [over, setOver] = useState(false)
  const pointRef = useRef({ x: 0, y: 0 })

  // One set of listeners for both directions, attached whether or not the pointer is over, so a
  // leave that directly follows an enter is still seen. `mouseover` as well as `mousemove`:
  // scrolling under a still pointer fires only the former.
  useEffect(() => {
    if (element === null) return
    const root = document.documentElement
    function onPointer(event: MouseEvent) {
      pointRef.current = { x: event.clientX, y: event.clientY }
      setOver(element?.contains(event.target as Node) ?? false)
    }
    function onLeaveWindow() {
      setOver(false)
    }
    document.addEventListener('mouseover', onPointer, true)
    document.addEventListener('mousemove', onPointer, true)
    root.addEventListener('mouseleave', onLeaveWindow)
    return () => {
      document.removeEventListener('mouseover', onPointer, true)
      document.removeEventListener('mousemove', onPointer, true)
      root.removeEventListener('mouseleave', onLeaveWindow)
    }
  }, [element])

  // No dependency list, because any commit can move the element. It only ever turns `over` off,
  // so it can't loop.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (!over || element === null) return
    const { x, y } = pointRef.current
    if (!element.contains(document.elementFromPoint(x, y))) setOver(false)
  })

  return over
}
