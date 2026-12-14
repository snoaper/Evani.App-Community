import fs from 'node:fs/promises'
import path from 'node:path'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { app } from 'electron'
import { z } from 'zod'
import { userProjects } from '../shared/assistant'
import { getState } from './store'
import { getActivity, updateExternalRun } from './activity'
import { planWorkspace, workspaceCleanupPreview, workspaceReport } from './workspaceRouter'
import { createWorkspaceJobs, type JobRequest, type RoutedJob } from './workspaceJobCore'
import { writeFileAtomic } from './atomicWriteCore'
import { redactSecrets } from './secretRedact'
import { fileCopyFolderOf, requiredFileCopy } from './fileDeskEntry'
import { createWorkspaceQuestions, workspaceQuestionRequest, type QuestionMode } from './workspaceQuestionCore'
import { resolveOrchestrator } from '../shared/accountOrchestrator'
import { refuseIfShredding } from './shredGate'

const MAX_BODY_BYTES = 192 * 1024
const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)
const request = z.object({
  project: z.string().trim().min(1).max(200), mode: z.enum(['text', 'read', 'write']).default('text'),
  title: z.string().trim().min(1).max(200).default('Terminal job'),
  worker: z.string().min(1).max(100).optional(), model: z.string().min(1).max(120).optional(),
  temporary: z.boolean().optional()
}).strict()
const message = z.discriminatedUnion('op', [
  z.object({ op: z.literal('plan'), request }).strict(),
  z.object({ op: z.literal('run'), request, prompt: z.string().min(1).max(32_000), id }).strict(),
  z.object({ op: z.literal('resume'), id, prompt: z.string().min(1).max(32_000) }).strict(),
  z.object({ op: z.literal('status'), id }).strict(),
  z.object({ op: z.literal('cancel'), id }).strict(),
  z.object({ op: z.literal('report') }).strict(),
  z.object({ op: z.literal('cleanup-preview') }).strict()
])

const safe = (text: string): string => redactSecrets(text).slice(0, 32_000)
const COPY_MODE_REASON = 'The File Desk checkout and acceptance policies must be active before Evani can start a routed writer.'
const files = (profile: string) => ({ info: path.join(profile, 'connection.json'), jobs: path.join(profile, 'jobs.json') })

function projectFor(name: string) {
  const projects = userProjects(getState().projects)
  const exact = projects.find((project) => project.id === name)
  const named = projects.filter((project) => project.name.toLowerCase() === name.toLowerCase())
  const project = exact ?? (named.length === 1 ? named[0] : undefined)
  if (!project?.path) throw Error('Use the ID or unique name of a project registered in Evani.App.')
  return project
}

function runOf(job: RoutedJob) {
  return job.agentId && getActivity(job.project).runs.find((run) => run.id === job.agentId)
}

const questions = createWorkspaceQuestions()

export function askWorkspaceQuestion(projectId: string, requestId: string, mode: QuestionMode, prompt: string) {
  const project = projectFor(projectId)
  if (project.id !== projectId) throw Error('The project is unavailable.')
  refuseIfShredding(project.id)
  const questionId = id.parse(requestId)
  return questions.ask(project.id, questionId, async (signal) => {
    const [{ runModel }, { getProviderModelGroups }] = await Promise.all([import('./runModel'), import('./providerModelSettings')])
    const route = resolveOrchestrator(getState().settings, project, getProviderModelGroups())
    const request = workspaceQuestionRequest(project, mode, prompt, signal, route)
    try {
      return safe(await runModel(request))
    } catch (error) {
      throw Error(safe(error instanceof Error ? error.message : 'The model could not answer.'))
    }
  })
}

export const cancelWorkspaceQuestion = questions.cancel

