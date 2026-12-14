// True on Evani Remote's phone page (src/renderer/src/remote/): there window.api is the remote adapter
// (remote/remoteApi.ts), which says so. Shared views use it for the few things the phone doesn't do
// (pictures, files, the worker and account pickers on a Prompt engineer card).
export const onPhone = (): boolean => typeof window !== 'undefined' && (window.api as unknown as { isPhone?: boolean } | undefined)?.isPhone === true

// The PC may always act; a phone only when it was paired with send scope (remoteApi.ts phoneMayAct).
export const deviceMayAct = (): boolean => {
  if (!onPhone()) return true
  const may = (window.api as unknown as { phoneMayAct?: () => boolean }).phoneMayAct
  return typeof may === 'function' && may() === true
}
