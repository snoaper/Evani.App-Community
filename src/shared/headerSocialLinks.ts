// The two small icons beside the logo in the window's top bar (components/TitleBar.tsx):
// Evani on YouTube and Evani on Discord. The addresses live here and nowhere else; the bar shows
// only the icons (never the address as text) and an address opens only on the owner's click.
// An empty address means "not known yet": that icon is not shown (never a guessed or generic
// address). Only https addresses ever show.

/** The Evani YouTube channel, given by the owner in chat on 2026-11-28. */
export const YOUTUBE_URL = 'https://www.youtube.com/@Snoaper'
/** The Evani Discord invite, given by the owner in chat on 2026-11-28. */
export const DISCORD_URL = 'https://discord.gg/FScAjCxDJ'

export interface HeaderSocialLink {
  id: 'youtube' | 'discord'
  label: string
  url: string
}

/** The icons to show, in order; an empty or non-https address drops that icon. */
export function headerSocialLinks(youtube: string = YOUTUBE_URL, discord: string = DISCORD_URL): HeaderSocialLink[] {
  const all: HeaderSocialLink[] = [
    { id: 'youtube', label: 'Evani on YouTube', url: youtube.trim() },
    { id: 'discord', label: 'Evani on Discord', url: discord.trim() },
  ]
  return all.filter((l) => /^https:\/\/[^\s]+$/i.test(l.url))
}
