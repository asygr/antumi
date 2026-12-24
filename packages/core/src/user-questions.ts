import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  UserQuestionState, UserQuestionsInput, dismissedQuestionNote, userAnswerMessage, userQuestionItem, userQuestionRequestId,
  type ChatItem, type Conversation, type ConversationRequest
} from '@antumi/protocol'
import { QUESTION_REPLY_PREFIX, type ChatAnswer } from './chat-driver'
import type { ConversationService } from './conversation-service'
import { midTurn } from './delegation-delivery-service'
import { Rejection } from './rejection'

const Row = z.object({
  id: z.string(), conversationId: z.string(), stageId: z.string(), runId: z.string().nullable(),
  asked: z.string().transform((text) => UserQuestionsInput.parse(JSON.parse(text))), state: UserQuestionState,
  answers: z.string().nullable().transform((text) => text === null ? null : z.record(z.string(), z.array(z.string())).parse(JSON.parse(text))),
  askedAt: z.number(), told: z.number()
})
type Row = z.infer<typeof Row>
const COLUMNS = 'id, conversation_id AS conversationId, stage_id AS stageId, run_id AS runId, asked, state, answers, asked_at AS askedAt, told'

export type UserQuestionDeps = {
  chats: Pick<ConversationService, 'get' | 'mayAskUser' | 'askingIn' | 'placeQuestion' | 'questionChanged' | 'send' | 'turnOver' | 'capacityAvailable' | 'sourceDeliveryReceipt'>
  // Has the conversation's agent running for the answer, its task back at work where it has one.
  ready(conversation: Conversation): Promise<unknown>
  // Why the answer could not go on with the conversation (its task is over), thrown.
  checkAnswer?(conversation: Conversation): void
  // The routine's run a turn belongs to.
  runOf?(conversationId: string, ref: string | null): string | null
  // Whether a routine's run waits on an answer changed.
  runChanged?(runId: string): void
}

const RETRY_DELAYS = [2_000, 10_000, 30_000] as const
// Refused for now: looked at again when the conversation changes, or after a while.
const WAIT_FOR_CHANGE = new Set(['chat-busy', 'chat-starting', 'provider-route-busy', 'conversation-running', 'agent-capacity', 'run-in-progress', 'core-stopping'])

// The questions agents leave for the user (ask_user). The database holds them and the chat shows a
// card for each, so one stays open and can be answered with its agent gone and core restarted. An
// answer goes as one message, after the turn under way, starting the agent where it has stopped.
export class UserQuestions {
  private readonly db: DatabaseSync
  private readonly asking = new Map<string, Row>()
  // Answers still to reach their agent, by question.
  private readonly undelivered = new Map<string, Row>()
  private readonly retries = new Map<string, { failures: number; at: number }>()
  private chain: Promise<void> = Promise.resolve()
  private scheduled = false
  private closed = false
  private wake: { at: number; timer: ReturnType<typeof setTimeout> } | null = null

  constructor(file: string, private readonly deps: UserQuestionDeps, private readonly now: () => number = Date.now) {
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON')
    for (const row of this.rows("WHERE state = 'open' OR (state = 'answered' AND told = 0) ORDER BY rowid")) {
      if (row.state === 'open') this.asking.set(row.conversationId, row)
      else this.undelivered.set(row.id, row)
    }
  }

  private rows(where: string, ...values: (string | number)[]): Row[] {
    return this.db.prepare(`SELECT ${COLUMNS} FROM user_questions ${where}`).all(...values).map((row) => Row.parse(row))
  }

  // What the conversation's lists show it asks, or null.
  request(conversationId: string): ConversationRequest | null {
    const row = this.asking.get(conversationId)
    return row ? { requestId: userQuestionRequestId(row.id), kind: 'question', tool: null, title: row.asked.questions[0]?.question ?? '', decisions: [], open: 1, async: true } : null
  }

  // The card of the open question, as the chat has it.
  card(conversationId: string): Extract<ChatItem, { kind: 'question' }> | null {
    const row = this.asking.get(conversationId)
    return row ? userQuestionItem(row) : null
  }

  runAsks(runId: string): boolean {
    return [...this.asking.values()].some((row) => row.runId === runId)
  }

