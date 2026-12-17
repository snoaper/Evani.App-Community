import { useEffect, useState, type ComponentType, type ReactNode } from 'react'

// For local views that open on a click. A new Suspense fallback delayed
// these small panels by ~300 ms even when their import was already done.
// Publish the component as soon as it arrives, using the latest props.
// Each module has a single import in flight. Failed loads can be retried
// by the enclosing ErrorGuard without retaining a rejected promise.
export function onDemand<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
  pending: (props: P) => ReactNode = () => <p role="status" className="muted padded" data-tab-loading>Loading tab…</p>
) {
  let loaded: ComponentType<P> | undefined
  let loading: Promise<ComponentType<P>> | undefined
  const get = () => loading ??= load().then(module => (loaded = module.default)).catch(error => {
    loading = undefined
    throw error
  })
  function OnDemand(props: P) {
    const [View, setView] = useState<ComponentType<P> | undefined>(() => loaded)
    const [error, setError] = useState<Error | null>(null)
    useEffect(() => {
      if (View) return
      let active = true
      void get().then(
        component => { if (active) setView(() => component) },
        e => { if (active) setError(e instanceof Error ? e : Error(String(e))) }
      )
      return () => { active = false }
    }, [View])
    if (error) throw error
    return View ? <View {...props} /> : pending(props)
  }
  // Pointer and keyboard intent only load the module. Nothing mounts or
  // subscribes until the owner actually opens the view.
  return Object.assign(OnDemand, { preload() {
    if (!loaded && !loading) void get().catch(() => {})
  } })
}
