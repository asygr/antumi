import { useRef, useState } from 'react'
import type { ConnectedHost } from '../../../shared/backend-location'
import { hostLabel, hostLevel, hostStatus } from '../backend-location-labels'
import { useBackendLocation } from '../backend-location-state'
import { showEveryHost, showHost, useShownHosts, type ShownHosts } from '../host-filter'
import { setSettingsOpen } from '../window-store'
import { t } from '../i18n'
import { ContextMenu, MenuCheckboxItem, type MenuPoint } from './ContextMenu'
import { CheckIcon, ChevronDownIcon, CloudIcon, GearIcon } from './icons'
import { HostIcon } from './HostIcon'
import { StatusDot } from './RowStatus'
import './backend-location-menu.css'
import { labelValue } from '../text-punctuation'

function openLocationSettings(): void {
  useBackendLocation.setState({ open: null })
  setSettingsOpen(true, 'backend-location')
}

// The one that most needs looking at: what the closed menu's dot says.
const URGENCY = ['danger', 'warning', 'progress', 'ok', 'muted'] as const

// Checkboxes for the computers shown in projects and chats, with each one's state as before. The
// menu stays open so more than one can be changed; the last one shown cannot be left out.
export function BackendLocationMenuItems({ hosts, filter, onManage }: { hosts: readonly ConnectedHost[]; filter: ShownHosts; onManage: () => void }) {
  return (
    <>
      <div className="backend-location-menu-head-title">{t('BackendLocation.title')}</div>
      <div className="menu-label backend-location-menu-filter-label">{t('BackendLocation.filterProjectsAndChats')}</div>
      <MenuCheckboxItem
        label={t('HostMark.allComputers')}
        checked={!filter.narrowed}
        disabled={filter.hosts.length < 2}
        onSelect={() => showEveryHost('conversationHiddenHosts')}
      />
      <div className="menu-separator" role="separator" />
      {hosts.map((host) => {
        // A second address of the same computer shows that computer's data, so it follows its lead.
        const represented = host.sameAs ?? host.key
        const listed = filter.hosts.includes(represented)
        const checked = listed && filter.shown.includes(represented)
        const locked = checked && filter.shown.length === 1
        const selectable = listed && host.sameAs === undefined && !locked
        return (
          <button
            key={host.key}
            type="button"
            role="menuitemcheckbox"
            aria-checked={checked}
            aria-disabled={locked || undefined}
            className="menu-item backend-location-menu-host"
            disabled={!listed || host.sameAs !== undefined}
            onClick={() => {
              if (selectable) showHost('conversationHiddenHosts', filter, host.key, !checked)
            }}
          >
            <span className="menu-item-icon" aria-hidden="true"><HostIcon kind={host.location.kind} /></span>
            <span className="chat-picker-item-text">
              <span className="chat-picker-item-label" title={hostLabel(host)}>{hostLabel(host)}</span>
              <StatusDot status={{ text: hostStatus(host), level: hostLevel(host) }} />
            </span>
            {checked && <span className="menu-check"><CheckIcon /></span>}
          </button>
        )
      })}
      <div className="menu-separator" role="separator" />
      <button type="button" role="menuitem" className="menu-item" onClick={onManage}>
        <span className="menu-item-icon" aria-hidden="true"><GearIcon /></span>
        <span className="chat-picker-item-text">
          <span className="chat-picker-item-label">{t('BackendLocation.manage')}</span>
        </span>
      </button>
    </>
  )
}

// The hosts at the top of the main menu, each with how it fares and whether projects and chats show
// it: choosing one filters the conversation list, while the settings page is reached from below.
export function BackendLocationMenu({ compact = false }: { compact?: boolean }) {
  const hosts = useBackendLocation((s) => s.hosts)
  const filter = useShownHosts('conversationHiddenHosts')
  const [at, setAt] = useState<MenuPoint | null>(null)
  const [menuWidth, setMenuWidth] = useState<number | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  // Only this machine: there is nothing to tell apart.
  if (hosts.length <= 1) return null

  // One that is the same computer as another is not one more to connect; its row says what it is.
  const on = hosts.filter((host) => host.on && host.sameAs === undefined)
  const single = on.length === 1 ? on[0] : undefined
  const label = single ? hostLabel(single) : t('BackendLocation.connectedCount', { up: on.filter(({ state }) => state === 'up').length, on: on.length })
  const level = URGENCY.find((each) => on.some((host) => hostLevel(host) === each)) ?? 'muted'
  const open = () => {
    const box = button.current?.getBoundingClientRect()
    if (!box) return
    // As wide as the bar that opened it, so the two read as one column rather than a narrow card.
    setMenuWidth(compact ? null : box.width)
    setAt({ x: box.left, y: box.bottom + 4 })
  }
  return (
    <>
      <button
        ref={button}
        type="button"
        className="inbox-entry backend-location-menu"
        data-compact={compact || undefined}
        aria-haspopup="menu"
        aria-expanded={at !== null}
        aria-label={labelValue(t('BackendLocation.title'), label)}
        title={labelValue(t('BackendLocation.title'), label)}
        onClick={() => (at ? setAt(null) : open())}
      >
        {single ? <HostIcon kind={single.location.kind} /> : <CloudIcon />}
        {!compact && (
          <>
            <span className="backend-location-menu-label">{label}</span>
            {level !== 'ok' && <span className="agent-status backend-location-menu-state" data-level={level} aria-hidden="true"><span className="agent-status-dot" /></span>}
            <ChevronDownIcon />
          </>
        )}
      </button>
      {!compact && <div className="backend-location-menu-divider" role="separator" />}
      {at && (
        <ContextMenu at={at} align="start" above={false} trigger={button.current} width={menuWidth ?? undefined} label={t('BackendLocation.title')} onClose={() => setAt(null)}>
          <BackendLocationMenuItems hosts={hosts} filter={filter} onManage={() => { setAt(null); openLocationSettings() }} />
        </ContextMenu>
      )}
    </>
  )
}
