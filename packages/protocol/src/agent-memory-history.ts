import { z } from 'zod'
import { AgentMemory, AgentMemorySource, MemoryOrigin, memoryCapacity, memoryUse } from './agent-memory'

// What was done to a saved agent's entries in use, so the user can see it afterwards and take any
// of it back (feature agent-memory-history). Kept by core for the user alone: no tool an agent has
// reads it or undoes from it.

export const MEMORY_HISTORY_DAYS = 90
export const MAX_MEMORY_HISTORY = 500

// An entry as it read then, whole enough to put back.
export const MemorySnapshot = AgentMemory.pick({ id: true, project: true, text: true, origin: true, source: true, quote: true, createdAt: true })
export type MemorySnapshot = z.infer<typeof MemorySnapshot>

export function memorySnapshot({ id, project, text, origin, source, quote, createdAt }: MemorySnapshot): MemorySnapshot {
  return { id, project, text, origin, source, ...(quote === undefined ? {} : { quote }), createdAt }
}

// One entry's part in an action. before null: it came into use; after null: it went; both: its
// words or its scope changed. An entry that waits for the user is in neither.
export const MemoryChange = z.object({ before: MemorySnapshot.nullable(), after: MemorySnapshot.nullable() })
export type MemoryChange = z.infer<typeof MemoryChange>

// change: an entry written, rewritten or dropped. accept: the user put a waiting entry to use.
// clear: the user cleared the memory. undo: the user took back the record named by undoes.
export const MEMORY_HISTORY_KINDS = ['change', 'accept', 'clear', 'undo'] as const
export const MemoryHistoryKind = z.enum(MEMORY_HISTORY_KINDS)
export type MemoryHistoryKind = z.infer<typeof MemoryHistoryKind>

// One action, with every entry it changed. origin and source: whose doing it was, as on an entry;
// of an accepted entry, who wrote it. undoneAt: when it was taken back, which it is only once.
export const MemoryHistoryRecord = z.object({
  id: z.number().int(),
  profileId: z.string(),
  at: z.number(),
  kind: MemoryHistoryKind.catch('change'),
  origin: MemoryOrigin.catch('agent'),
  source: AgentMemorySource.nullable(),
  changes: z.array(MemoryChange),
  undoes: z.number().int().nullable(),
  undoneAt: z.number().nullable()
})
export type MemoryHistoryRecord = z.infer<typeof MemoryHistoryRecord>

// Why part of an action was left as it is. gone: the entry it added or rewrote is no longer in
// use. changed: that entry was changed again since. present: the entry it removed is back already.
// duplicate: its scope keeps the same words in another entry, in use or waiting.
export const MemoryUndoSkip = z.enum(['gone', 'changed', 'present', 'duplicate'])
export type MemoryUndoSkip = z.infer<typeof MemoryUndoSkip>

// change: the part of the undone record that was left.
export const SkippedMemoryChange = z.object({ change: MemoryChange, reason: MemoryUndoSkip.catch('changed') })
export type SkippedMemoryChange = z.infer<typeof SkippedMemoryChange>

// record: the undo as history keeps it, whose changes are what it did; null when all was skipped,
// which leaves the memory and the record as they were.
export const MemoryUndoResult = z.object({ record: MemoryHistoryRecord.nullable(), skipped: z.array(SkippedMemoryChange) })
export type MemoryUndoResult = z.infer<typeof MemoryUndoResult>

// full: what it puts back does not fit project's scope, so nothing is done.
export type MemoryUndoPlan =
  | { kind: 'undone' }
  | { kind: 'full'; project: string | null; needed: number; capacity: number }
  | { kind: 'plan'; steps: MemoryChange[]; skipped: SkippedMemoryChange[] }

type Kept = Pick<AgentMemory, 'id' | 'project' | 'text' | 'status'> & MemorySnapshot

// What undoing a record does to the agent's entries as they are now, any record and not only the
// latest: each change is turned round where nothing touched its entry since, and skipped where
// something did. A step's before is the entry as it is now, its after as it will read. Entries go
// first, so that what they held in words and room is free for what comes back.
export function planMemoryUndo(record: Pick<MemoryHistoryRecord, 'changes' | 'undoneAt'>, memories: readonly Kept[]): MemoryUndoPlan {
  if (record.undoneAt !== null) return { kind: 'undone' }
  const next = new Map(memories.map((memory) => [memory.id, memory]))
  const steps: MemoryChange[] = []
  const skipped: SkippedMemoryChange[] = []
  const taken = (entry: MemorySnapshot) => [...next.values()].some((each) => each.id !== entry.id && each.project === entry.project && each.text === entry.text)
  const order = (change: MemoryChange) => (change.after === null ? 2 : change.before === null ? 0 : 1)
  for (const change of [...record.changes].sort((a, b) => order(a) - order(b))) {
    const { before, after } = change
    const skip = (reason: MemoryUndoSkip) => { skipped.push({ change, reason }) }
    if (after) {
      const now = next.get(after.id)
      if (!now || now.status !== 'active') skip('gone')
      else if (now.text !== after.text || now.project !== after.project) skip('changed')
      else if (!before) {
        next.delete(now.id)
        steps.push({ before: memorySnapshot(now), after: null })
      } else if (taken(before)) skip('duplicate')
      else {
        next.set(now.id, { ...before, status: 'active' })
        steps.push({ before: memorySnapshot(now), after: before })
      }
    } else if (before) {
      if (next.has(before.id)) skip('present')
      else if (taken(before)) skip('duplicate')
      else {
        next.set(before.id, { ...before, status: 'active' })
        steps.push({ before: null, after: before })
      }
    }
  }
  const kept = [...next.values()]
  for (const project of new Set(steps.flatMap((step) => (step.after ? [step.after.project] : [])))) {
    const needed = memoryUse(kept, project)
    const capacity = memoryCapacity(project)
    if (needed > capacity && needed > memoryUse(memories, project)) return { kind: 'full', project, needed, capacity }
  }
  return { kind: 'plan', steps, skipped }
}
