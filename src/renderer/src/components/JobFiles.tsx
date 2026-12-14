// The files a job holds, on its row on the Threads tab (Stage 5b, step C6: docs/refactor/stage5b-file-coordination.md
// 9, 12.2). From the shared file record, riding on the activity's job views (ActivityJobs.files, switch files.view on;
// src/main/fileDesk.ts): "Holds login.ts (r9b), api.ts (r4) +2 more", every file with its revision and task in the
// tooltip. Off or shadow nothing rides along and nothing is drawn. One line, shortened with "…" by its own width.

import { jobFilesText, type JobFiles } from '../../../shared/fileDesk'
export { filesOfJobs } from '../../../shared/fileDesk'
import '../jobFiles.css'

export default function JobFilesLine({ files }: { files: JobFiles }) {
  const { line, tip } = jobFilesText(files)
  return (
    <div className="job-files" data-test="job-files" title={tip} onClick={(e) => e.stopPropagation()}>
      <svg className="job-files-icon" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5 7V5.2a3 3 0 0 1 6 0V7 M3.8 7h8.4v6.2H3.8Z" />
      </svg>
      <span className="job-files-text">{line}</span>
    </div>
  )
}
