export function initGestureZoomGuard(): () => void {
  const preventGesture = (event: Event): void => {
    if (event.cancelable) event.preventDefault()
  }
  const preventWheelZoom = (event: WheelEvent): void => {
    if (event.ctrlKey) preventGesture(event)
  }
  const options = { capture: true, passive: false }
  const gestures = ['gesturestart', 'gesturechange', 'gestureend']

  window.addEventListener('wheel', preventWheelZoom, options)
  for (const type of gestures) window.addEventListener(type, preventGesture, options)

  return () => {
    window.removeEventListener('wheel', preventWheelZoom, options)
    for (const type of gestures) window.removeEventListener(type, preventGesture, options)
  }
}
