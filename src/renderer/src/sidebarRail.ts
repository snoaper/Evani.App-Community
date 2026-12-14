// A local window preference, like sidebarWidth and sidebarLayout. Only the
// exact stored boolean enables the rail; older or damaged values stay expanded.
import { useEffect, useState } from 'react'

const STORAGE_KEY = 'sidebarCollapsed'

export function useSidebarRail() {
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem(STORAGE_KEY) === 'true' } catch { return false }
  })
  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY, String(collapsed)) } catch { /* Still usable without storage. */ }
  }, [collapsed])
  return [collapsed, setCollapsed] as const
}
