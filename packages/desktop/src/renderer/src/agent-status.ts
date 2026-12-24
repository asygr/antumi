import { useMemo } from 'react'
import { conversationAsking, isProposalRequest, isScheduleOpen, isWake, openRequestOf, type AgentProfile, type Conversation, type Routine, type ScheduledRun, type Task } from '@antumi/protocol'
import { agentHome, useAgentHomeSupported } from './agent-home'
import { conversationGlyph, conversationState, delegationNeedsInput, timeAgo } from './conversation-state'
import { useCore } from './core-store'
import type { CoreState } from './host-store'
import { t } from './i18n'
import { scheduleTime } from './schedules'
import { conversationActivity } from './work-activity'

// How a saved agent stands, one reading for its card, its pinned row and its page: what waits on
// the user, else what it is at, else what is booked, else how long it has been idle. All of it is
// read from what the window already holds.

export type AgentState = 'awaiting' | 'running' | 'scheduled' | 'idle'
// Where the line leads: the one thing it names, or the agent's page where there are several.
export type AgentStatusTarget = { kind: 'conversation' | 'task'; id: string } | { kind: 'section'; section: 'work' | 'routines' }
// text: the line. unread: something of its finished unseen. latest: when anything of its last
// moved, null before anything has.
export type AgentStatus = { state: AgentState; text: string; unread: boolean; latest: number | null; target: AgentStatusTarget | null }

// home: the agent's home conversation, where it has one.
export type AgentFacts = Pick<CoreState, 'conversations' | 'tasks' | 'schedules' | 'routines' | 'unseen'> & { home?: string | null }

const NONE: readonly never[] = []
// Read for every agent on a page at a time, so what is whose is worked out once for each store.
function grouped<T>(of: (each: T) => string | null | undefined): (all: Readonly<Record<string, T>>, profileId: string) => readonly T[] {
  const known = new WeakMap<object, Map<string | null | undefined, T[]>>()
  return (all, profileId) => {
    let groups = known.get(all)
    if (!groups) { groups = Map.groupBy(Object.values(all), of); known.set(all, groups) }
    return groups.get(profileId) ?? NONE
  }
}
// Its home, its chats, the delegations to it, its routines' runs, its threads on chat platforms and
// the chats of tasks given to it all run as it.
const conversationsOf = grouped<Conversation>((conversation) => conversation.profile?.id)
const tasksOf = grouped<Task>((task) => task.profileId)
const ownConversations = (profileId: string, { conversations }: AgentFacts) => conversationsOf(conversations, profileId).filter((conversation) => conversation.archivedAt == null)
const runsAs = (routine: Routine, profileId: string) => routine.target.kind === 'profile' && routine.target.profileId === profileId
const byLatest = (a: { updatedAt: number }, b: { updatedAt: number }) => b.updatedAt - a.updatedAt
const line = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(' · ')

// Held up on the user itself, or done with its turn and a question or a proposal of its left open.
const asksUser = (conversation: Conversation) => conversationGlyph({ ...conversation, delegation: undefined }, false) === 'awaiting' || conversationAsking(conversation)
// How much of what it handed out waits on the user; what asks the conversation itself does not.
const heldOnUser = (conversation: Conversation) => delegationNeedsInput(conversation) ? (conversation.delegation?.awaiting ?? 0) - (conversation.delegation?.asksCaller ?? 0) : 0

// What a conversation goes by under its agent's name: a task's chat by the task, the home by nothing
// more, being the agent itself.
function namer(profileId: string, facts: AgentFacts): (conversation: Conversation) => string | null {
  const taskOf = new Map(tasksOf(facts.tasks, profileId).flatMap((task) => task.conversationId ? [[task.conversationId, task] as const] : []))
  return (conversation) => taskOf.get(conversation.id)?.title ?? (conversation.id === facts.home ? null : conversation.title)
}

// count: how many things it stands for. label: what the user is to do. title: about what.
export type AgentWaiting = {
  key: string; kind: 'conversation' | 'task' | 'handedOut' | 'review'; count: number; label: string; title: string | null
  target: AgentStatusTarget; updatedAt: number
}

// All of an agent's that waits on the user, the latest first. A task given to it that is back for
// acceptance is the board's to say; one it handed out itself is told of in its chat.
export function agentWaiting(profileId: string, facts: AgentFacts): AgentWaiting[] {
  const named = namer(profileId, facts)
  const own = ownConversations(profileId, facts)
  const asking = own.filter(asksUser)
  const asked = new Set(asking.map((conversation) => conversation.id))
  const conversationTarget = ({ id }: Conversation): AgentStatusTarget => ({ kind: 'conversation', id })
  return [
    ...asking.map((conversation): AgentWaiting => {
      const request = openRequestOf(conversation)
      const label = t(request?.kind === 'question' && !isProposalRequest(request.requestId) ? 'AgentStatus.answer' : 'AgentStatus.confirm')
      return { key: conversation.id, kind: 'conversation', count: 1, label, title: request?.title || named(conversation), target: conversationTarget(conversation), updatedAt: conversation.updatedAt }
    }),
    ...tasksOf(facts.tasks, profileId).filter((task) => task.status === 'running' && task.awaitingInput && !(task.conversationId && asked.has(task.conversationId)))
      .map((task): AgentWaiting => ({ key: `task:${task.id}`, kind: 'task', count: 1, label: t('AgentStatus.answer'), title: task.title, target: { kind: 'task', id: task.id }, updatedAt: task.updatedAt })),
    ...own.flatMap((conversation): AgentWaiting[] => {
      const count = heldOnUser(conversation)
      return count > 0 ? [{ key: `handed:${conversation.id}`, kind: 'handedOut', count, label: t('AgentStatus.confirm'), title: named(conversation), target: conversationTarget(conversation), updatedAt: conversation.updatedAt }] : []
    }),
    ...own.flatMap((conversation): AgentWaiting[] => {
      const count = conversation.delegation?.review ?? 0
      return count > 0 ? [{ key: `review:${conversation.id}`, kind: 'review', count, label: t('AgentStatus.toReview', { count }), title: named(conversation), target: conversationTarget(conversation), updatedAt: conversation.updatedAt }] : []
    })
  ].sort(byLatest)
}

