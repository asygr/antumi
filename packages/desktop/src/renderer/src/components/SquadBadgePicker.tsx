import { createElement, useId, type CSSProperties } from 'react'
import { Rocket, ShieldCheck, Orbit, Zap, Mountain, Telescope, Gem, Blocks, Compass, Bot, Feather, FlaskConical, CodeXml, Cpu, Layers, Coffee, Sparkles, Globe, Fish, Waves, Anchor, Crown, Flame, Leaf, Check, Shuffle, type IconNode } from 'lucide'
import type { SquadBadge } from '@antumi/protocol'
import { badgeColors, badgeIcons, randomBadge } from '../squad-badge'
import { t } from '../i18n'

const symbols = { Rocket, ShieldCheck, Orbit, Zap, Mountain, Telescope, Gem, Blocks, Compass, Bot, Feather, FlaskConical, CodeXml, Cpu, Layers, Coffee, Sparkles, Globe, Fish, Waves, Anchor, Crown, Flame, Leaf }
const labels = {
  Rocket: () => t('SquadBadge.Rocket'),
  ShieldCheck: () => t('SquadBadge.ShieldCheck'),
  Orbit: () => t('SquadBadge.Orbit'),
  Zap: () => t('SquadBadge.Zap'),
  Mountain: () => t('SquadBadge.Mountain'),
  Telescope: () => t('SquadBadge.Telescope'),
  Gem: () => t('SquadBadge.Gem'),
  Blocks: () => t('SquadBadge.Blocks'),
  Compass: () => t('SquadBadge.Compass'),
  Bot: () => t('SquadBadge.Bot'),
  Feather: () => t('SquadBadge.Feather'),
  FlaskConical: () => t('SquadBadge.FlaskConical'),
  CodeXml: () => t('SquadBadge.CodeXml'),
  Cpu: () => t('SquadBadge.Cpu'),
  Layers: () => t('SquadBadge.Layers'),
  Coffee: () => t('SquadBadge.Coffee'),
  Sparkles: () => t('SquadBadge.Sparkles'),
  Globe: () => t('SquadBadge.Globe'),
  Fish: () => t('SquadBadge.Fish'),
  Waves: () => t('SquadBadge.Waves'),
  Anchor: () => t('SquadBadge.Anchor'),
  Crown: () => t('SquadBadge.Crown'),
  Flame: () => t('SquadBadge.Flame'),
  Leaf: () => t('SquadBadge.Leaf'),
  blue: () => t('SquadBadge.blue'),
  purple: () => t('SquadBadge.purple'),
  teal: () => t('SquadBadge.teal'),
  orange: () => t('SquadBadge.orange'),
  red: () => t('SquadBadge.red'),
  pink: () => t('SquadBadge.pink'),
  green: () => t('SquadBadge.green'),
  yellow: () => t('SquadBadge.yellow'),
}

function Glyph({ node }: { node: IconNode }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {node.map(([tag, attrs], key) => createElement(tag, { ...attrs, key }))}
  </svg>
}

export function badgeStyle(color: SquadBadge['color']): CSSProperties & { '--team': string } {
  return { '--team': `var(--project-${color})` }
}

export function TeamBadge({ badge }: { badge: SquadBadge }) {
  return <span className="squad-team-symbol" style={badgeStyle(badge.color)}><Glyph node={symbols[badge.icon]} /></span>
}

export function SquadBadgePicker({ badge, initial, disabled, onChange }: {
  badge: SquadBadge; initial: SquadBadge; disabled: boolean; onChange(badge: SquadBadge): void
}) {
  const id = useId()
  const shuffle = () => onChange(randomBadge(badge))
  return <span className="squad-badge-picker" style={badgeStyle(badge.color)}>
    <button className="squad-badge-trigger" type="button" popoverTarget={id} disabled={disabled} aria-label={t('SquadBadge.choose')} data-tooltip={t('SquadBadge.choose')}>
      <TeamBadge badge={badge} />
    </button>
    <button className="squad-badge-shuffle" type="button" onClick={shuffle} disabled={disabled} aria-label={t('SquadBadge.shuffle')} data-tooltip={t('SquadBadge.shuffle')}><Glyph node={Shuffle} /></button>
    <span id={id} popover="auto" role="dialog" aria-label={t('SquadBadge.choose')} className="squad-badge-panel">
      <strong>{t('SquadBadge.icon')}</strong>
      <span className="squad-badge-options">
        {badgeIcons.map((icon) => <button key={icon} type="button" aria-label={labels[icon]()} title={labels[icon]()} disabled={disabled}
          aria-pressed={icon === badge.icon} onClick={() => onChange({ ...badge, icon })}><Glyph node={symbols[icon]} /></button>)}
      </span>
      <strong>{t('SquadBadge.color')}</strong>
      <span className="squad-badge-options squad-badge-colors">
        {badgeColors.map((color) => <button key={color} type="button" aria-label={labels[color]()} title={labels[color]()} style={badgeStyle(color)} disabled={disabled}
          aria-pressed={color === badge.color} onClick={() => onChange({ ...badge, color })}>{color === badge.color && <Glyph node={Check} />}</button>)}
      </span>
      <span className="squad-badge-footer">
        <button type="button" className="link-button" onClick={shuffle} disabled={disabled}>{t('SquadBadge.shuffle')}</button>
        <button type="button" className="link-button" onClick={() => onChange(initial)} disabled={disabled}>{t('SquadBadge.reset')}</button>
      </span>
    </span>
  </span>
}
