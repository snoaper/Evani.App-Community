import { isAssistant } from './assistant'
import type { Project, Settings } from './types'

export const directWorkOn = (settings: Pick<Settings, 'directProjectWork'>): boolean =>
  settings.directProjectWork === undefined || settings.directProjectWork === true

export const directProject = (project: Project, settings: Settings): boolean =>
  directWorkOn(settings) && !project.quickChat && !isAssistant(project) && !project.shredding && !project.shredStopped
