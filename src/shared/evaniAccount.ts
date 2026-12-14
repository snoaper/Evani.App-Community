// The Evani account in Settings (EvaniAccountSettings.tsx): one account for evani.app and
// Evani.App. Pure rules, so tests can check them.

// The Evani server address is a developer setting: shown only in a copy run from its
// source folder (not packaged) or on the PC that builds Evani.App (entitlementCore.ts
// developerSignal). Installed copies for customers never show it; they use the built-in
// address (or EVANI_PLATFORM_URL, for test copies).
export function serverFieldShown(f: { packaged: boolean; ownerPC: boolean }): boolean {
  return f.packaged !== true || f.ownerPC === true
}

// What the account is for, in plain words (the section's list).
export const EVANI_ACCOUNT_GIVES: { title: string; text: string }[] = [
  { title: 'The Evani library', text: 'Download, fork and publish playgrounds and models.' },
  { title: 'Premium', text: 'Premium belongs to your account, on every computer you sign in on.' },
  { title: 'Evani Remote', text: 'Use Evani.App from your phone with your Premium.' },
  { title: 'The Evani website', text: 'The Website tab and evani.app in your browser use the same sign-in.' }
]
