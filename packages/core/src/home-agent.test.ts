import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentUpdateMessage, hasRenewedHomeNote, withoutMessageNotes, type AgentProfile } from '@antumi/protocol'
import { AgentProfileService } from './agent-profile-service'
import { AgentProfileStore } from './agent-profile-store'
import { AttachmentStore } from './attachment-store'
import { ConversationService } from './conversation-service'
import { ConversationStore } from './conversation-store'
import { fakeChatDaemon } from './fake-chat-agent'
import { ProjectRegistry } from './project-registry'
import { TaskStore } from './task-store'

describe('a saved agent\'s home conversation', () => {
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

  // Core over the same database and daemon, as it is once started again.
  const serve = () => {
    chats = new ConversationService(conversations, daemon, path.join(root, 'sessions'), () => {}, projects, new AttachmentStore(path.join(root, 'attachments')))
    profiles = new AgentProfileService(new AgentProfileStore(path.join(root, 'antumi.db')), chats, { profile: () => {}, call: () => {} })
    chats.setProfiles((id) => profiles.saved(id))
    daemon.deliver = (event) => {
      if (event.event === 'data') chats.handleData(event)
      else if (event.event === 'exit') chats.handleExit(event.sessionId, event.exitCode)
    }
    const efforts = ['low', 'medium', 'high']
    vi.spyOn(chats, 'chatCatalog').mockResolvedValue({ models: [
      { id: 'default', label: 'Default', description: null, isDefault: true, efforts }, { id: 'sonnet', label: 'Sonnet', description: null, isDefault: false, efforts }, { id: 'haiku', label: 'Haiku', description: null, isDefault: false, efforts: [] }
    ], source: 'probe', complete: true })
  }
  const reopen = async () => {
    await profiles.close()
    serve()
    await chats.reconcile((await daemon.request('list', {})).sessions)
  }
  // The messages the home's running agent was sent.
  const sent = () => daemon.written(chats.get(home).sessionId!).flatMap((frame) => {
    const message = typeof frame === 'object' && frame !== null && Reflect.get(frame, 'type') === 'user' ? Reflect.get(frame, 'message') : null
    return message ? [String(Reflect.get(message, 'content'))] : []
  })
  const say = async (text: string) => {
    await chats.send(home, text)
    await expect.poll(() => chats.agentIdle(home)).toBe(true)
    return sent().at(-1)
  }
  const update = (text: string) => agentUpdateMessage({ name: worker.name, instructions: worker.instructions }, text)

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'antumi-home-follow-')))
    const db = path.join(root, 'antumi.db')
    tasks = new TaskStore(db); conversations = new ConversationStore(db); projects = new ProjectRegistry(db)
    daemon = fakeChatDaemon()
    serve()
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

  describe('being told of an edit', () => {
    beforeEach(async () => { await say('first') })

    it('says it with the next message though core started again since, and once', async () => {
      save({ name: 'Shipper', instructions: 'Review first.' })
      await restart()
      await reopen()
      expect(await say('second')).toBe(update('second'))
      expect(await say('third')).toBe('third')
      await reopen()
      await restart()
      expect(await say('fourth')).toBe('fourth')
    })

    it('says it when core started again before the home did', async () => {
      await chats.stop(home)
      save({ instructions: 'Review first.' })
      await reopen()
      await chats.continue(home)
      expect(await say('second')).toBe(update('second'))
    })

    it('says it again where the message did not go', async () => {
      save({ instructions: 'Review first.' })
      await restart()
      await expect(chats.send(home, 'lost', ['0'.repeat(64)])).rejects.toMatchObject({ reason: 'attachment-not-found' })
      const { request } = daemon
      const failing = vi.spyOn(daemon, 'request').mockImplementation(async (method, params) => {
        if (method === 'write') throw new Error('gone')
        return request(method, params)
      })
      await expect(chats.send(home, 'lost')).rejects.toThrow()
      failing.mockRestore()
      await restart()
      expect(await say('second')).toBe(update('second'))
      expect(await say('third')).toBe('third')
    })

    it('says it again where the queued message that held it was taken back', async () => {
      const { reply } = daemon
      daemon.reply = () => {}
      await chats.send(home, 'working')
      save({ instructions: 'Review first.' })
      await chats.send(home, 'waiting', [], true, false, 'waiting')
      chats.cancelQueued(home, 'waiting')
      daemon.reply = reply
      reply(chats.get(home).sessionId!, 'working')
      await expect.poll(() => chats.agentIdle(home)).toBe(true)
      expect(await say('second')).toBe(update('second'))
      expect(await say('third')).toBe('third')
    })

    it('says nothing of an agent put back as it was before its session heard', async () => {
      const { instructions } = worker
      save({ instructions: 'Review first.' })
      await restart()
      save({ instructions })
      await restart()
      expect(await say('second')).toBe('second')
    })

    it('says nothing to a home from before this was kept until its agent is edited', async () => {
      const forget = () => {
        const db = new DatabaseSync(path.join(root, 'antumi.db'))
        db.exec('DELETE FROM home_agent_told'); db.close()
      }
      forget()
      await reopen()
      expect(await say('second')).toBe('second')
      await restart()
      expect(await say('third')).toBe('third')
      forget()
      save({ instructions: 'Review first.' })
      await restart()
      expect(await say('fourth')).toBe(update('fourth'))
    })

    it('says it again where the message that said it was edited and sent anew', async () => {
      save({ instructions: 'Review first.' })
      await restart()
      await say('second')
      const item = chats.chatPage(home).items.findLast((each) => each.kind === 'user')!
      await chats.rewind(home, item.stageId, item.id, 'second, edited')
      await expect.poll(() => chats.agentIdle(home)).toBe(true)
      expect(sent().at(-1)).toBe(update('second, edited'))
      expect(await say('third')).toBe('third')
    })

    describe('once its session compacted its context', () => {
      const compact = () => daemon.emit(chats.get(home).sessionId!, { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 100_000 } })

      it('says again what a message had told it, once for each compaction', async () => {
        save({ instructions: 'Review first.' })
        await restart()
        expect(await say('second')).toBe(update('second'))
        compact()
        // The compaction is in the chat's log by now, and is not taken for another one.
        await reopen()
        expect(await say('third')).toBe(update('third'))
        await reopen()
        await restart()
        expect(await say('fourth')).toBe('fourth')
        compact()
        expect(await say('fifth')).toBe(update('fifth'))
      })

      it('hears of one that came while core was down', async () => {
        save({ instructions: 'Review first.' })
        await restart()
        await say('second')
        const { deliver } = daemon
        daemon.deliver = () => {}
        compact()
        daemon.deliver = deliver
        await reopen()
        expect(await say('third')).toBe(update('third'))
      })

      it('says nothing where its session has only what it was started with', async () => {
        compact()
        expect(await say('second')).toBe('second')
      })

      it('says who the agent is where it was put back as it was started, as the version between may be remembered', async () => {
        const { name } = worker
        save({ name: 'Shipper' })
        await restart()
        expect(await say('second')).toBe(update('second'))
        compact()
        save({ name })
        await restart()
        expect(await say('third')).toBe(update('third'))
        expect(await say('fourth')).toBe('fourth')
      })
    })

    it('leaves the agent\'s other conversations as they were started', async () => {
      const other = await chats.create('claude', [], true, { profile: profiles.get(worker.id) })
      save({ instructions: 'Review first.' })
      await chats.send(other.id, 'hello')
      expect(daemon.writes.filter((write) => write.sessionId === chats.get(other.id).sessionId).map((write) => JSON.stringify(write.frame)).join()).not.toContain('Review first.')
      expect(conversations.homeTold(other.id)).toBeNull()
    })
  })

  describe('on an agent whose session takes no newer instructions', () => {
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
    const asked = (sessionId: string, method: string) => daemon.written(sessionId).some((frame) => JSON.stringify(frame).includes(`"method":"${method}"`))
    // Answers a Codex start as app-server does, and says how the thread was asked for.
    const opens = async (thread: string) => {
      const sessionId = `pipe-${daemon.spawns.length + 1}`
      const starting = chats.continue(home)
      while (!asked(sessionId, 'initialize')) await settle()
      daemon.emit(sessionId, { id: 'antumi-init', result: {} })
      while (!asked(sessionId, 'thread/start') && !asked(sessionId, 'thread/resume')) await settle()
      const how = asked(sessionId, 'thread/resume') ? 'resumed' : 'started'
      daemon.emit(sessionId, { id: 'antumi-thread', result: { thread: { id: thread }, model: 'gpt-x' } })
      await starting
      return how
    }
    const turn = async (text: string) => {
      await chats.send(home, text)
      const sessionId = chats.get(home).sessionId!
      const inputs = daemon.written(sessionId).flatMap((frame) => {
        const params = typeof frame === 'object' && frame !== null && Reflect.get(frame, 'method') === 'turn/start' ? Reflect.get(frame, 'params') : null
        const input = params ? Reflect.get(params, 'input') : null
        return Array.isArray(input) ? [String(Reflect.get(input[0], 'text'))] : []
      })
      daemon.emit(sessionId, { method: 'turn/started', params: { turn: { id: text } } })
      daemon.emit(sessionId, { method: 'item/completed', params: { item: { type: 'agentMessage', id: `m-${text}`, text: `re: ${text}` } } })
      daemon.emit(sessionId, { method: 'turn/completed', params: { turn: { id: text, status: 'completed', error: null } } })
      await expect.poll(() => chats.agentIdle(home)).toBe(true)
      return inputs.at(-1)!
    }
    beforeEach(async () => {
      worker = profiles.save({ name: 'Coder', agent: 'codex', capability: 'develop', instructions: 'Ship it.' })
      home = (await profiles.openHome(worker.id)).id
      expect(await opens('thread-1')).toBe('started')
      expect(await turn('first')).toBe('first')
      await chats.stop(home)
    })

    it('goes on in a new session, core started again or not, and names the handoff with the next message', async () => {
      save({ instructions: 'Review first.' })
      await reopen()
      expect(await opens('thread-2')).toBe('started')
      // Core goes again before a message does: the new session still hears of the handoff, once.
      await reopen()
      const carried = await turn('second')
      expect(hasRenewedHomeNote(carried)).toBe(true)
      expect(withoutMessageNotes(carried)).toBe('second')
      expect(readFileSync(/移交文件 (\S+?)，/.exec(carried)![1]!, 'utf8')).toContain('first')
      expect(await turn('third')).toBe('third')
      await chats.stop(home)
      expect(await opens('thread-2')).toBe('resumed')
      expect(await turn('fourth')).toBe('fourth')
    })

    it('renews its session once a start that failed is tried again', async () => {
      save({ instructions: 'Review first.' })
      const { request } = daemon
      const failing = vi.spyOn(daemon, 'request').mockImplementation(async (method, params) => {
        if (method === 'spawnPipe') throw new Error('no spawn')
        return request(method, params)
      })
      await expect(chats.continue(home)).rejects.toThrow('no spawn')
      failing.mockRestore()
      await reopen()
      expect(await opens('thread-2')).toBe('started')
      expect(hasRenewedHomeNote(await turn('second'))).toBe(true)
    })

    it('goes on in the session it has where the agent was put back as it was', async () => {
      const { instructions } = worker
      save({ instructions: 'Review first.' })
      save({ instructions })
      expect(await opens('thread-1')).toBe('resumed')
      expect(await turn('second')).toBe('second')
    })
  })
})
