// Crash and error reports, and failed updates, are offered in one popup
// (ReportPopup.tsx: "Send this to the Evani team?", sent to support@evani.app
// only when you click Send). It used to be a small card here asking to send
// crash reports to the collector; that is still possible with Settings ›
// General › Send crash reports (src/main/crashReport.ts). App.tsx renders this
// once, so the popup is always there to show what's waiting.

import ReportPopup from './ReportPopup'

export default function CrashReportCard() {
  return <ReportPopup />
}