async function routedJobs(profile: string) {
  const file = files(profile).jobs
  let saved: RoutedJob[] = []
  try {
    const data: unknown = JSON.parse(await fs.readFile(file, 'utf8'))
    if (!Array.isArray(data)) throw Error('The saved workspace router job record is unreadable.')
    saved = data
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
  return createWorkspaceJobs({
    async save(rows) { if (!await writeFileAtomic(file, JSON.stringify(rows))) throw Error('Could not write the Evani runner job record.') },
    safeMessage: safe,
    async start(job, prompt, { signal, claim }) {
      const project = projectFor(job.project)
      refuseIfShredding(project.id)
      if (job.mode !== 'write') {
        const { runModel } = await import('./runModel')
        return runModel(workspaceQuestionRequest(project, job.mode, prompt, signal, undefined, job.model))
      }
      const { workspaceCopiesAvailable } = await import('./fileDesk')
      if (!workspaceCopiesAvailable()) throw Error(COPY_MODE_REASON)
      const { startTabWorker, tabWorkerNames } = await import('./workerAccount')
      const worker = job.worker ?? tabWorkerNames(project)[0]
      if (!worker) throw Error('This project has no worker configured for write jobs.')
      signal.throwIfAborted()
      const result = await startTabWorker(project, { tabId: 'evani-runner', plain: true, worker, title: job.title, prompt, model: job.model, requireWorkspace: true, signal, claim })
      if (!result.ok) throw Error(result.error)
    },
    observe(job) {
      const run = runOf(job)
      if (!run) return undefined
      if (!run.endedAt) return { state: job.state === 'stopping' ? 'stopping' : 'running' }
      const state = run.end?.kind === 'failed' ? 'failed' : run.end?.kind === 'stopped' ? 'cancelled' : 'succeeded'
      return { state, endedAt: run.endedAt, ...(run.summary ? { result: safe(run.summary) } : {}) }
    },
    async cancel(job) {
      if (!job.agentId) return
      const { stopJob } = await import('./stopWork')
      await stopJob(job.project, job.agentId)
    },
    async checkResume(job) {
      const run = runOf(job)
      if (!run || !job.agentId) throw Error('The original worker session is unavailable.')
      if (/^Gemini\b/i.test(run.model ?? '')) throw Error('Gemini continuation requires its ACP session adapter. Use Evani.App to inspect the existing thread.')
      refuseIfShredding(job.project)
      const project = projectFor(job.project)
      if (project.id !== job.project || !(await import('./fileDesk')).workspaceCopiesAvailable()) throw Error(COPY_MODE_REASON)
      const engine = run.codexThreadId ? 'codex' : undefined
      const folder = fileCopyFolderOf(job.project, job.agentId, engine)
      if (!folder || !(await fs.lstat(folder).catch(() => undefined))?.isDirectory()) throw Error('The original workspace is no longer available. Restore it before resuming the writer.')
      const copy = await requiredFileCopy(project, job.agentId, engine, run.routedCheckout)
      if (!copy || 'inPlace' in copy || copy.folder !== folder || copy.made) throw Error('Evani could not confirm the original working copy and branch.')
      if (!run.routedCheckout) updateExternalRun(job.project, job.agentId, { routedCheckout: { folder, branch: copy.branch } })
    },
    async resume(job, prompt, current) {
      if (!job.agentId) throw Error('The original worker session is unavailable.')
      const { deliverDirectThread } = await import('./threadDirect')
      const result = await deliverDirectThread(job.project, job.agentId, [{ id: randomUUID(), agentId: job.agentId, text: prompt, mode: 'queue', state: 'queued', createdAt: Date.now() }], current)
      if (result?.state !== 'sent') throw Error('The worker has not confirmed delivery. Check its thread in Evani.App.')
    }
  }, saved)
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length
    if (bytes > MAX_BODY_BYTES) throw Error('The terminal request is too large.')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export async function startWorkspaceCli() {
  const profile = path.join(app.getPath('userData'), 'workspace-runner')
  await fs.mkdir(profile, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') await fs.chmod(profile, 0o700)
  const jobs = await routedJobs(profile)
  const token = randomBytes(32).toString('hex')
  const expected = Buffer.from(`Bearer ${token}`)
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 30_000 }, async (req, res) => {
    res.setHeader('content-type', 'application/json')
    res.setHeader('cache-control', 'no-store')
    const auth = Buffer.from(req.headers.authorization ?? '')
    if (req.method !== 'POST' || req.url !== '/v1' || req.headers.origin || auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      res.writeHead(403).end(JSON.stringify({ error: 'The Evani runner requires its local connection file.' }))
      return
    }
    try {
      const input = message.parse(await readBody(req))
      let output: unknown
      switch (input.op) {
        case 'plan': {
          if (input.request.temporary && input.request.mode === 'write') throw Error('Temporary sessions can only read or answer questions.')
          const project = projectFor(input.request.project)
          // A plan can display the last scan without walking every project before checking this checkout.
          const storage = input.request.mode === 'write' ? await workspaceReport(false) : undefined
          const canAllocate = storage && (await import('./fileDesk')).workspaceCopiesAvailable()
          output = {
            ...input.request, project: project.id, checkout: !!storage,
            routing: project.geminiWorkers?.on && storage ? 'Project Gemini worker policy' : 'Project model and account policy',
            ...(storage ? { budgetBytes: storage.budgetBytes, measuredBytes: storage.measuredBytes, inventoryComplete: storage.complete,
              measuredCheckoutBytes: storage.measuredCheckoutBytes, measuredBuildBytes: storage.measuredBuildBytes,
              admission: canAllocate ? await planWorkspace(project.path) : { ok: false, reason: COPY_MODE_REASON } } : {})
          }
          break
        }
        case 'run': {
          const project = projectFor(input.request.project)
          const job: JobRequest = { ...input.request, project: project.id }
          output = await jobs.submit(job, input.prompt, input.id)
          break
        }
        case 'status': output = jobs.status(input.id); break
        case 'resume': output = await jobs.resume(input.id, input.prompt); break
        case 'cancel': output = await jobs.cancel(input.id); break
        case 'report': output = await workspaceReport(); break
        case 'cleanup-preview': output = await workspaceCleanupPreview(); break
      }
      res.end(JSON.stringify(output))
    } catch (e) {
      if (!res.destroyed) res.writeHead(400).end(JSON.stringify({ error: safe(e instanceof Error ? e.message : 'The runner request failed.') }))
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve() })
  })
  server.unref()
  const address = server.address()
  try {
    if (!address || typeof address === 'string') throw Error('The local runner address is unavailable.')
    if (!await writeFileAtomic(files(profile).info, JSON.stringify({ port: address.port, token, pid: process.pid }))) throw Error('Could not publish the local Evani runner connection.')
    if (process.platform !== 'win32') await fs.chmod(files(profile).info, 0o600)
  } catch (e) { server.close(); throw e }
  server.on('error', () => server.close())
  app.once('will-quit', () => server.close())
}
