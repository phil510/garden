// The screenshot tool starts a separate Vite server for each capture.
const captureSession: unknown = import.meta.env.DEV
  ? import.meta.env.VITE_GARDEN_SCREENSHOT_SESSION
  : undefined

export const screenshotSessionId =
  typeof captureSession === 'string' && captureSession !== '' ? captureSession : undefined
