import { Children, isValidElement, type ReactElement, type ReactNode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { Conversation, createRpcClient, RpcRequest, type ProjectChoice, type RpcConnection } from '@antumi/protocol'
import { useConfirmDialog } from '../confirm-dialog'
import { pickFolder } from '../desktop-bridge'
import { t } from '../i18n'
import { ChatProjects } from './ChatProjects'
import { ContextMenu, MenuItem, MenuRadioItem, MenuSubmenu } from './ContextMenu'
import { ProjectPicker } from './ProjectPicker'

const hooks = vi.hoisted(() => {
  const effects = new Map<number, { deps?: readonly unknown[]; cleanup?: () => void }>()
  const pending: (() => void)[] = []
  const values = new Map<number, unknown>()
  const descriptions = new Map<string, ProjectChoice>()
  const state: { rpc: RpcConnection | null } = { rpc: null }
  return { effects, pending, values, descriptions, state, cursor: 0 }
})

vi.hoisted(() => {
  vi.stubGlobal('window', { antumi: undefined, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
  vi.stubGlobal('navigator', { userAgent: 'Mac', platform: 'MacIntel' })
})
vi.mock('react', async (load) => {
  const react = await load<typeof import('react')>()
  return { ...react,
    useState: (initial: unknown) => {
      const index = hooks.cursor++
      if (!hooks.values.has(index)) hooks.values.set(index, typeof initial === 'function' ? initial() : initial)
      return [hooks.values.get(index), (next: unknown) => hooks.values.set(index, typeof next === 'function' ? next(hooks.values.get(index)) : next)]
    },
    useRef: (initial: unknown) => {
      const index = hooks.cursor++
      if (!hooks.values.has(index)) hooks.values.set(index, { current: initial })
      return hooks.values.get(index)
    },
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const index = hooks.cursor++
      const previous = hooks.effects.get(index)
      if (previous && deps && previous.deps?.length === deps.length && deps.every((value, at) => Object.is(value, previous.deps?.[at]))) return
      hooks.pending.push(() => {
        previous?.cleanup?.()
        const cleanup = effect()
        hooks.effects.set(index, { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined })
      })
    }
  }
})
vi.mock('../core-store', () => ({
  useHostKey: () => 'local',
  useCore: (selector: (state: typeof hooks.state) => unknown) => selector(hooks.state),
  usePerform: () => async (action: (rpc: RpcConnection) => Promise<unknown>) => {
    if (!hooks.state.rpc) throw new Error('missing connection')
    return action(hooks.state.rpc)
  }
}))
vi.mock('../host-scope', () => ({ useHostKey: () => 'local' }))
vi.mock('../desktop-bridge', () => ({ canPickFolder: () => true, pickFolder: vi.fn() }))
vi.mock('../project-choices', async (load) => {
  const actual = await load<typeof import('../project-choices')>()
  return { ...actual, useProjectDescriptions: (paths: readonly string[]) => paths.map((path) => hooks.descriptions.get(path) ?? actual.plainProject(path)) }
})

type Row = { children?: ReactNode; className?: string; role?: string; choice?: ProjectChoice; ref?: { current: unknown }; onClick?: () => void; onClose?: () => void; 'aria-checked'?: boolean }
function nodes(tree: ReactNode): Row[] {
  const found: Row[] = []
  Children.forEach(tree, (child) => {
    if (isValidElement<Row>(child)) found.push(child.props, ...nodes(child.props.children))
  })
  return found
}
function collect(tree: ReactNode, out: ReactElement<Record<string, unknown>>[] = []): ReactElement<Record<string, unknown>>[] {
  Children.forEach(tree, (child) => {
    if (isValidElement<Record<string, unknown>>(child)) {
      out.push(child)
      collect(child.props.children as ReactNode, out)
    }
  })
  return out
}
const conversation = Conversation.parse({ id: '11111111-1111-4111-8111-111111111111', title: 'Chat', titleLocked: false, agent: 'codex', workspacePath: '/code/current', projectPaths: ['/code/current'], managedWorkspace: false, sessionId: null, createdAt: 0, updatedAt: 0 })
function renderRaw(target = conversation) {
  hooks.cursor = 0
  const element = ChatProjects({ conversation: target })
  for (const effect of hooks.pending.splice(0)) effect()
  return element
}
function render(target = conversation) {
  return nodes(renderRaw(target))
}
function find(tree: Row[], check: (row: Row) => boolean): Row {
  const row = tree.find(check)
  if (!row) throw new Error('missing menu row')
  return row
}
beforeEach(() => {
  for (const effect of hooks.effects.values()) effect.cleanup?.()
  hooks.effects.clear()
  hooks.values.clear()
  hooks.descriptions.clear()
  hooks.pending.length = 0
  useConfirmDialog.setState({ asking: null })
  vi.mocked(pickFolder).mockReset()
})

it('shows recent sources while copies are still loading, never a copy, and keeps picks through the refresh', async () => {
  const sent: ReturnType<typeof RpcRequest.parse>[] = []
  const client = createRpcClient((wire) => sent.push(RpcRequest.parse(JSON.parse(wire))))
  hooks.state.rpc = { ...client, features: ['conversation-projects', 'project-choices', 'project-suggestions'], close() {}, closed: new Promise(() => {}) }
  const button = find(render(), (row) => row.className === 'chat-projects')
  if (!button.ref) throw new Error('missing trigger ref')
  button.ref.current = { getBoundingClientRect: () => ({ left: 0, top: 100 }) }
  button.onClick?.()
  render()
  const source = { path: '/code/recent', worktree: false, source: null, branch: null }
  const copy = { path: '/worktrees/recent', worktree: true, source: source.path, branch: 'old' }
  for (const request of sent.filter((request) => request.method === 'projects.suggestions')) {
    client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { paths: [source.path, copy.path], choices: [source, copy] } }))
  }
  await vi.waitFor(() => expect(sent.some((request) => request.method === 'projects.describe')).toBe(true))
  const recent = find(render(), (row) => row.role === 'menuitemcheckbox' && nodes(row.children).some((child) => child.choice?.path === source.path))
  expect(recent['aria-checked']).toBe(false)
  recent.onClick?.()
  for (const request of sent.filter((request) => request.method === 'projects.describe')) {
    client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: [{ ...copy, branch: 'new' }] }))
  }
  await new Promise((resolve) => setTimeout(resolve, 0))
  const updated = render()
  expect(updated.some((row) => row.choice?.path === copy.path)).toBe(false)
  expect(find(updated, (row) => row.role === 'menuitemcheckbox' && nodes(row.children).some((child) => child.choice?.path === source.path))['aria-checked']).toBe(true)
  find(updated, (row) => typeof row.onClose === 'function').onClose?.()
  expect(sent.find((request) => request.method === 'conversations.setAdditionalProjects')).toMatchObject({ params: { id: conversation.id, projectPaths: [source.path] } })
})

