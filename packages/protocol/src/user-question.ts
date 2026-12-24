import { z } from 'zod'
import { agentDescriptor } from './agents'
import type { ChatItem, ChatQuestion } from './chat'
import { isHelper, type Conversation } from './conversation'

// A question an agent leaves for the user without waiting on it (feature ask-user, the ask_user
// tool): kept by core, so it outlives the agent's process, and answered whenever the user gets to
// it, by a message. It collects answers and grants nothing: approvals go their own way.
export const ASK_USER_TOOL = 'ask_user'
export const MAX_USER_QUESTIONS = 4
export const MAX_USER_QUESTION_OPTIONS = 6

const Option = z.object({ label: z.string().trim().min(1).max(200), description: z.string().trim().min(1).max(500).optional() })
export const UserQuestionInput = z.object({
  question: z.string().trim().min(1).max(4000),
  options: z.array(Option).max(MAX_USER_QUESTION_OPTIONS).optional(),
  // The label of the option it would pick.
  recommended: z.string().trim().min(1).max(200).optional(),
  multiSelect: z.boolean().optional()
}).superRefine(({ options = [], recommended }, context) => {
  if (new Set(options.map((option) => option.label)).size !== options.length) context.addIssue({ code: 'custom', path: ['options'], message: '选项不能重名' })
  if (recommended !== undefined && !options.some((option) => option.label === recommended)) context.addIssue({ code: 'custom', path: ['recommended'], message: '要和某个选项的 label 一致' })
})
export type UserQuestionInput = z.infer<typeof UserQuestionInput>
export const UserQuestionsInput = z.object({
  questions: z.array(UserQuestionInput).min(1).max(MAX_USER_QUESTIONS),
  // What the agent is doing and why it asks.
  context: z.string().trim().min(1).max(4000).optional()
})
export type UserQuestionsInput = z.infer<typeof UserQuestionsInput>

const REQUEST_PREFIX = 'ask-user:'
export const userQuestionRequestId = (id: string) => `${REQUEST_PREFIX}${id}`
export const isUserQuestion = (requestId: string) => requestId.startsWith(REQUEST_PREFIX)

export type AskUserPlace = Pick<Conversation, 'agent' | 'parentConversationId' | 'agentCallId' | 'squadRunId' | 'discussionId' | 'helperOf' | 'channel'>

// Whether a conversation's agent may leave the user questions: only one that is the user's own (a
// chat, an agent's home, a task's, a routine's run, a source's hub). What another agent handed out
// asks that agent first; a team, a group chat and a helper have the user in front of them or a
// leader above them; and on a chat platform the one asking is not here.
export function mayAskUser(conversation: AskUserPlace, { handedOut = false, squad = false }: { handedOut?: boolean; squad?: boolean } = {}): boolean {
  return agentDescriptor(conversation.agent).capabilities.antumiMcp !== false
    && !handedOut && !squad && !conversation.parentConversationId && !conversation.agentCallId && !conversation.squadRunId
    && !conversation.discussionId && !conversation.channel && !isHelper(conversation)
}

// How it ended. passed: the user wrote something else instead. superseded: the agent asked again.
// closed: what it was asked for is over (its task was accepted or abandoned).
export const USER_QUESTION_STATES = ['open', 'answered', 'dismissed', 'passed', 'superseded', 'closed'] as const
export const UserQuestionState = z.enum(USER_QUESTION_STATES)
export type UserQuestionState = z.infer<typeof UserQuestionState>

// Clients mark an option recommended by this ending, as Claude writes it.
const RECOMMENDED = ' (Recommended)'

export function userQuestionCard(asked: UserQuestionsInput): ChatQuestion[] {
  return asked.questions.map((each, index) => ({
    id: `q${index + 1}`, header: '', question: each.question, multiSelect: each.multiSelect ?? false,
    options: (each.options ?? []).map(({ label, description }) => ({ label: label === each.recommended ? label + RECOMMENDED : label, description: description ?? null }))
  }))
}

type QuestionItem = Extract<ChatItem, { kind: 'question' }>
export function userQuestionItem(row: { id: string; stageId: string; asked: UserQuestionsInput; state: UserQuestionState; answers: Record<string, string[]> | null; askedAt: number }): QuestionItem {
  const { state } = row
  return {
    id: `q:${userQuestionRequestId(row.id)}`, stageId: row.stageId, revision: state === 'open' ? 1 : 2, at: row.askedAt,
    kind: 'question', requestId: userQuestionRequestId(row.id), questions: userQuestionCard(row.asked), async: true,
    answers: state === 'answered' ? row.answers : null, resolution: state === 'open' ? null : state === 'answered' ? 'answered' : 'cancelled',
    ...(row.asked.context ? { context: row.asked.context } : {}),
    ...(state === 'dismissed' || state === 'superseded' || state === 'closed' ? { closed: state } : {})
  }
}

const ANSWER_NOTE = '（用户回答了你用 ask_user 留给他的问题，由 Antumi 附上。按这些回答接着做；回答不等于批准任何操作。）'
const DISMISSED_PREFIX = '（用户关掉了你用 ask_user 留下的问题，没有回答，由 Antumi 附上：\n'
const DISMISSED_END = '\n不要再问同样的问题。）'

// Every question with what the user answered; clients show it without the note ahead of it.
export function userAnswerMessage(asked: UserQuestionsInput, answers: Readonly<Record<string, readonly string[]>>): string {
  const lines = userQuestionCard(asked).map((question) => {
    const said = (answers[question.id] ?? []).map((answer) => question.options.some((option) => option.label === answer) && answer.endsWith(RECOMMENDED) ? answer.slice(0, -RECOMMENDED.length) : answer)
    return `${question.question}\n→ ${said.join('；') || '（没有回答）'}`
  })
  return `${ANSWER_NOTE}\n\n${lines.join('\n\n')}`
}

const oneLine = (text: string) => { const flat = text.replace(/\s+/g, ' '); return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat }

// Said once, ahead of the user's next message, of the questions they put aside.
export function dismissedQuestionNote(asked: readonly UserQuestionsInput[]): string {
  return `${DISMISSED_PREFIX}${asked.flatMap((each) => each.questions.map((question) => `- ${oneLine(question.question)}`)).join('\n')}${DISMISSED_END}\n\n`
}

// A message cut after the note at its start; note empty where it has none.
export function splitUserQuestionNote(text: string): { note: string; text: string } {
  const start = text.length - text.trimStart().length
  const end = text.startsWith(`${ANSWER_NOTE}\n\n`, start) ? start + ANSWER_NOTE.length
    : text.startsWith(DISMISSED_PREFIX, start) && text.includes(DISMISSED_END, start) ? text.indexOf(DISMISSED_END, start) + DISMISSED_END.length : -1
  if (end < 0) return { note: '', text }
  const rest = text.slice(end).trimStart()
  return { note: text.slice(0, text.length - rest.length), text: rest }
}

export const withoutUserQuestionNote = (text: string) => splitUserQuestionNote(text).text
