import type { ChangelogRelease } from './changelogData'

/** The upstream code a fork release is built on: upstream's last release and the commit merged. */
export type UpstreamBase = {
  version: string
  commit: string
}

export type ForkRelease = ChangelogRelease & {
  upstream: UpstreamBase
}

/** Onetho's own releases, curated by hand, newest first. Upstream's list in `changelogData.ts` stays
 * as upstream keeps it; `npm run release` checks this one. Release candidates (X.Y.Z-rcNN) are not
 * listed: they show the notes of X.Y.Z. */
export const FORK_RELEASES: ForkRelease[] = [
  {
    version: '0.1.0',
    date: '2026-12-30',
    upstream: { version: '1.7.7', commit: '836e8f5' },
    noteKeys: [
      'whatsNew.fork.v010.note1',
      'whatsNew.fork.v010.note2',
      'whatsNew.fork.v010.note3',
      'whatsNew.fork.v010.note4',
      'whatsNew.fork.v010.note5',
      'whatsNew.fork.v010.note6',
      'whatsNew.fork.v010.note7',
      'whatsNew.fork.v010.note8',
      'whatsNew.fork.v010.note9',
      'whatsNew.fork.v010.note10',
      'whatsNew.fork.v010.note11',
      'whatsNew.fork.v010.note12',
      'whatsNew.fork.v010.note13',
      'whatsNew.fork.v010.note14',
      'whatsNew.fork.v010.note15',
      'whatsNew.fork.v010.note16',
      'whatsNew.fork.v010.note17',
      'whatsNew.fork.v010.note18',
      'whatsNew.fork.v010.note19',
      'whatsNew.fork.v010.note20',
      'whatsNew.fork.v010.note21',
      'whatsNew.fork.v010.note22',
      'whatsNew.fork.v010.note23',
      'whatsNew.fork.v010.note24',
      'whatsNew.fork.v010.note25',
      'whatsNew.fork.v010.note26',
      'whatsNew.fork.v010.note27',
      'whatsNew.fork.v010.note28',
      'whatsNew.fork.v010.note29',
      'whatsNew.fork.v010.note30',
      'whatsNew.fork.v010.note31',
      'whatsNew.fork.v010.note32',
      'whatsNew.fork.v010.note33',
      'whatsNew.fork.v010.note34',
      'whatsNew.fork.v010.note35',
      'whatsNew.fork.v010.note36',
      'whatsNew.fork.v010.note37',
      'whatsNew.fork.v010.note38',
      'whatsNew.fork.v010.note39',
      'whatsNew.fork.v010.note40',
      'whatsNew.fork.v010.note41',
      'whatsNew.fork.v010.note42',
      'whatsNew.fork.v010.note43',
      'whatsNew.fork.v010.note44',
      'whatsNew.fork.v010.note45',
      'whatsNew.fork.v010.note46',
      'whatsNew.fork.v010.note47',
      'whatsNew.fork.v010.note48',
      'whatsNew.fork.v010.note49',
      'whatsNew.fork.v010.note50',
      'whatsNew.fork.v010.note51',
      'whatsNew.fork.v010.note52',
      'whatsNew.fork.v010.note53',
      'whatsNew.fork.v010.note54',
    ],
  },
]