  // What the user said to the questions a routine's run left, by the message each goes as: an answer,
  // or what they wrote instead. delivered: it left core for the agent.
  followUps(runId: string): { ref: string; delivered: boolean }[] {
    return this.db.prepare("SELECT id, state, reply_ref AS ref, told FROM user_questions WHERE run_id = ? AND (state = 'answered' OR reply_ref IS NOT NULL)").all(runId)
      .map((row) => row.state === 'answered' ? { ref: `${QUESTION_REPLY_PREFIX}${String(row.id)}`, delivered: row.told === 1 } : { ref: String(row.ref), delivered: true })
  }

  // The routine's run whose question the message answers.
  runAnswered(ref: string): string | null {
    const id = ref.startsWith(QUESTION_REPLY_PREFIX) ? ref.slice(QUESTION_REPLY_PREFIX.length) : null
    const row = this.db.prepare('SELECT run_id AS runId FROM user_questions WHERE id = ? OR reply_ref = ?').get(id, ref)
    return typeof row?.runId === 'string' ? row.runId : null
  }

  // Whether an answer is on its way to the conversation, its agent about to go on with it.
  delivering(conversationId: string): boolean {
    return [...this.undelivered.values()].some((row) => row.conversationId === conversationId && this.retries.get(row.id)?.at !== Infinity)
  }

