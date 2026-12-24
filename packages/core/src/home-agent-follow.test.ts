import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentProfile } from '@antumi/protocol'
import { AgentProfileService } from './agent-profile-service'
import { AgentProfileStore } from './agent-profile-store'
import { AttachmentStore } from './attachment-store'
import { ConversationService } from './conversation-service'
import { ConversationStore } from './conversation-store'
import { fakeChatDaemon } from './fake-chat-agent'
import { ProjectRegistry } from './project-registry'
import { TaskStore } from './task-store'

describe('a home conversation follows its agent\'s model', () => {
  let root: string
  let tasks: TaskStore
  let conversations: ConversationStore
  let projects: ProjectRegistry
  let daemon: ReturnType<typeof fakeChatDaemon>
  let chats: ConversationService
  let profiles: AgentProfileService
  let worker: AgentProfile
  let home: string
  const optionOf = (name: string) => {
    const { args } = daemon.spawns.at(-1)!
    return args.includes(name) ? args[args.indexOf(name) + 1] : null
  }
  const save = (fields: Partial<AgentProfile>) => { worker = profiles.save({ ...worker, ...fields }, worker.id) }
  const restart = async () => {
    if (chats.get(home).sessionId) await chats.stop(home)
    await chats.continue(home)
  }

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'antumi-home-follow-')))
    const db = path.join(root, 'antumi.db')
    tasks = new TaskStore(db); conversations = new ConversationStore(db); projects = new ProjectRegistry(db)
    daemon = fakeChatDaemon()
    chats = new ConversationService(conversations, daemon, path.join(root, 'sessions'), () => {}, projects, new AttachmentStore(path.join(root, 'attachments')))
    profiles = new AgentProfileService(new AgentProfileStore(db), chats, { profile: () => {}, call: () => {} })
    chats.setProfiles((id) => profiles.saved(id))
    daemon.deliver = (event) => {
      if (event.event === 'data') chats.handleData(event)
      else if (event.event === 'exit') chats.handleExit(event.sessionId, event.exitCode)
    }
    const efforts = ['low', 'medium', 'high']
    vi.spyOn(chats, 'chatCatalog').mockResolvedValue({ models: [
      { id: 'default', label: 'Default', description: null, isDefault: true, efforts }, { id: 'sonnet', label: 'Sonnet', description: null, isDefault: false, efforts }, { id: 'haiku', label: 'Haiku', description: null, isDefault: false, efforts: [] }
    ], source: 'probe', complete: true })
    worker = profiles.save({ name: 'Worker', agent: 'claude', capability: 'develop', instructions: 'Ship it.', model: 'sonnet', effort: 'low' })
    home = (await profiles.openHome(worker.id)).id
    await chats.continue(home)
  })
  afterEach(async () => {
    await profiles.close(); projects.close(); conversations.close(); tasks.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('starts next on the model and effort the user has since given the agent', async () => {
    expect([optionOf('--model'), optionOf('--effort')]).toEqual(['sonnet', 'low'])
    save({ effort: 'high' })
    await restart()
    expect([optionOf('--model'), optionOf('--effort')]).toEqual(['sonnet', 'high'])
    save({ model: 'haiku', effort: null })
    await restart()
    expect([optionOf('--model'), optionOf('--effort')]).toEqual(['haiku', null])
    save({ model: null })
    await restart()
    expect(optionOf('--model')).toBeNull()
  })

  it('keeps what the user picked in the conversation while the agent\'s own stays', async () => {
    await chats.stop(home)
    conversations.setChatOptions(home, { claude: { model: 'default', effort: 'high' } })
    save({ instructions: 'Review first.' })
    await restart()
    expect([optionOf('--model'), optionOf('--effort')]).toEqual(['default', 'high'])
    // An effort alone is for the agent's model, not for another the user picked here.
    save({ effort: 'medium' })
    await restart()
    expect([optionOf('--model'), optionOf('--effort')]).toEqual(['default', 'high'])
  })

  it('takes no model of a provider the conversation is not on', async () => {
    save({ modelProvider: 'other', model: 'glm', effort: null })
    await restart()
    expect([optionOf('--model'), optionOf('--effort')]).toEqual(['sonnet', 'low'])
  })
})
