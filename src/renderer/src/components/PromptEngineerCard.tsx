// A "Prompt engineer" card: what the Vibe prompt engineer made of a message
// before it goes to the orchestrator (see src/main/promptEngineer.ts). It
// restates what you asked, shows the engineering brief (editable), the
// assumptions it made (tick or cross each) and a few questions (pick an option
// or type an answer), and an "Additional info" box for anything else. Ask
// again revises the brief with all of that; Confirm & start sends your words
// plus all of it.

import { useEffect, useRef, useState } from 'react'
import type { Project } from '../../../shared/types'
import { addChips, type FileChip } from '../../../shared/dropFiles'
import { toDropped } from '../useFileDrop'
import { useImageAttach } from '../useImageAttach'
import { AttachError, ImagePickButton, ImageThumbs } from './ImageAttach'
import {
  answersChanged,
  briefToText,
  engineerCostLine as costLine,
  runLabel,
  suggestedWorker,
  usageWorkerChoice,
  WORKER_AUTO,
  type EngineerAnswers,
  type EngineerCard as Card
} from '../../../shared/promptEngineer'
import { userRoster, workerByName, workerLabel, workerPolicyOf, workerRunOf } from '../../../shared/workers'
import { claudeCapacityText } from '../../../shared/claudeUsage'
import { modelReadingIn, usable, type AccountReading } from '../../../shared/accountPolicy'
import { researchDefault, researchFirstOf } from '../../../shared/research'
import { CONCEPT_LABEL, CONCEPT_TOOLTIP, conceptReviewOf } from '../../../shared/conceptReview'
import { FIVE_WHYS_LABEL, FIVE_WHYS_TOOLTIP, fiveWhysOf } from '../../../shared/fiveWhys'
import { TMS_LABEL, TMS_TOOLTIP, tmsSkillOf } from '../../../shared/tmsSkill'
import { EGM_LABEL, EGM_TOOLTIP, egmOf } from '../../../shared/egm'
import { qqSuggested, qqTooltip } from '../../../shared/qqLoop'
import { cleanReviewerPick, qqAutoVisualPick, qqVisualWork, type QQBuilderIdentity, type QQReviewSettings } from '../../../shared/qqReviewKinds'
import { QQ_MODE_CHOICES, qqModeOf } from '../../../shared/qqMode'
import { QQ_LABEL } from '../../../shared/bible/names'
import { sideSessionProvider } from '../../../shared/ownModel'
import { QQCardGivesUp, QQCardPicker, qqCardPickFrom, useQQReviewerChoices } from './QQReviewPickers'
import { stripMentionNote } from '../../../shared/mentions'
import { JOB_CEO_TAG_TITLE } from '../../../shared/ceoMode'
import { api, errorText } from '../util'
import { cancelCardPins } from '../pinStore'
import { onPhone } from '../onPhone'
import { watchPhoneTyping } from '../../../shared/phoneTyping'
import { projectAccount, useAutomaticAccounts } from '../accountStore'
import { recommendedAccount } from '../../../shared/workerAccount'
import { useAiAccounts } from '../aiAccountStore'
import { useModelProviders } from '../modelProviderStore'
import { allowedModelEffort } from '../../../shared/modelToggles'
import { codexModelOptionName } from '../../../shared/providers'
import { cardAccountAnswer, cardAccountChoices, cardAccountEntry, cardAccountLabel, cardCodexModel, projectAccountChoices, workerModelChoices } from '../../../shared/projectAccounts'
import type { AccountUsage } from '../../../shared/types'
import { dismissSavedNote, emptyAnswers, forgetDraft, getDraft, hasDraft, noteSavedToNextSteps, setDraft, useSavedNote } from '../promptEngineerStore'
import { SAVED_NOTE } from '../../../shared/savedPlan'
import { ENGINEER_ATTEMPTS } from '../../../shared/promptEngineerGate'
import { isPendingCard } from '../../../shared/pendingEngineerCard'
import { headlineOf, questionsBadge, questionsToAnswer, startLabel } from '../../../shared/promptEngineerView'
import '../promptEngineer.css'
import '../ask.css' // the "Recommended" mark
import Dictate from './Dictate'
import PhoneHelperSettings from './PhoneHelperSettings'

// Measured limits for the card, refreshed at the meter's cadence and on focus.
// The main usage gate shares reads and enforces its existing request budget.
function useAccountsUsage(wanted: boolean): AccountUsage[] {
  const [usage, setUsage] = useState<AccountUsage[]>([])
  useEffect(() => {
    if (!wanted) return
    let live = true
    const load = () => api.getAccountsUsage()
      .then((u) => { if (live) setUsage(u) })
      .catch(() => { if (live) setUsage((old) => old.map((u) => ({ ...u, claudeUsage: { ...u.claudeUsage, limits: u.claudeUsage?.limits ?? [], stale: true } }))) })
    void load()
    const timer = setInterval(load, 2 * 60_000)
    window.addEventListener('focus', load)
    return () => {
      live = false
      clearInterval(timer)
      window.removeEventListener('focus', load)
    }
  }, [wanted])
  return usage
}

function usageText(usage: AccountUsage[], id: string, model?: string): string {
  // A Claude API-key account: no plan limits, money per use (only ever used when you pick it).
  if (usage.find((u) => u.accountId === id)?.paidKey) return ' · API key, pay per use'
  return ` · ${claudeCapacityText(usage.find((u) => u.accountId === id)?.claudeUsage, model, Date.now(), true)}`
}

// One assumption as a pre-filled, editable box that grows with its text (long wording wraps, never cut off).
function AssumptionBox({ value, label, onChange }: { value: string; label: string; onChange: (text: string) => void }) {
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const el = box.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [value])
  return (
    <Dictate>
      <textarea ref={box} className="pe-assumption-text" rows={1} aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} />
    </Dictate>
  )
}

interface Props {
  editStatus?: import('../../../shared/sentMessageEdits').SentMessageView
  project: Project
  // QQ review's two kinds as Settings has them, and its rounds (src/shared/qqReviewKinds.ts).
  reviewSettings?: QQReviewSettings
  reviewRounds?: number
  // "Detailed object building (TMS)" can be ticked here: the project's Evani.dev tab is shown (tmsSkill.ts tmsAvailableIn). Unset: yes.
  tmsAvailable?: boolean
  card: Card
  onError: (text: string) => void
  onRestore: (text: string) => void // Cancel: put your words back in the message box
}