it('allows replacing the primary project from the chat projects menu', async () => {
  const wrong = '/code/wrong'
  const right = '/code/right'
  const chat = { ...conversation, workspacePath: wrong, projectPaths: [wrong] }
  const sent: ReturnType<typeof RpcRequest.parse>[] = []
  const client = createRpcClient((wire) => sent.push(RpcRequest.parse(JSON.parse(wire))))
  hooks.state.rpc = {
    ...client,
    features: ['conversation-projects', 'conversation-move-project', 'project-choices', 'project-suggestions'],
    close() {},
    closed: new Promise(() => {})
  }
  vi.mocked(pickFolder).mockResolvedValue(right)
  const stopConfirm = useConfirmDialog.subscribe(({ asking }) => {
    asking?.answer(true)
  })
  try {
    const trigger = find(render(chat), (row) => row.className === 'chat-projects')
    if (!trigger.ref) throw new Error('missing trigger ref')
    trigger.ref.current = { getBoundingClientRect: () => ({ left: 0, top: 100 }) }
    trigger.onClick?.()
    render(chat)

    const suggestion = { path: right, worktree: false, source: null, branch: null }
    for (const request of sent.filter((request) => request.method === 'projects.suggestions')) {
      client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { paths: [right], choices: [suggestion] } }))
    }
    await new Promise((resolve) => setTimeout(resolve, 0))

    const elements = collect(renderRaw(chat))
    const menu = elements.find((element) => element.type === ContextMenu)
    expect(menu).toBeDefined()
    const menuElements = collect(menu?.props.children as ReactNode)
    const isAdditionalBrowse = (element: ReactElement<Record<string, unknown>>) =>
      element.type === 'button' && element.props.role === 'menuitem' && element.props.children === t('ChatProjects.chooseFolder')
    const primaryControl = menuElements.find((element) =>
      element.type === ProjectPicker ||
      element.type === MenuSubmenu ||
      element.type === MenuItem ||
      element.type === MenuRadioItem ||
      (element.type === 'button' && element.props.role !== 'menuitemcheckbox' && !isAdditionalBrowse(element))
    )
    expect(primaryControl).toBeDefined()

    if (primaryControl?.type === ProjectPicker) {
      ;(primaryControl.props.onChange as (paths: string[]) => void)([right])
    } else if (primaryControl?.type === MenuSubmenu) {
      ;(primaryControl.props.onOpen as () => void)()
      const openSubmenu = collect(renderRaw(chat)).find((element) => element.type === MenuSubmenu)
      const subItems = collect(openSubmenu?.props.children as ReactNode)
      const choiceItem = subItems.find((element) =>
        (element.type === MenuItem || element.type === MenuRadioItem || element.type === 'button') &&
        nodes(element.props.children as ReactNode).some((child) => child.choice?.path === right)
      )
      if (choiceItem) {
        ;(choiceItem.props.onSelect as (() => void) | undefined)?.()
        ;(choiceItem.props.onClick as (() => void) | undefined)?.()
      } else {
        const browseItem = subItems.find((element) => element.type === MenuItem || element.type === 'button')
        ;(browseItem?.props.onSelect as (() => void) | undefined)?.()
        ;(browseItem?.props.onClick as (() => void) | undefined)?.()
      }
    } else if (primaryControl) {
      ;(primaryControl.props.onSelect as (() => void) | undefined)?.()
      ;(primaryControl.props.onClick as (() => void) | undefined)?.()
      const after = collect(renderRaw(chat))
      const choiceItem = after.find((element) =>
        (element.type === MenuItem || element.type === MenuRadioItem || element.type === 'button') &&
        element.props.role !== 'menuitemcheckbox' &&
        nodes(element.props.children as ReactNode).some((child) => child.choice?.path === right)
      )
      if (choiceItem) {
        ;(choiceItem.props.onSelect as (() => void) | undefined)?.()
        ;(choiceItem.props.onClick as (() => void) | undefined)?.()
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sent.find((request) => request.method === 'conversations.moveToProject')).toMatchObject({
      params: { id: chat.id, projectPath: right }
    })
  } finally {
    stopConfirm()
  }
})

