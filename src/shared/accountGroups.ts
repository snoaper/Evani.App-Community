// Group the project list by the Claude account each project runs on.
// With one account (or none) there is a single group and no header.

export interface GroupAccount {
  id: string
  label: string
  isDefault: boolean
}

export interface AccountGroup<P> {
  account: GroupAccount | null // null: no header is shown
  projects: P[]
}

export function groupByAccount<P extends { accountId?: string; chatAccount?: string }>(projects: P[], accounts: GroupAccount[]): AccountGroup<P>[] {
  if (accounts.length < 2) return [{ account: null, projects }]
  // Default account first, then the others in their own order.
  const fallback = accounts.find((a) => a.isDefault) ?? accounts[0]
  const ordered = [fallback, ...accounts.filter((a) => a !== fallback)]
  const groups = ordered.map((account) => ({ account, projects: [] as P[] }))
  for (const p of projects) {
    const g = groups.find((x) => x.account.id === (p.chatAccount || p.accountId)) ?? groups[0]
    g.projects.push(p)
  }
  return groups.filter((g) => g.projects.length > 0)
}