export default function PromptEngineerCard({ project, card, onError, onRestore, editStatus, reviewSettings, reviewRounds, tmsAvailable }: Props) {
  // On the phone (Evani Remote) the card is the same, without pictures, files and the worker and account pickers
  // (hidden by phone.css; the PC would drop them too, remoteApiCore.ts cleanEngineerAnswers).
  const phone = onPhone()
  // The phone's own "Helper settings" (src/shared/phoneHelper.ts): what the PC says this brief may offer. An older PC sends none.
  const helper = phone ? card.phoneHelper : undefined
  // Answers belong to one round: a new round asks new questions.
  const key = `${card.id}:${card.round}`
  // Shown at once while the main process takes the message (shared/pendingEngineerCard.ts): nothing on it works yet and
  // nothing is kept for it; its real card takes its place a moment later.
  const pending = isPendingCard(card)
  // A new round starts with what you put in "Additional info" last time.
  // ... and the worker you picked, if you did.
  const seed = (): EngineerAnswers => (hasDraft(key) ? getDraft(key) : card.editAnswers ? { ...card.editAnswers } : { ...emptyAnswers(), extra: card.previous?.extra, files: card.previous?.files, worker: card.previous?.worker, account: card.previous?.account, codexModel: card.previous?.codexModel, codexEffort: card.previous?.codexEffort, ...(typeof card.previous?.qqloop === 'boolean' ? { qqloop: card.previous.qqloop } : {}), ...(card.previous?.qqMode ? { qqMode: card.previous.qqMode } : {}), ...(typeof card.previous?.visualReview === 'boolean' ? { visualReview: card.previous.visualReview } : {}), ...(card.previous?.visualReviewer ? { visualReviewer: card.previous.visualReviewer } : {}), ...(card.previous?.codeReviewer ? { codeReviewer: card.previous.codeReviewer } : {}), ...(typeof card.previous?.fiveWhys === 'boolean' ? { fiveWhys: card.previous.fiveWhys } : {}), ...(typeof card.previous?.tms === 'boolean' ? { tms: card.previous.tms } : {}) })
  const [answers, setAnswers] = useState<EngineerAnswers>(seed)
  const [busy, setBusy] = useState(false)
  const pendingAction = useRef(false)
  // One scrolling view (no tabs): the jump row scrolls the body to a section; "More" holds the less common buttons.
  const cardRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [moreOpen, setMoreOpen] = useState(false)
  // On a phone with the keyboard up, typing in the card lets the blue header scroll away (shared/phoneTyping.ts).
  useEffect(() => (phone && cardRef.current ? watchPhoneTyping(cardRef.current) : undefined), [phone])
  useEffect(() => {
    if (!moreOpen) return
    const away = (e: MouseEvent) => {
      if (!(e.target instanceof Node) || !cardRef.current?.querySelector('.pe-more')?.contains(e.target)) setMoreOpen(false)
    }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [moreOpen])
  const expired = !!card.editOf && editStatus?.eligible === false
  useEffect(() => { const initial = seed(); setAnswers(initial); if (!pending) setDraft(key, initial) }, [key])
  const update = (next: EngineerAnswers) => {
    setAnswers(next)
    setDraft(key, card.editOf ? { ...next, images: attach.payload() } : next)
  }

  // Pictures pasted, dropped or picked on the card (useImageAttach.ts) go with Confirm & start.
  // Other files dropped on it become chips, passed on by their path.
  const attach = useImageAttach({
    initial: getDraft(key).images?.map((i, n) => ({ ...i, name: `picture ${n + 1}`, url: `data:${i.mediaType};base64,${i.data}` })),
    onOther: (files) => {
      const chips: FileChip[] = []
      for (const d of toDropped(files)) {
        if (!d.path) {
          onError('Evani.App couldn’t read where one of those files is, so it wasn’t added.')
          continue
        }
        chips.push({ path: d.path, name: d.name })
      }
      setAnswers((cur) => {
        const next = { ...cur, files: addChips(cur.files, chips).slice(0, 10) }
        setDraft(key, card.editOf ? { ...next, images: attach.payload() } : next)
        return next
      })
      return true
    }
  })
  const drop = attach.drop
  useEffect(() => {
    if (card.editOf) setDraft(key, { ...getDraft(key), images: attach.payload() })
  }, [key, attach.images])

  const result = card.result
  const generated = result ? briefToText(result.brief) : ''
  const brief = answers.brief ?? generated
  // The worker: the engineer's suggestion (within the project's Worker models) unless you pick another.
  const roster = userRoster(workerPolicyOf(project))
  // "Research first" (src/shared/research.ts): on for new features and effects, off for fixes; yours to flip.
  const researchInput = result
    ? { original: card.original, title: result.brief.title, goal: result.brief.goal, size: result.size, intent: result.intent, decision: result.research }
    : undefined
  const research = researchInput ? researchFirstOf(answers, researchInput) : false // yours, else the engineer's call and your tick or cross on its assumption
  const researchSuggested = researchInput ? researchDefault(researchInput) : false
  // One QQloop tick (QQ-13). It starts empty on each new card, except for a significant visual result (QQ-09,
  // qqVisualWork: the engineer's own call, else the words; menus, dialogs and unclear work stay empty) when someone can
  // look at its pictures, as the retired Visual review tick did; yours to change. Its checks (code, visual or both) are
  // agreed with the helper unless you choose them here. Visual review isn't offered on the phone or on a project running
  // on a model of the user's own.
  const qqInput = result ? { original: card.original, title: result.brief.title, goal: result.brief.goal, intent: result.intent, visualCheck: result.visualCheck } : undefined
  const qqSuggestedHere = qqInput ? qqSuggested(qqInput) : false
  const reviewChoices = useQQReviewerChoices()
  const visualOffered = !phone && !sideSessionProvider(project, project.accountPin ?? '') && (!result?.intent || result.intent === 'work')
  const visualWorkHere = qqInput ? qqVisualWork(qqInput) : false
  const codePick = answers.codeReviewer === 'auto' ? undefined : cleanReviewerPick(answers.codeReviewer) ?? reviewSettings?.code
  const roundsLeft = card.maxRounds - card.round
  // The usage account (src/shared/workerAccount.ts): the one the job would start on anyway (the pin,
  // else automatic) is recommended; another one you pick binds its workers to that account.
  // Every account, Claude and OpenAI (src/shared/projectAccounts.ts): OpenAI ones run workers only.
  const allAccounts = useAiAccounts()
  const accounts = allAccounts.flatMap((a) => a.provider === 'claude' ? [a.account] : [])
  const openai = allAccounts.flatMap((a) => a.provider === 'openai' ? [a.account] : [])
  const custom = useModelProviders()
  const accountChoices = projectAccountChoices(project, projectAccount(accounts, project)?.id, accounts, openai, custom)
  const usage = useAccountsUsage(!!result)
  const recommended = accountChoices.find(c => c.workers)?.id || accountChoices.find(c => c.chat)?.id || recommendedAccount({ pin: project.accountPin, assigned: projectAccount(accounts, project)?.id, accounts }).account
  // What the dropdown lists: the same entries as "Run this project on" (shared/projectAccounts.ts):
  // in Automatic one per provider ("Claude (3 accounts)") plus each Evani Cloud model, a kept
  // account in its provider's place. The checks below still read the real account a bundle stands for.
  const automatic = useAutomaticAccounts()
  const accountList = cardAccountChoices(accountChoices, { automatic, openai, current: projectAccount(accounts, project)?.id, pin: project.accountPin })
  const recommendedEntry = cardAccountEntry(accountList, recommended, accountChoices)?.id
  // An account saved from an earlier Manual round that now falls under the recommended bundle
  // counts as left alone: no pin, the job uses the Automatic rotation.
  const accountAnswer = automatic && cardAccountEntry(accountList, answers.account, accountChoices)?.id === recommendedEntry ? undefined : answers.account
  const pickedChoice = accountChoices.find((c) => c.id === accountAnswer && (c.usable || c.id === recommended)) ?? accountChoices.find(c => c.id === recommended)
  const pickedAccount = pickedChoice ? pickedChoice.id : recommended
  const pickedEntry = cardAccountEntry(accountList, pickedAccount, accountChoices)?.id ?? recommendedEntry
  const reading = (id: string): AccountReading => usage.find((u) => u.accountId === id)?.paidKey
    ? { id, label: accounts.find((a) => a.id === id)?.label, status: accounts.find((a) => a.id === id)?.status ?? 'unknown', paidKey: true, now: Date.now() }
    : ({ id, label: accounts.find((a) => a.id === id)?.label, status: accounts.find((a) => a.id === id)?.status ?? 'unknown', claudeUsage: usage.find((u) => u.accountId === id)?.claudeUsage ?? { limits: [], stale: true }, now: Date.now() })
  // Each model is judged on the account that would run it (accountPolicy.ts modelReadingIn): left as
  // recommended, the bundle moves a model whose own limit is used up here (Fable's week) to an account with room.
  const claudeReadings = accounts.map((a) => ({ ...reading(a.id), isDefault: a.isDefault }))
  const readingFor = (model: string): AccountReading => modelReadingIn(reading(pickedAccount), claudeReadings, model, { chosen: pickedAccount !== recommended, now: Date.now() })
  const { suggested, choice } = result ? usageWorkerChoice(answers, result, roster, readingFor) : {}
  const picked = answers.worker === WORKER_AUTO || !choice ? WORKER_AUTO : choice.name
  const shownWorker = workerByName(choice?.name ?? suggested?.name)
  const shownModel = shownWorker ? workerRunOf(shownWorker).model : undefined
  const accountModel = shownModel || (result ? workerRunOf(suggestedWorker(result, roster)).model : undefined)
  const shown = shownWorker ? card.estimates?.[shownWorker.name] : undefined
  const estimate = shown ?? (card.estimate !== undefined ? { estimate: card.estimate, note: card.estimateNote ?? '' } : undefined)
  const recommendedHere = accountChoices.find((c) => c.id === recommended)?.provider === 'claude' && !!shownModel && usable(modelReadingIn(reading(recommended), claudeReadings, shownModel, { now: Date.now() }), shownModel)
  // An OpenAI account picked: the worker choice becomes the models that account's Codex offers.
  const pickedOpenAi = pickedChoice?.provider === 'openai' ? openai.find((a) => a.id === pickedChoice.id) : undefined
  const pickedCustom = pickedChoice?.provider === 'custom' ? pickedChoice : undefined
  const codexChoices = workerModelChoices(pickedOpenAi)
  const codexPicked = pickedOpenAi ? cardCodexModel(pickedOpenAi, answers.codexModel, project.workerModel) : undefined
  const codexModel = codexChoices.find((m) => m.id === codexPicked)
  // An untouched choice stays automatic. In particular a single enabled level must
  // still be possible to select. Never show a level that won't be sent on Confirm.
  const codexEffort = answers.codexModel === codexPicked ? answers.codexEffort : undefined
  const staleEffort = !!codexEffort && !codexModel?.efforts?.includes(codexEffort)
  // Main rechecks a stale level against the actual account before starting work.
  const runAnswers = {
    ...answers, account: accountAnswer,
    codexModel: answers.codexModel === codexPicked ? codexPicked : undefined,
    codexEffort
  }
  const unusableOpenAi = accountList.filter((c) => c.provider === 'openai' && !c.usable)
  // Who builds it, as far as the card knows: "second" means different from this (checked again every round).
  const reviewBuilder: QQBuilderIdentity = pickedOpenAi
    ? { engine: 'codex', account: pickedAccount, ...(codexPicked ? { model: codexPicked } : {}) }
    : { engine: 'claude', account: pickedAccount, ...(picked !== WORKER_AUTO && shownModel ? { model: shownModel } : {}) }
  // Visual review's reviewer: the card's pick, else Settings', else Automatic (another of your Claude models or accounts).
  const visualChosen = answers.visualReviewer === 'auto' ? undefined : cleanReviewerPick(answers.visualReviewer) ?? reviewSettings?.visual
  const visualAuto = visualOffered && !visualChosen ? qqAutoVisualPick(reviewChoices, reviewBuilder) : undefined
  const qqWork = !!result && (!result.intent || result.intent === 'work')
  const qqloop = qqWork && (typeof answers.qqloop === 'boolean' ? answers.qqloop : helper ? helper.qqloop : visualOffered && visualWorkHere && !!(visualChosen || visualAuto))
  const qqMode = qqloop && (visualOffered || helper?.visualOffered) ? qqModeOf(answers.qqMode) : undefined
  const codeCheck = qqloop && qqMode !== 'visual'
  const visualReview = qqloop && visualOffered && qqMode !== 'code'
  const changed = !!result && answersChanged(answers, { ...emptyAnswers(), extra: card.previous?.extra, files: card.previous?.files }, generated)
  const cost = costLine(card.costs)
  // What wrote the brief: the last call's reported model and its effort (calls
  // from before the effort was kept all ran at low). While a call runs, or after
  // one failed, what Settings said when it started.
  const last = card.state === 'ready' ? card.costs[card.costs.length - 1] : undefined
  const run = last ? runLabel(last.model, last.effort) : runLabel(card.model, card.effort)

  const act = async (fn: () => Promise<unknown>, done = true) => {
    if (pendingAction.current) return
    pendingAction.current = true
    setBusy(true)
    try {
      await fn()
      if (done) {
        for (let r = 0; r <= card.maxRounds; r++) forgetDraft(`${card.id}:${r}`)
      }
    } catch (e) {
      onError(errorText(e))
    } finally {
      pendingAction.current = false
      setBusy(false)
    }
  }

  const confirm = () =>
    attach.adding ? onError('Still adding your pictures; confirm again in a moment.') : act(() => api.engineerConfirm(project.id, card.id, { ...runAnswers, brief, images: attach.payload(), ...(result ? { qqloop, qqMode: qqMode ?? '', visualReview: undefined } : {}) }))
  // "Add to next steps": the finished brief and your answers are kept as a Next steps entry; nothing is sent.
  const saveForLater = () =>
    attach.adding
      ? onError('Still adding your pictures; save again in a moment.')
      : act(async () => {
          const saved = await api.engineerSaveForLater(project.id, card.id, { ...runAnswers, brief, images: attach.payload() })
          noteSavedToNextSteps(project.id, saved.title)
        })
  const askAgain = () => act(() => api.engineerAskAgain(project.id, card.id, { ...runAnswers, brief: answers.brief }), false)
  const original = () => act(() => api.engineerSendOriginal(project.id, card.id))
  const cancel = () =>
    act(async () => {
      // Pins that went with these words come back, and their text leaves the restored words (pinStore.ts).
      const text = await cancelCardPins(project.id, card.id, () => api.engineerCancel(project.id, card.id))
      if (text) onRestore(text)
    })

  const setAnswer = (id: string, change: { option?: string; text?: string }) =>
    update({ ...answers, answers: { ...answers.answers, [id]: { ...answers.answers[id], ...change } } })
  const setAssumption = (i: number, value: boolean) => {
    const next = { ...answers.assumptions }
    if (next[i] === value) delete next[i]
    else next[i] = value
    update({ ...answers, assumptions: next })
  }

  // ---- The one-view layout (owner's concept 4, no tabs): a blue header with the request, a jump row, one scrolling body
  // (Questions, My assumptions, I'll decide, How it runs, Details) and a footer that stays in reach. ----
  const settled = !!result && card.state !== 'thinking'
  const questions = result?.questions ?? []
  const questionsLeft = questionsToAnswer(questions, answers.answers)
  const assumptionCount = result?.assumptions.length ?? 0
  const decisions = result?.choices?.length ?? 0
  const showRuns = settled && !phone
  const showHelper = settled && !!helper
  const headline = headlineOf(result?.brief.title, stripMentionNote(card.original).trim())
  const startText = startLabel(result?.brief.title, !!card.editOf)
  const startDisabled = busy || expired || card.state !== 'ready'
  const askAgainTitle =
    roundsLeft <= 0
      ? 'No more rounds: edit the brief by hand, then confirm'
      : changed
        ? `Revise the brief with your answers (${roundsLeft} more ${roundsLeft === 1 ? 'round' : 'rounds'})`
        : 'Answer a question, cross an assumption, edit the brief or add info first'
  const askAgainOff = busy || expired || card.state !== 'ready' || roundsLeft <= 0 || !changed
  const closeMore = () => setMoreOpen(false)
  const jump = (section: string) => {
    const root = cardRef.current
    const body = bodyRef.current
    const target = root?.querySelector<HTMLElement>(`[data-sec="${section}"]`)
    if (!root || !body || !target) return
    if (target instanceof HTMLDetailsElement) target.open = true
    // While typing on a phone the whole card scrolls (shared/phoneTyping.ts), under its jump row when that is pinned.
    const typing = root.dataset.typing !== undefined
    const scroller = typing ? root : body
    const jumpRow = root.querySelector<HTMLElement>('.pe-jump')
    const pinned = typing && jumpRow && getComputedStyle(jumpRow).position === 'sticky' ? jumpRow.offsetHeight : 0
    scroller.scrollTo({ top: scroller.scrollTop + target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - pinned - 6, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  }
  // The small line that used to sit in the header: who wrote the brief, what it cost, its size and the rounds left.
  const metaLine = (run || cost) && (
    <div className="pe-meta" data-test="pe-meta">
      {run && (
        <span className="pe-model" title={card.state === 'thinking' ? 'The model and effort writing this brief' : 'The model and effort that wrote this brief'}>
          Written by {run}
        </span>
      )}
      {cost && (
        <span className="pe-cost" title={cost.title}>
          {cost.text}
        </span>
      )}
      {result && <span className="pe-size">Size {result.size}</span>}
      <span className="pe-rounds">{roundsLeft > 0 ? `Rounds left: ${roundsLeft}` : 'No more rounds'}</span>
    </div>
  )

  return (
    <div
      ref={cardRef}
      className={`pe-card pe-one${card.state === 'error' ? ' error' : ''}`}
      data-test="pe-card"
      inert={busy || pending}
      aria-busy={pending || undefined}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && moreOpen) {
          e.stopPropagation()
          closeMore()
        }
      }}
    >
      <header className="pe-hero">
        <span className="pe-badge" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path fill="currentColor" d="M10 2.5l1.9 5.6 5.6 1.9-5.6 1.9L10 17.5l-1.9-5.6L2.5 10l5.6-1.9z" />
            <path fill="currentColor" d="M18 13l.95 2.55L21.5 16.5l-2.55.95L18 20l-.95-2.55L14.5 16.5l2.55-.95z" />
          </svg>
        </span>
        <div className="pe-hero-text">
          <div className="pe-eyebrow">
            <span className="pe-title">Evani Prompt</span>
            {card.source === 'voice' && <span className="pe-tag" title="From the voice listener">voice</span>}
            {card.source === 'phone' && !phone && <span className="pe-tag" title="Started from Evani Remote on your phone">phone</span>}
            {card.mode === 'queue' && <span className="pe-tag" title="You queued this message">queued</span>}
            {card.jobCeo && <span className="pe-tag" data-test="pe-job-ceo" title={JOB_CEO_TAG_TITLE}>CEO for this job</span>}
          </div>
          <h3 className="pe-headline" data-test="pe-headline" title={headline}>{headline}</h3>
          {result && card.state !== 'thinking' && <p className="pe-restatement pe-sub">{result.restatement}</p>}
          <div className="pe-original pe-wrote" title="What you wrote">
            {card.editOf ? <label>Your revised words<Dictate projectId={project.id}><textarea className="pe-brief" aria-label="Revised original message" value={answers.original ?? card.original} onChange={(e) => update({ ...answers, original: e.target.value })} /></Dictate></label> : <>You wrote: “{stripMentionNote(card.original).trim()}”</>}{card.images > 0 && <span className="muted"> · 📎 {card.images}</span>}
            {card.editOf && <div className="muted small">Editing this task’s confirmed card. Work keeps running; confirm to save. Your unsent chat draft stays below.</div>}
          </div>
        </div>
      </header>

      {settled && (
        <nav className="pe-jump" aria-label="Jump to a section">
          {questions.length > 0 && (
            <button type="button" className="pe-jump-link" onClick={() => jump('questions')}>
              Questions <span className={`pe-count${questionsLeft ? ' hot' : ' done'}`}>{questionsBadge(questions, answers.answers)}</span>
            </button>
          )}
          {assumptionCount > 0 && (
            <button type="button" className="pe-jump-link" onClick={() => jump('guesses')}>
              My assumptions <span className="pe-count">{assumptionCount}</span>
            </button>
          )}
          {decisions > 0 && (
            <button type="button" className="pe-jump-link" onClick={() => jump('decide')}>
              I’ll decide <span className="pe-count">{decisions}</span>
            </button>
          )}
          {showRuns && (
            <button type="button" className="pe-jump-link" onClick={() => jump('runs')}>
              How it runs
            </button>
          )}
          <button type="button" className="pe-jump-link" onClick={() => jump('details')}>
            Details
          </button>
        </nav>
      )}

      <div className="pe-body" ref={bodyRef}>
        {expired && <div className="pe-notice" role="status">This reply finished while you were editing. Your changes stay on this card; copy them to the message box to send as new work, or cancel the edit.</div>}
        {card.state === 'thinking' && (
          <div className="pe-thinking">
            <span className="spinner" /> {card.round ? 'Revising the brief with your answers…' : 'Turning that into an engineering brief…'}
            {card.attempt && card.attempt > 1 && <span className="muted" data-test="pe-attempt"> The last try didn’t work, so it’s trying again ({card.attempt} of {ENGINEER_ATTEMPTS}). Nothing has been sent.</span>}
          </div>
        )}
        {card.state === 'error' && <div className="pe-error" role="alert">The prompt engineer couldn’t help this time: {card.error}</div>}
        {!settled && metaLine}

        {result && card.state !== 'thinking' && (
          <>
            {showHelper && helper && <PhoneHelperSettings card={card} helper={helper} answers={answers} update={update} />}
            {questions.length > 0 && (
              <section className="pe-section pe-sec pe-sec-questions" data-sec="questions" aria-label="Questions">
                <h4 className="pe-sec-title">
                  Questions <span className={`pe-count${questionsLeft ? ' hot' : ' done'}`}>{questionsBadge(questions, answers.answers)}</span>
                </h4>
                {questions.map((q) => {
                  const a = answers.answers[q.id] ?? {}
                  return (
                    <div key={q.id} className="pe-question pe-q">
                      <div className="pe-q-ask">
                        <div className="pe-q-title">{q.text}</div>
                        {q.recommended && q.recommendedWhy && q.options.includes(q.recommended) && (
                          <div className="rec-why">
                            <strong>Recommended:</strong> {q.recommendedWhy}
                          </div>
                        )}
                      </div>
                      <div className="pe-q-answer">
                        {q.options.length > 0 && (
                          <div className="pe-options" role="radiogroup" aria-label={q.text}>
                            {q.options.map((o) => (
                              <button
                                key={o}
                                type="button"
                                role="radio"
                                aria-checked={a.option === o}
                                className={`pe-option${a.option === o ? ' on' : ''}${q.recommended === o ? ' recommended' : ''}`}
                                onClick={() => setAnswer(q.id, { option: a.option === o ? undefined : o })}
                              >
                                <span className="pe-dot" aria-hidden="true" />
                                <span className="pe-option-text">
                                  {o}
                                  {q.recommended === o && <span className="rec-badge">Recommended</span>}
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                        <Dictate>
                          <input
                            className="pe-answer"
                            placeholder={q.options.length ? 'Or say it in your own words…' : 'Your answer…'}
                            value={a.text ?? ''}
                            onChange={(e) => setAnswer(q.id, { text: e.target.value })}
                          />
                        </Dictate>
                      </div>
                    </div>
                  )
                })}
              </section>
            )}

            {result.assumptions.length > 0 && (
              <details className="pe-section pe-sec pe-calm" data-sec="guesses" open>
                <summary>
                  <span className="pe-sec-title">My assumptions</span>
                  <span className="pe-sec-hint">tick what’s right, cross what isn’t</span>
                  <span className="pe-count">{assumptionCount}</span>
                </summary>
                <div className="pe-sec-body">
                  {result.assumptions.map((a, i) => (
                    <div key={i} className={`pe-assumption${answers.assumptions[i] === false ? ' rejected' : answers.assumptions[i] ? ' confirmed' : ''}`}>
                      <button className={`pe-mark ok${answers.assumptions[i] === true ? ' on' : ''}`} title="Right" aria-pressed={answers.assumptions[i] === true} onClick={() => setAssumption(i, true)}>
                        ✓
                      </button>
                      <button className={`pe-mark no${answers.assumptions[i] === false ? ' on' : ''}`} title="Wrong: don't assume this" aria-pressed={answers.assumptions[i] === false} onClick={() => setAssumption(i, false)}>
                        ✕
                      </button>
                      <AssumptionBox
                        value={answers.assumptionEdits?.[i] ?? a}
                        label={`Assumption ${i + 1}`}
                        onChange={(text) => {
                          const edits = { ...answers.assumptionEdits }
                          if (text === a) delete edits[i]
                          else edits[i] = text
                          update({ ...answers, assumptionEdits: edits })
                        }}
                      />
                    </div>
                  ))}
                </div>
              </details>
            )}

            {!!result.choices?.length && (
              <details className="pe-section pe-sec pe-calm" data-sec="decide" open>
                <summary>
                  <span className="pe-sec-title">I’ll decide</span>
                  <span className="pe-sec-hint">the work takes these without stopping to ask; change any that’s wrong</span>
                  <span className="pe-count">{decisions}</span>
                </summary>
                <div className="pe-sec-body">
                  {result.choices.map((c, i) => (
                    <div key={i} className="pe-question pe-choice">
                      <div className="pe-q-title">{c.text}</div>
                      {c.undoable ? (
                        <Dictate>
                          <input
                            className="pe-answer"
                            placeholder="What it should pick…"
                            value={answers.choices?.[i] ?? c.default ?? ''}
                            onChange={(e) => update({ ...answers, choices: { ...answers.choices, [i]: e.target.value } })}
                          />
                        </Dictate>
                      ) : (
                        <div className="muted small">This can’t be undone, so the worker will still ask you first.</div>
                      )}
                    </div>
                  ))}
                </div>
              </details>
            )}

            {showRuns && (
              <details className="pe-section pe-sec pe-calm" data-sec="runs" open>
                <summary>
                  <span className="pe-sec-title">How it runs</span>
                  <span className="pe-sec-hint">who does the work, on which account, and the extras</span>
                </summary>
                <div className="pe-sec-body">
                  <div className="pe-effort">
        <div className="pe-run-picks">
                    <span className="muted small">{pickedOpenAi ? 'Worker model' : choice?.by === 'suggested' ? 'Suggested worker' : 'Worker'}</span>
                    {pickedCustom ? <span className="pill" data-test="pe-worker-model" title={pickedCustom.detail}>{pickedCustom.cloudModel || (pickedCustom.workers ? project.workerModel || project.chatProviderModel : undefined) || pickedCustom.label}</span> : pickedOpenAi ? (
                      // OpenAI workers run as Codex agents on any model the account's Codex offers; Astra is the default.
                      <select
                        className="bare-select"
                        data-test="pe-astra"
                        value={codexPicked ?? ''}
                        disabled={!codexChoices.length}
                        onChange={(e) => {
                          const model = codexChoices.find((m) => m.id === e.target.value)
                          update({ ...answers, codexModel: model?.id, codexEffort: model && allowedModelEffort(model) })
                        }}
                        title="OpenAI workers run as Codex agents. Pick any model this account's Codex offers; Astra is the one made for coding. The orchestrator is told to use this one."
                      >
                        {codexChoices.length ? (
                          codexChoices.map((m) => (
                            <option key={m.id} value={m.id}>
                              {codexModelOptionName(m)}
                            </option>
                          ))
                        ) : (
                          <option value="">Chosen when the worker starts</option>
                        )}
                      </select>
                    ) : (
                    <select
                      className="bare-select"
                      value={picked}
                      // A worker you pick is binding on the orchestrator; left alone, it's only a suggestion.
                      onChange={(e) => update({ ...answers, worker: e.target.value })}
                      title={
                        choice?.by === 'user'
                          ? 'You chose this worker: the orchestrator is told to use it'
                          : answers.worker === WORKER_AUTO
                            ? 'The orchestrator picks the worker itself'
                            : 'The prompt engineer suggests this worker; the orchestrator may adjust it. Pick one to make it binding.'
                      }
                    >
                      {roster.map((w) => {
                        const model = workerRunOf(w).model
                        const on = readingFor(model)
                        const ok = usable(on, model)
                        return (
                          <option key={w.name} value={w.name} disabled={!ok}>
                            {workerLabel(w)}
                            {w.name === suggested?.name ? ' (suggested)' : ''}
                            {/* Out of room here but not in the bundle: where it runs and that account's room for it. */}
                            {!ok ? ` · ${claudeCapacityText(on.claudeUsage, model, Date.now(), true)}` : on.id !== pickedAccount ? ` · on ${on.label || on.id}, ${claudeCapacityText(on.claudeUsage, model, Date.now(), true)}` : ''}
                          </option>
                        )
                      })}
                      <option value={WORKER_AUTO}>Let the orchestrator decide</option>
                    </select>
                    )}
                    {codexModel && (!!codexModel.efforts?.length || staleEffort) && (
                      <label className="pe-account">
                        <span className="muted small">Effort</span>
                        <select className="bare-select effort-select" data-test="pe-codex-effort" value={codexEffort ?? ''}
                          onChange={(e) => update({ ...answers, codexModel: codexPicked, codexEffort: e.target.value || undefined })}>
                          {(!codexEffort || staleEffort) && <option disabled hidden value={codexEffort ?? ''}>{staleEffort ? 'Choose again' : 'Automatic'}</option>}
                          {!codexModel.efforts?.length && <option value="">Model default</option>}
                          {codexModel.efforts?.map((level) => <option key={level} value={level}>{level}</option>)}
                        </select>
                      </label>
                    )}
                    {!pickedOpenAi && !pickedCustom && estimate?.estimate !== undefined && (
                      <span
                        className="muted small"
                        title={`Estimated share of the 5-hour session limit (${estimate.note}, for ${shownWorker ? workerLabel(shownWorker) : 'the suggested worker'} and size ${result.size})`}
                      >
                        ~{estimate.estimate.toFixed(2)}% of session · size {result.size}
                      </span>
                    )}
                    {accountList.length > 0 && (
                      <span className="pe-account" data-test="pe-account">
                        <span className="muted small">Account</span>
                        <select
                          className="bare-select"
                          value={pickedEntry ?? pickedAccount}
                          onChange={(e) => update({ ...answers, codexModel: undefined, codexEffort: undefined, account: cardAccountAnswer(accountList.find((c) => c.id === e.target.value), recommendedEntry, recommended, { readings: accounts.map((a) => ({ ...reading(a.id), isDefault: a.isDefault })), current: projectAccount(accounts, project)?.id, now: Date.now() }) })}
                          title={
                            pickedOpenAi
                              ? 'You chose an OpenAI account: the job’s workers run on it as Codex agents. The chat itself stays on Claude.'
                              : pickedAccount === recommended
                                ? 'The usage account this job runs on: the recommended one (the project’s own, or where it’s kept). Pick another to run its workers there.'
                                : 'You chose this account: the job’s workers run on it, in sessions of their own'
                          }
                        >
                          {accountList.map((c) => (
                            // A bundle (Automatic) is greyed only when none of its accounts can run; Automatic picks inside it.
                            <option key={c.id} value={c.id} disabled={(!c.usable || c.provider === 'claude' && !c.bundle && !usable(reading(c.id), accountModel)) && c.id !== pickedEntry} title={c.reason ?? (c.bundle ? c.detail : undefined)}>
                              {cardAccountLabel(c)}
                              {c.bundle ? '' : c.provider === 'openai' ? ` · OpenAI · workers only${!c.usable && c.reason ? ` · ${c.reason}` : ''}` : c.cloudModel ? ' · Evani Cloud' : c.provider === 'custom' ? ' · Custom model' : usageText(usage, c.id, accountModel)}
                              {!c.usable ? (c.provider === 'openai' ? ' · unavailable' : ' · not signed in') : ''}
                              {c.id === recommendedEntry && recommendedHere ? ' (recommended)' : ''}
                            </option>
                          ))}
                        </select>
                      </span>
                    )}
                    {pickedOpenAi && (
                      <span className="muted small" data-test="pe-openai-note">
                        OpenAI accounts run workers only: the chat stays on Claude.
                      </span>
                    )}
                    {unusableOpenAi.length > 0 && (
                      <span className="muted small" data-test="pe-openai-greyed">
                        {unusableOpenAi.map((c) => `${c.label} can’t be chosen: ${c.reason}`).join(' ')}
                      </span>
                    )}
        </div>
        <div className="pe-run-ticks">
                    <label
                      className="pe-research"
                      title={
                        'Research first: before building, a research worker looks for what others have already made (GitHub, Reddit, X, examples) ' +
                        'and shows a Prior art card with links and licences. ' +
                        (researchSuggested
                          ? `Suggested for this request${result.research?.why ? `: ${result.research.why}.` : ' (it looks like something new).'} Cross out its assumption above, or untick this, to skip it.`
                          : 'Not suggested here: fixes and small changes need none.')
                      }
                    >
                      <input type="checkbox" checked={research} onChange={(e) => update({ ...answers, research: e.target.checked })} /> Research first
                    </label>
                    {(!result.intent || result.intent === 'work') && (
                      <label className={`pe-research pe-qqloop${qqSuggestedHere ? ' suggested' : ''}`} data-test="pe-qqloop" data-tour="pe-qqloop" title={qqTooltip(qqSuggestedHere)}>
                        <input type="checkbox" checked={qqloop} onChange={(e) => update({ ...answers, qqloop: e.target.checked })} /> {QQ_LABEL}
                      </label>
                    )}
                    {(!result.intent || result.intent === 'work') && (
                      <label className="pe-research pe-qqloop" data-test="pe-concept" data-tour="pe-concept" title={CONCEPT_TOOLTIP}>
                        <input type="checkbox" checked={conceptReviewOf(answers, result.intent)} onChange={(e) => update({ ...answers, conceptReview: e.target.checked })} /> {CONCEPT_LABEL}
                      </label>
                    )}
                    {(!result.intent || result.intent === 'work') && (
                      <label className="pe-research pe-qqloop" data-test="pe-fivewhys" data-tour="pe-fivewhys" title={FIVE_WHYS_TOOLTIP}>
                        <input type="checkbox" checked={fiveWhysOf(answers, result)} onChange={(e) => update({ ...answers, fiveWhys: e.target.checked })} /> {FIVE_WHYS_LABEL}
                      </label>
                    )}
                    {(!result.intent || result.intent === 'work') && tmsAvailable !== false && (
                      // Detailed object building (TOOL-32): ticks itself for one non-living object or a game that needs such objects; the owner's tick or untick wins.
                      <label className={`pe-research pe-qqloop${result.tmsSkill ? ' suggested' : ''}`} data-test="pe-tms" title={TMS_TOOLTIP}>
                        <input type="checkbox" checked={tmsSkillOf(answers, result)} onChange={(e) => update({ ...answers, tms: e.target.checked })} /> {TMS_LABEL}
                      </label>
                    )}
                    {(!result.intent || result.intent === 'work') && tmsAvailable !== false && (
                      // EGM — Evani Game Builder (TOOL-36): off unless the customer ticks it; it never ticks itself.
                      <label className="pe-research pe-qqloop" data-test="pe-egm" data-tour="pe-egm" title={EGM_TOOLTIP}>
                        <input type="checkbox" checked={egmOf(answers, result.intent)} onChange={(e) => update({ ...answers, egm: e.target.checked })} /> {EGM_LABEL}
                      </label>
                    )}
        </div>
                  </div>
                  {!phone && qqloop && (
                    <div className="pe-review" data-test="pe-review">
                      {visualOffered && (
                        <label className="pe-review-pick pe-review-mode" data-test="pe-qqmode" title={`What ${QQ_LABEL} checks on this task. Left to it, the reviewer agrees code review, visual review or both with the helper from the task and what it changed; if they disagree, both run. Your choice here always wins.`}>
                          <span className="muted small">{QQ_LABEL} checks</span>
                          <select value={qqMode ?? ''} onChange={(e) => update({ ...answers, qqMode: qqModeOf(e.target.value) ?? '' })}>
                            {QQ_MODE_CHOICES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                          </select>
                        </label>
                      )}
                      {codeCheck && <QQCardPicker kind="code" auto value={codePick} choices={reviewChoices} builder={reviewBuilder} onChange={(key) => update({ ...answers, codeReviewer: key === 'auto' ? 'auto' : qqCardPickFrom(key) })} />}
                      {visualReview && <QQCardPicker kind="visual" auto autoPick={visualAuto} value={visualChosen} choices={reviewChoices} builder={reviewBuilder} onChange={(key) => update({ ...answers, visualReviewer: key === 'auto' ? 'auto' : qqCardPickFrom(key) })} />}
                      {visualOffered && qqMode && <QQCardGivesUp code={codeCheck} visual={visualReview} />}
                    </div>
                  )}
                </div>
              </details>
            )}

            <details className="pe-section pe-sec pe-calm pe-details" data-sec="details">
              <summary>
                <span className="pe-sec-title">Details</span>
                <span className="pe-sec-hint">the full brief the worker gets</span>
                {answers.brief !== undefined && answers.brief !== generated && <span className="muted small"> · edited</span>}
              </summary>
              <div className="pe-sec-body">
                <Dictate>
                  <textarea
                    className="pe-brief"
                    aria-label={`Brief${result.brief.title ? `: ${result.brief.title}` : ''}`}
                    value={brief}
                    rows={Math.min(16, Math.max(5, brief.split('\n').length + 1))}
                    onChange={(e) => update({ ...answers, brief: e.target.value })}
                    onPaste={phone ? undefined : attach.onPaste}
                    spellCheck={false}
                  />
                </Dictate>
                {metaLine}
              </div>
            </details>
          </>
        )}
      </div>

      <footer className="pe-foot">
        {card.state !== 'thinking' && (
          <div className={`pe-extra${drop.over ? ' drop-over' : ''}`} {...drop.props}>
            <div className="pe-note-row">
              <label className="pe-extra-field">
                <Dictate>
                  <textarea
                    className="pe-note"
                    rows={1}
                    maxLength={4000}
                    value={answers.extra ?? ''}
                    aria-label="Additional info"
                    placeholder={phone ? 'Add a note (optional)…' : 'Add a note or paste a picture (optional)…'}
                    title="Anything else the agent should know? Paste or drop pictures and files here. Used when you ask again or confirm."
                    onChange={(e) => update({ ...answers, extra: e.target.value })}
                    onPaste={phone ? undefined : attach.onPaste}
                  />
                </Dictate>
              </label>
              <ImagePickButton attach={attach} />
            </div>
            <ImageThumbs attach={attach} />
            <AttachError attach={attach} />
            {attach.images.length > 0 && <div className="muted small img-drop-row">These pictures go with your request.</div>}
            {!!answers.files?.length && (
              <div className="pe-files">
                {answers.files.map((f) => (
                  <span key={f.path} className="pe-file" title={f.path}>
                    {f.image ? '🖼' : '📄'} {f.name}
                    <button
                      className="icon-button small"
                      title="Remove"
                      onClick={() => update({ ...answers, files: answers.files?.filter((x) => x.path !== f.path) })}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="pe-actions">
          <div className="pe-more">
            <button type="button" className="pe-more-button" aria-haspopup="menu" aria-expanded={moreOpen} disabled={busy} onClick={() => setMoreOpen(!moreOpen)} title="Ask again, send your own words, or keep it for later">
              More <span aria-hidden="true">▾</span>
            </button>
            <div className="pe-more-menu" role="menu" data-test="pe-more-menu" hidden={!moreOpen}>
              {/* Only once the brief is ready: never while it's being written or after it failed (promptEngineerGate.ts). */}
              <button type="button" role="menuitem" disabled={busy || !!card.editOf} onClick={() => { closeMore(); void original() }} title="Send exactly what you wrote, without the brief">
                Send my original wording
                <small>Skips the brief and sends what you typed</small>
              </button>
              {card.state !== 'error' && (
                <button type="button" role="menuitem" disabled={askAgainOff} onClick={() => { closeMore(); void askAgain() }} title={askAgainTitle}>
                  Ask again
                  <small>Rewrites the brief using what you picked</small>
                </button>
              )}
              {!card.editOf && !phone && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={busy || card.state !== 'ready'}
                  onClick={() => { closeMore(); void saveForLater() }}
                  title={card.fromStep ? 'Keep your changes to this brief in Next steps. Nothing is sent.' : 'Keep this finished brief in Next steps to start later. Nothing is sent now; starting it from there reopens this card.'}
                >
                  {card.fromStep ? 'Save to next steps' : 'Add to next steps'}
                  <small>Keeps it for later; nothing is sent</small>
                </button>
              )}
            </div>
          </div>
          <span className="spacer" />
          {card.state === 'error' && (
            <button type="button" disabled={busy} onClick={askAgain} title="Run the prompt engineer again">
              Try again
            </button>
          )}
          <button className="primary" disabled={startDisabled} onClick={confirm} title="Send your words with this brief to the orchestrator (queued if the agent is busy)">
            {startText}
          </button>
          <button className="text-button" disabled={busy} onClick={cancel} title="Drop this card and put your words back in the message box">
            Cancel
          </button>
        </div>
      </footer>
    </div>
  )
}


// "Saved to next steps": shown where the card was for a few seconds after "Add to next steps" closed it (ChatPanel).
export function SavedToNextSteps({ projectId }: { projectId: string }) {
  const title = useSavedNote(projectId)
  if (!title) return null
  return (
    <div className="pe-saved" role="status">
      <span>
        ✓ {SAVED_NOTE}: {title}
      </span>
      <button className="link-button" onClick={() => window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId, tab: 'next' } }))}>
        Open Next steps
      </button>
      <button className="icon-button small" aria-label="Dismiss" onClick={() => dismissSavedNote(projectId)}>
        ×
      </button>
    </div>
  )
}