function openMenuFor(target: Conversation) {
  const trigger = find(render(target), (row) => row.className === 'chat-projects')
  if (!trigger.ref) throw new Error('missing trigger ref')
  trigger.ref.current = { getBoundingClientRect: () => ({ left: 0, top: 100 }) }
  trigger.onClick?.()
  return collect(renderRaw(target))
}

function findPrimaryControl(elements: ReactElement<Record<string, unknown>>[]) {
  const menu = elements.find((element) => element.type === ContextMenu)
  expect(menu).toBeDefined()
  const menuElements = collect(menu?.props.children as ReactNode)
  const isAdditionalBrowse = (element: ReactElement<Record<string, unknown>>) =>
    element.type === 'button' && element.props.role === 'menuitem' && element.props.children === t('ChatProjects.chooseFolder')
  return menuElements.find((element) =>
    element.type === ProjectPicker ||
    element.type === MenuSubmenu ||
    element.type === MenuItem ||
    element.type === MenuRadioItem ||
    (element.type === 'button' && element.props.role !== 'menuitemcheckbox' && !isAdditionalBrowse(element))
  )
}

it('keeps the static primary project on legacy cores and when blocked or in a worktree', () => {
  const client = createRpcClient(() => {})
  hooks.state.rpc = { ...client, features: ['conversation-projects', 'project-choices'], close() {}, closed: new Promise(() => {}) }
  expect(findPrimaryControl(openMenuFor(conversation))).toBeUndefined()

  hooks.state.rpc = { ...client, features: ['conversation-projects', 'conversation-move-project', 'project-choices'], close() {}, closed: new Promise(() => {}) }
  const blockedChats: Conversation[] = [
    { ...conversation, sessionId: 's', chat: { turn: 'running' } },
    { ...conversation, taskId: '22222222-2222-4222-8222-222222222222' },
    { ...conversation, delegation: { open: 1, awaiting: 0, writing: false } }
  ]
  for (const blocked of blockedChats) {
    for (const effect of hooks.effects.values()) effect.cleanup?.()
    hooks.effects.clear()
    hooks.values.clear()
    expect(findPrimaryControl(openMenuFor(blocked))).toBeUndefined()
  }

  for (const effect of hooks.effects.values()) effect.cleanup?.()
  hooks.effects.clear()
  hooks.values.clear()
  const [primary] = conversation.projectPaths
  if (!primary) throw new Error('missing primary project')
  hooks.descriptions.set(primary, { path: primary, worktree: true, source: '/code/main', branch: 'feat' })
  expect(findPrimaryControl(openMenuFor(conversation))).toBeUndefined()
})

