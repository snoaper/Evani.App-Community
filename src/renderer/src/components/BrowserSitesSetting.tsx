// Settings › Computer & browser › Browser: the websites you let helpers read and use in a
// project's Browser tab (the browser_* tools; src/main/browserSites.ts), each with Remove.
// Pages on this computer never need an OK, so they aren't listed.

import { useEffect, useState } from 'react'
import { api, errorText } from '../util'
import { SettingRow } from './SettingRow'
import '../settings.css'

type Row = { projectId: string; project: string; origin: string; site: string; at: number }

export default function BrowserSitesSetting() {
  const [rows, setRows] = useState<Row[] | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    api
      .browserSitesList()
      .then((r) => live && setRows(r))
      .catch((e) => live && setError(errorText(e)))
    return () => {
      live = false
    }
  }, [])

  const remove = async (r: Row) => {
    setError('')
    try {
      setRows(await api.browserSitesRemove(r.projectId, r.origin))
    } catch (e) {
      setError(errorText(e))
    }
  }

  const list = rows ?? []
  return (
    <SettingRow
      id="browserSites"
      description={
        list.length
          ? 'Helpers can read and use these sites in that project’s Browser tab. Remove one and they ask again next time.'
          : 'None yet. When a helper wants to use a website in the Browser tab, you get a card; choose Allow this site to add it here. Pages on this computer never need asking.'
      }
      stack={list.length > 0}
      labelFor={false}
      applies={null}
    >
      {list.length > 0 && (
        <ul className="desktop-approvals">
          {list.map((r) => (
            <li key={`${r.projectId} ${r.origin}`}>
              <span className="desktop-approval-name" title={r.origin}>
                {r.site}
                <span className="muted small"> · {r.project}</span>
              </span>
              <button type="button" onClick={() => void remove(r)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="error small">{error}</p>}
    </SettingRow>
  )
}
