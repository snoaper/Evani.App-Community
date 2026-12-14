// Starts the deletion of picture copies when a job ends (messagePictures.ts), wired to the app's
// threads. Kept apart so messagePictures.ts stays light for the modules that only save pictures.

import { onActivityChange } from './activity'
import { startPictureKeeper } from './messagePictures'
import { factsFor } from './threadOverview'
import { onThreadReviews } from './threadReview'

export function setupPictureKeeper(): void {
  startPictureKeeper({ facts: factsFor, onActivityChange: (l, label) => onActivityChange((projectId) => l(projectId), label), onThreadReviews })
}
