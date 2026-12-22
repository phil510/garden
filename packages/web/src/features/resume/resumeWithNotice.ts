import type { ResumeSessionResponse } from '@garden/shared'
import { resumeSession } from '../../api/client'
import { commandFailureMessage, reportCommandFailure } from '../../api/reportCommandFailure'
import { useToastStore } from '../../state/toastStore'

/** Resumes a session and shows what the row or pane can't: that it failed, or that it came back
 *  in a different directory because its own is gone. */
export async function resumeWithNotice(
  id: string,
  resume: (id: string) => Promise<ResumeSessionResponse> = resumeSession,
): Promise<void> {
  const { showToast } = useToastStore.getState()
  try {
    const { cwdFallback } = await resume(id)
    if (cwdFallback === undefined) return
    const { missing, used } = cwdFallback
    showToast(`${missing} no longer exists. Resumed in the main checkout, ${used}.`, 'success')
  } catch (error: unknown) {
    reportCommandFailure(error)
    showToast(commandFailureMessage(error), 'error')
  }
}