// Its conversations at work, the latest first; one held up on the user is not among them, and what
// asks a conversation itself is its to answer, so it reads as at work.
export function agentWorking(profileId: string, facts: AgentFacts): Conversation[] {
  return ownConversations(profileId, facts).filter((conversation) => !asksUser(conversation) && heldOnUser(conversation) === 0)
    .map((conversation) => conversation.delegation?.awaiting ? { ...conversation, delegation: { ...conversation.delegation, awaiting: 0 } } : conversation)
    .filter((conversation) => conversationGlyph(conversation, false) === 'running').sort(byLatest)
}

// What it is doing there, in a few words; null where there is nothing to add to that it runs.
export function workingOn(profileId: string, facts: AgentFacts, conversation: Conversation): string | null {
  return conversationActivity(conversation, conversation.agent)?.detail || namer(profileId, facts)(conversation)
}

// What is booked: a wake-up of its own, or the next run of a routine that runs it.
export type AgentUpcoming =
  | { kind: 'wake'; key: string; at: number; run: ScheduledRun; conversationId: string; note: string }
  | { kind: 'routine'; key: string; at: number; routine: Routine }

export function agentUpcoming(profileId: string, facts: AgentFacts): AgentUpcoming[] {
  const own = new Set(ownConversations(profileId, facts).map((conversation) => conversation.id))
  return [
    ...facts.schedules.flatMap((run): AgentUpcoming[] => {
      const { target } = run
      if (target.kind !== 'conversation' || !isWake(run) || !isScheduleOpen(run) || !own.has(target.conversationId)) return []
      // Past its time it goes once the quota is back.
      return [{ kind: 'wake', key: run.id, at: Math.max(run.notBefore ?? 0, run.resetsAt ?? 0) || run.createdAt, run, conversationId: target.conversationId, note: target.text }]
    }),
    ...facts.routines.flatMap((routine): AgentUpcoming[] => routine.enabled && routine.nextRunAt !== null && runsAs(routine, profileId)
      ? [{ kind: 'routine', key: routine.id, at: routine.nextRunAt, routine }] : [])
  ].sort((a, b) => a.at - b.at)
}

export function agentStatus(profileId: string, facts: AgentFacts, now: number): AgentStatus {
  const own = ownConversations(profileId, facts)
  const unread = own.some((conversation) => facts.unseen[conversation.id]) || facts.routines.some((routine) => runsAs(routine, profileId) && routine.unread > 0)
  // One put away counts too: the agent was used.
  const latest = [...conversationsOf(facts.conversations, profileId), ...tasksOf(facts.tasks, profileId)].reduce<number | null>((max, { updatedAt }) => Math.max(max ?? updatedAt, updatedAt), null)
  const said = (state: AgentState, text: string, target: AgentStatusTarget | null): AgentStatus => ({ state, text, unread, latest, target })
  const several: AgentStatusTarget = { kind: 'section', section: 'work' }

  const waiting = agentWaiting(profileId, facts)
  const [asked] = waiting
  if (asked) {
    const count = waiting.reduce((sum, each) => sum + each.count, 0)
    const target = waiting.length === 1 ? asked.target : several
    if (waiting.every((each) => each.kind === 'review')) return said('awaiting', t('AgentStatus.toReview', { count }), target)
    return said('awaiting', count === 1 ? line(asked.label, asked.title) : t('AgentStatus.waiting', { count }), target)
  }
  const working = agentWorking(profileId, facts)
  const [first] = working
  if (first) {
    const head = working.length > 1 ? t('AgentStatus.runningMany', { count: working.length }) : conversationState(first).label
    return said('running', line(head, workingOn(profileId, facts, first)), working.length === 1 ? { kind: 'conversation', id: first.id } : several)
  }
  const [next] = agentUpcoming(profileId, facts)
  if (next) {
    const at = scheduleTime(next.at, now)
    return next.kind === 'wake' ? said('scheduled', t('AgentStatus.wake', { at }), { kind: 'conversation', id: next.conversationId })
      : said('scheduled', next.routine.patrol ? t('AgentStatus.patrol', { at }) : t('AgentStatus.routine', { at, title: next.routine.title }), { kind: 'section', section: 'routines' })
  }
  return said('idle', latest === null ? t('AgentStatus.unused') : t('AgentStatus.idle', { ago: timeAgo(latest, now) }), null)
}

export function useAgentFacts(profile: AgentProfile | null): AgentFacts {
  const conversations = useCore((s) => s.conversations)
  const tasks = useCore((s) => s.tasks)
  const schedules = useCore((s) => s.schedules)
  const routines = useCore((s) => s.routines)
  const unseen = useCore((s) => s.unseen)
  const homes = useAgentHomeSupported()
  const home = homes && profile ? agentHome(profile, conversations)?.id ?? null : null
  return useMemo(() => ({ conversations, tasks, schedules, routines, unseen, home }), [conversations, tasks, schedules, routines, unseen, home])
}

// The same, live from this window's store.
export function useAgentStatus(profile: AgentProfile, now: number): AgentStatus {
  const facts = useAgentFacts(profile)
  return useMemo(() => agentStatus(profile.id, facts, now), [profile.id, facts, now])
}
