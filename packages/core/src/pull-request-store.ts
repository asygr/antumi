import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { PullRequestLink } from '@antumi/protocol'

const LinkRow = z.object({ data: z.string() })
const SuppressedRow = z.object({ suppressed: z.string() })
const Suppressed = z.array(z.number().int().positive())

// The pull requests of tasks and of plain conversations, one per owner and repo, as core last knew
// them. A number the user cut loose stays on the row without a link, so that looking the branch up
// never attaches it again. The schema is migrated by TaskStore before this connection opens.
export class PullRequestStore {
  private readonly db: DatabaseSync

  constructor(file: string) {
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000')
  }

  close(): void { this.db.close() }

  private links(where: string, ...values: string[]): PullRequestLink[] {
    return this.db.prepare(`SELECT data FROM owned_pull_requests WHERE data <> '' AND ${where} ORDER BY owner, repo_path`).all(...values)
      .map((row) => PullRequestLink.parse(JSON.parse(LinkRow.parse(row).data)))
  }

  get(owner: string, repoPath: string): PullRequestLink | null {
    return this.links('owner = ? AND repo_path = ?', owner, repoPath)[0] ?? null
  }

  list(owner: string): PullRequestLink[] {
    return this.links('owner = ?', owner)
  }

  all(): PullRequestLink[] {
    return this.links('1')
  }

  // Every link whose pull request the host still has open, for the sweep that follows them.
  open(): PullRequestLink[] {
    return this.links("ifnull(json_extract(data, '$.status.state'), 'open') = 'open'")
  }

  put(link: PullRequestLink): void {
    const [table, owner] = link.of ? ['conversation_pull_requests', 'conversation_id'] : ['pull_requests', 'task_id']
    this.db.prepare(`INSERT INTO ${table}(${owner}, repo_path, data) VALUES (?, ?, ?) ON CONFLICT(${owner}, repo_path) DO UPDATE SET data = excluded.data`)
      .run(link.taskId, link.repoPath, JSON.stringify(PullRequestLink.parse(link)))
  }

  suppressed(owner: string, repoPath: string): number[] {
    const row = this.db.prepare('SELECT suppressed FROM owned_pull_requests WHERE owner = ? AND repo_path = ?').get(owner, repoPath)
    return row ? Suppressed.parse(JSON.parse(SuppressedRow.parse(row).suppressed)) : []
  }

  // Forgets the link and keeps its number out of the owner's way from now on.
  unlink(owner: string, repoPath: string): void {
    const link = this.get(owner, repoPath)
    if (!link) return
    const suppressed = JSON.stringify([...new Set([...this.suppressed(owner, repoPath), link.number])])
    const [table, column] = link.of ? ['conversation_pull_requests', 'conversation_id'] : ['pull_requests', 'task_id']
    this.db.prepare(`UPDATE ${table} SET data = '', suppressed = ? WHERE ${column} = ? AND repo_path = ?`).run(suppressed, owner, repoPath)
  }

  // A conversation became a task's: what it had is the task's now, unless the task has one there.
  adopt(conversationId: string, taskId: string): boolean {
    const links = this.list(conversationId)
    for (const { of: _of, found: _found, ...link } of links) if (!this.get(taskId, link.repoPath)) this.put({ ...link, taskId })
    if (links.length > 0) this.db.prepare('DELETE FROM conversation_pull_requests WHERE conversation_id = ?').run(conversationId)
    return links.length > 0
  }
}
