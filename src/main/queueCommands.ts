import { getActivity } from './activity'
import { ownerThreadMessage } from './ownerWordIntake'
import { createQueueCommands } from './messageCommandsCore'
import { queue } from './queueControl'
import { findProject } from './store'
import { restoreArchivedThread } from './threadTidy'

export const queueCommands = createQueueCommands({
  queue,
  projectId: id => findProject(id).id,
  restoreIfArchived(project, agent) {
    if (getActivity(project).runs.some(r => r.id === agent && r.archived)) restoreArchivedThread(project, agent)
  },
  ownerMessage: ownerThreadMessage
})