  ask(conversationId: string, input: UserQuestionsInput): { replaced: boolean } {
    if (!this.deps.chats.mayAskUser(conversationId)) throw new Rejection('ask-user-unavailable', '这个会话不能给用户留问题')
    const at = this.deps.chats.askingIn(conversationId)
    if (!at) throw new Rejection('chat-not-running', '会话没有在运行')
    const previous = this.asking.get(conversationId)
    const row: Row = {
      id: randomUUID(), conversationId, stageId: at.stageId, runId: this.deps.runOf?.(conversationId, at.ref) ?? null,
      asked: UserQuestionsInput.parse(input), state: 'open', answers: null, askedAt: this.now(), told: 0
    }
    if (previous) this.settle(previous, 'superseded', null, false)
    this.db.prepare('INSERT INTO user_questions (id, conversation_id, stage_id, run_id, asked, asked_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(row.id, conversationId, row.stageId, row.runId, JSON.stringify(row.asked), row.askedAt)
    this.asking.set(conversationId, row)
    this.show(row)
    return { replaced: previous !== undefined }
  }

  // The user's answer from a card, wherever it is shown. One already settled is left as it is.
  respond(conversationId: string, requestId: string, answer: ChatAnswer): void {
    const row = this.rows('WHERE conversation_id = ?', conversationId).find((each) => userQuestionRequestId(each.id) === requestId)
    if (!row) throw new Rejection('chat-request-gone', '这个问题已经不在了')
    if (row.state !== 'open') {
      // Core may have stopped between settling it and closing its card.
      this.show(row)
      return
    }
    if (answer.decision === 'deny') return this.settle(row, 'dismissed', null)
    const answers = Object.fromEntries(Object.entries(answer.answers ?? {}).map(([id, said]) => [id, said.map((each) => each.trim()).filter(Boolean)]))
    if (!Object.values(answers).some((said) => said.length > 0)) throw new Rejection('invalid-params', '还没有回答')
    const conversation = this.deps.chats.get(conversationId)
    if (conversation.archivedAt != null) throw new Rejection('conversation-archived', 'take the conversation out of the archive first')
    this.deps.checkAnswer?.(conversation)
    this.settle(row, 'answered', answers)
    this.tick()
  }

  // The user wrote something of their own in the conversation instead, as the message ref.
  passOver(conversationId: string, ref: string | null = null): void {
    const row = this.asking.get(conversationId)
    if (!row) return
    this.db.prepare('UPDATE user_questions SET reply_ref = ? WHERE id = ?').run(ref, row.id)
    this.settle(row, 'passed', null)
  }

  // What the question was asked for is over.
  close(conversationId: string): void {
    const row = this.asking.get(conversationId)
    if (row) this.settle(row, 'closed', null)
  }

  // The questions put aside that the agent has not been told of.
  dismissed(conversationId: string): { note: string; told(): void } | null {
    const rows = this.rows("WHERE conversation_id = ? AND state = 'dismissed' AND told = 0 ORDER BY rowid", conversationId)
    if (rows.length === 0) return null
    return { note: dismissedQuestionNote(rows.map((row) => row.asked)), told: () => rows.forEach((row) => this.markTold(row.id)) }
  }

  forget(conversationId: string): void {
    this.asking.delete(conversationId)
    for (const row of [...this.undelivered.values()]) if (row.conversationId === conversationId) this.drop(row)
  }

  tick(): void {
    if (this.closed || this.scheduled || this.undelivered.size === 0) return
    this.scheduled = true
    this.chain = this.chain.then(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve))
      this.scheduled = false
      for (const row of [...this.undelivered.values()]) {
        if (this.closed) return
        await this.deliver(row)
      }
    }).catch((error: unknown) => console.error('[antumi-core] delivering an answer failed', error))
  }

  async stop(): Promise<void> {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.wake?.timer)
    await this.chain
    this.db.close()
  }

  private settle(row: Row, state: UserQuestionState, answers: Record<string, string[]> | null, announce = true): void {
    const changed = this.db.prepare("UPDATE user_questions SET state = ?, answers = ?, settled_at = ? WHERE id = ? AND state = 'open'")
      .run(state, answers && JSON.stringify(answers), this.now(), row.id).changes
    if (changed === 0) return
    const settled: Row = { ...row, state, answers }
    this.asking.delete(row.conversationId)
    if (state === 'answered') this.undelivered.set(row.id, settled)
    this.show(settled, announce)
  }

  private show(row: Row, announce = true): void {
    this.deps.chats.placeQuestion(row.conversationId, userQuestionItem(row))
    if (!announce) return
    this.deps.chats.questionChanged(row.conversationId)
    if (row.runId) this.deps.runChanged?.(row.runId)
  }

  private markTold(id: string): void {
    this.db.prepare('UPDATE user_questions SET told = 1 WHERE id = ?').run(id)
  }

  private drop(row: Row): void {
    this.undelivered.delete(row.id)
    this.retries.delete(row.id)
  }

  private wakeAt(at: number): void {
    if (this.closed || (this.wake && this.wake.at <= at)) return
    clearTimeout(this.wake?.timer)
    const timer = setTimeout(() => { this.wake = null; this.tick() }, Math.max(0, at - this.now()))
    timer.unref()
    this.wake = { at, timer }
  }

  private async deliver(row: Row): Promise<void> {
    const { chats } = this.deps
    const id = row.conversationId
    const ref = QUESTION_REPLY_PREFIX + row.id
    const reached = () => {
      const state = chats.sourceDeliveryReceipt(id, ref, 'queued')?.state
      return state === undefined || state === 'failed' ? 'no' as const : state === 'queued' || state === 'held' ? 'waits' as const : 'yes' as const
    }
    const done = () => {
      this.markTold(row.id)
      this.drop(row)
      chats.questionChanged(id)
    }
    try {
      let conversation: Conversation
      try { conversation = chats.get(id) } catch (error) {
        if (!(error instanceof Rejection && error.reason === 'conversation-not-found')) throw error
        return this.drop(row)
      }
      if (conversation.archivedAt != null || midTurn(conversation, (each) => chats.turnOver(each))) return
      const retry = this.retries.get(row.id)
      // One given up on goes once something else has its agent running.
      if (retry && retry.at > this.now() && !(retry.at === Infinity && conversation.sessionId)) {
        if (retry.at !== Infinity) this.wakeAt(retry.at)
        return
      }
      // Ticked again when a place comes free.
      if (!chats.capacityAvailable(conversation.agent, id)) return
      // Read last, being the stages' logs. Uncertain counts as there: sent twice, the agent might
      // carry it out twice.
      const before = reached()
      if (before === 'yes') return done()
      if (before === 'waits' && conversation.sessionId) return
      await this.deps.ready(conversation)
      await chats.send(id, userAnswerMessage(row.asked, row.answers ?? {}), [], true, false, ref, undefined, true)
      if (reached() === 'yes') done()
    } catch (error) {
      const failures = this.retries.get(row.id)?.failures ?? 0
      if (error instanceof Rejection && WAIT_FOR_CHANGE.has(error.reason)) {
        this.retries.set(row.id, { failures, at: this.now() + RETRY_DELAYS[0] })
        this.wakeAt(this.now() + RETRY_DELAYS[0])
        return
      }
      const delay = RETRY_DELAYS[failures]
      const at = delay === undefined ? Infinity : this.now() + delay
      this.retries.set(row.id, { failures: failures + 1, at })
      if (delay !== undefined) this.wakeAt(at)
      console.error('[antumi-core] delivering an answer failed', id, error)
    }
  }
}
