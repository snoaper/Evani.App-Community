// Evani.Link's picture lane: the thread the watched PC's pictures go through (liveLink.ts starts it as a worker thread
// from this file, built next to main's own as linkLane.js: electron.vite.config.ts). Its logic is in linkLaneCore.ts
// (runLane): the picture stream from this PC's agent, Evani.Live's picture pipes and the view's page servers. No
// Electron here.

import { parentPort } from 'node:worker_threads'
import { runLane } from './linkLaneCore'

if (parentPort) runLane(parentPort)
