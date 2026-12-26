import '../test-dom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { hostStatus } from '../backend-location-labels'
import { shownHosts, useShownHosts } from '../host-filter'
import { coreOf, removeHost } from '../hosts'
import { setLocale } from '../i18n'
import { usePreferences } from '../preferences'
import { container, elements, handler } from '../test-dom'
import { renderToStaticMarkup } from '../test-host'
import { tellHosts, told } from '../test-hosts-told'
import { BOX, connected, HERE } from '../test-two-hosts'
import { BackendLocationMenu, BackendLocationMenuItems } from './BackendLocationMenu'

vi.mock('zustand', async (importOriginal) => {
  const zustand = await importOriginal<typeof import('zustand')>()
  const live = <T>(initializer: StateCreator<T>) => {
    const store = zustand.create(initializer)
    return Object.assign((selector?: (state: T) => unknown) => selector ? selector(store.getState()) : store.getState(), store)
  }
  return { ...zustand, create: <T>(initializer?: StateCreator<T>) => initializer ? live(initializer) : live }
})

const again = told('ssh:other-alias', 'off', { on: true, sameAs: BOX })
const menu = () => renderToStaticMarkup(createElement(BackendLocationMenu))
beforeEach(() => setLocale('zh-CN'))
afterEach(() => tellHosts())

it('counts a computer once, however many ways it is reached', () => {
  tellHosts(told(HERE), told(BOX), again)
  expect(menu()).toContain('已连接 2/2')
  // The dot is for one that needs looking at.
  expect(menu()).not.toContain('agent-status-dot')
  tellHosts(told(HERE), told(BOX, 'interrupted'), again)
  expect(menu()).toContain('已连接 1/2')
  tellHosts(told(HERE, 'off', { on: false }), told(BOX), again)
  expect(menu()).toContain('服务器 dev@box.example.com')
})

it('says in its row which computer it is', () => {
  tellHosts(told(HERE), told(BOX), again)
  expect(hostStatus(again)).toBe('和「服务器 dev@box.example.com」是同一台电脑')
})

describe('the project and chat filter in the menu', () => {
  const NAS = told('ssh:nas', 'off', { on: false })
  const rows = (hidden: string[] = [], hosts = [told(HERE), told(BOX)]) =>
    renderToStaticMarkup(createElement(BackendLocationMenuItems, {
      hosts,
      filter: shownHosts([HERE, BOX], hidden),
      onManage: () => {}
    }))
  const checked = (html: string) => [...html.matchAll(/role="menuitemcheckbox"[^>]*aria-checked="true"/g)]
  const unchecked = (html: string) => [...html.matchAll(/role="menuitemcheckbox"[^>]*aria-checked="false"/g)]

  beforeEach(() => {
    connected(HERE)
    connected(BOX)
    tellHosts(told(HERE), told(BOX))
    usePreferences.setState(usePreferences.getInitialState(), true)
  })
  afterEach(() => {
    removeHost(BOX)
    coreOf(HERE).setState({ attentionSummaryMode: null, rpc: null, connection: 'connecting' })
    tellHosts()
    usePreferences.setState(usePreferences.getInitialState(), true)
  })

  it('checks every computer by default, keeping each one’s state', () => {
    const html = rows()
    expect(html).toContain('筛选项目和对话')
    expect(html).toContain('全部电脑')
    expect(checked(html)).toHaveLength(3)
    expect(unchecked(html)).toHaveLength(0)
    expect(html.match(/已连接/g)).toHaveLength(2)
    expect(html).toContain('管理运行位置…')
  })

  it('shows only the computers checked, and lets the last one shown stay checked', () => {
    const html = rows([HERE])
    expect(checked(html)).toHaveLength(1)
    expect(unchecked(html)).toHaveLength(2)
    // The one still shown cannot be left out; the hidden one can be checked again.
    expect(html).toMatch(/role="menuitemcheckbox" aria-checked="true" aria-disabled="true"[^>]*>(?:(?!<\/button>).)*box/s)
    expect(html).toMatch(/role="menuitemcheckbox" aria-checked="false"[^>]*>(?:(?!<\/button>).)*本机/s)
  })

  it('still says why a computer cannot be filtered, and disables its row', () => {
    const alias = told('ssh:other', 'up', { sameAs: BOX })
    const html = rows([], [told(HERE), told(BOX), NAS, alias])
    // The off computer is unchecked and its row disabled, as is the alias of a computer already listed.
    expect(html).toMatch(/role="menuitemcheckbox" aria-checked="false"[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*服务器 nas/s)
    expect(html).toMatch(/role="menuitemcheckbox" aria-checked="true"[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*同一台电脑/s)
    expect(html).toContain('未连接')
  })

  it('toggles a computer as it is clicked', () => {
    function Harness() {
      const filter = useShownHosts('conversationHiddenHosts')
      return createElement(BackendLocationMenuItems, { hosts: [told(HERE), told(BOX)], filter, onManage: () => {} })
    }
    const place = container()
    const root = createRoot(place.element)
    const draw = () => act(() => root.render(createElement(Harness)))
    const boxes = () => elements(place.node, (element) => element.getAttribute('role') === 'menuitemcheckbox')
    draw()
    const local = boxes().find((element) => element.textContent.includes('本机'))
    if (!local) throw new Error('no local row')
    act(() => handler(local, 'onClick')({}))
    expect(usePreferences.getState().conversationHiddenHosts).toEqual([HERE])
    draw()
    expect(boxes().find((element) => element.textContent.includes('全部电脑'))?.getAttribute('aria-checked')).toBe('false')
    expect(boxes().find((element) => element.textContent.includes('本机'))?.getAttribute('aria-checked')).toBe('false')
    // Clicking it again brings it back.
    const hidden = boxes().find((element) => element.textContent.includes('本机'))
    if (!hidden) throw new Error('no local row')
    act(() => handler(hidden, 'onClick')({}))
    expect(usePreferences.getState().conversationHiddenHosts).toEqual([])
    draw()
    expect(boxes().find((element) => element.textContent.includes('全部电脑'))?.getAttribute('aria-checked')).toBe('true')
    act(() => root.unmount())
  })
})