it('does not move when confirmation is declined, and discards pending additional-project ticks when replacing via folder picker', async () => {
  const wrong = '/code/wrong'
  const right = '/code/right'
  const extra = '/code/extra'
  const chat = { ...conversation, workspacePath: wrong, projectPaths: [wrong] }
  const sent: ReturnType<typeof RpcRequest.parse>[] = []
  const client = createRpcClient((wire) => sent.push(RpcRequest.parse(JSON.parse(wire))))
  hooks.state.rpc = {
    ...client,
    features: ['conversation-projects', 'conversation-move-project', 'project-choices', 'project-suggestions'],
    close() {},
    closed: new Promise(() => {})
  }
  vi.mocked(pickFolder).mockResolvedValue(right)

  let confirmAnswer = false
  const stopConfirm = useConfirmDialog.subscribe(({ asking }) => {
    asking?.answer(confirmAnswer)
  })
  try {
    const initialMenu = openMenuFor(chat)
    for (const request of sent.filter((request) => request.method === 'projects.suggestions')) {
      client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { paths: [extra], choices: [{ path: extra, worktree: false, source: null, branch: null }] } }))
    }
    await new Promise((resolve) => setTimeout(resolve, 0))

    // Tick an additional project before switching primary via folder picker; it must not be applied.
    const extraRow = find(render(chat), (row) => row.role === 'menuitemcheckbox' && nodes(row.children).some((child) => child.choice?.path === extra))
    extraRow.onClick?.()

    const submenu = findPrimaryControl(initialMenu)
    expect(submenu?.type).toBe(MenuSubmenu)
    ;(submenu?.props.onOpen as () => void)()
    const openSubmenu = collect(renderRaw(chat)).find((element) => element.type === MenuSubmenu)
    const browseItem = collect(openSubmenu?.props.children as ReactNode).find((element) => element.type === 'button' && element.props.children === t('ChatProjects.chooseFolder'))
    expect(browseItem).toBeDefined()
    ;(browseItem?.props.onClick as () => void)()

    // Simulate ContextMenu firing onClose when the folder dialog takes focus.
    const menu = collect(renderRaw(chat)).find((element) => element.type === ContextMenu)
    ;(menu?.props.onClose as (() => void) | undefined)?.()

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sent.some((request) => request.method === 'conversations.setAdditionalProjects')).toBe(false)
    expect(sent.some((request) => request.method === 'conversations.moveToProject')).toBe(false)

    // Now confirm and verify moveToProject fires.
    confirmAnswer = true
    const reopened = openMenuFor(chat)
    const reopenedSub = findPrimaryControl(reopened)
    ;(reopenedSub?.props.onOpen as () => void)()
    const reopenedOpen = collect(renderRaw(chat)).find((element) => element.type === MenuSubmenu)
    const reopenedBrowse = collect(reopenedOpen?.props.children as ReactNode).find((element) => element.type === 'button' && element.props.children === t('ChatProjects.chooseFolder'))
    ;(reopenedBrowse?.props.onClick as () => void)()

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sent.find((request) => request.method === 'conversations.moveToProject')).toMatchObject({
      params: { id: chat.id, projectPath: right }
    })
  } finally {
    stopConfirm()
  }
})
