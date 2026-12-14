// The report of one compulsory tab check (Settings › Tabs): the overall result in plain words, the
// summary, what the pattern checks and both AI reviews found (file, line and the quoted text), the
// access the tab asks for, the runtime test line and which AI checked it. Shown before every confirm,
// share and gallery AI check. Text from the package is shown as text only, never as markup.
import type { TabReviewReport } from '../../../shared/customTabSharing'
import { REVIEW_LEVEL_WORDS, RUNTIME_WORDS } from '../../../shared/customTabSharing'
import type { AiFinding, StaticFinding } from '../../../shared/tabGallery'

const SEVERITY_WORDS = { block: 'Blocks it', warn: 'Warning', info: 'Note' } as const
const PROVIDER_WORDS = { claude: 'Claude', openai: 'OpenAI' } as const

type Finding = (StaticFinding | AiFinding) & { from: 'pattern' | 'ai' }
const where = (f: { path: string; line: number }) => (f.path ? `${f.path}${f.line > 0 ? `:${f.line}` : ''}` : 'The whole tab')

// The warnings an "Install anyway" accepts (pattern checks and AI reviews).
export const warningsOf = (r: TabReviewReport): Finding[] => [
  ...r.outcome.static.map((f) => ({ ...f, from: 'pattern' as const })),
  ...r.outcome.ai.map((f) => ({ ...f, from: 'ai' as const }))
].filter((f) => f.severity === 'warn')

function FindingList({ title, list }: { title: string; list: Finding[] }) {
  if (!list.length) return null
  return <div className="tab-report-findings">
    <p className="small"><strong>{title}</strong></p>
    <ul>
      {list.map((f, i) => <li key={i} className={`tab-report-finding tab-report-sev-${f.severity}`}>
        <span className="tab-report-sev">{SEVERITY_WORDS[f.severity]}</span>
        <span className="tab-report-where">{where(f)}</span>
        <span className="tab-report-why">{f.why}</span>
        {f.quote && <code className="tab-report-quote">{f.quote}</code>}
        {'evidence' in f && f.evidence === 'not-found' && <span className="muted small">The AI quoted text that isn’t in that file.</span>}
      </li>)}
    </ul>
  </div>
}

export default function TabCheckReport({ report }: { report: TabReviewReport }) {
  const o = report.outcome
  const tools = report.permissions.tools
  const network = report.permissions.network
  return <div className={`tab-report tab-report-${o.level}`} data-test="tab-check-report" data-level={o.level}>
    <p className="tab-report-level"><strong>{REVIEW_LEVEL_WORDS[o.level]}</strong>{report.version ? <span className="muted small"> · version {report.version}</span> : null}</p>
    {o.summary && <p className="small">{o.summary}</p>}
    {o.level === 'failed' && o.failedReason && <p className="small">{o.failedReason}</p>}
    <FindingList title="Pattern checks" list={o.static.map((f) => ({ ...f, from: 'pattern' as const }))} />
    <FindingList title="AI reviews" list={o.ai.map((f) => ({ ...f, from: 'ai' as const }))} />
    {!o.static.length && !o.ai.length && o.level !== 'failed' && <p className="muted small">Nothing unsafe was found.</p>}
    <div className="tab-report-facts small">
      <p><strong>It can use:</strong> {tools.length ? tools.map((t) => t.words).join('; ') : 'no Evani tools'}.</p>
      <p><strong>It can reach:</strong> {network.length ? network.join(', ') : 'no websites'}.</p>
      <p>{RUNTIME_WORDS[report.runtime]}</p>
      <p className="muted">{report.provider ? `Checked twice by ${PROVIDER_WORDS[report.provider]} on your own AI account.` : o.aiLevels.length ? 'Checked by the AI on your own account.' : 'The AI reviews didn’t run.'}</p>
    </div>
  </div>
}
