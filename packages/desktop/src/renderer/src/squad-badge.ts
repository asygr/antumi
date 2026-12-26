import { SquadBadge, type Squad } from '@antumi/protocol'

export const badgeIcons = SquadBadge.shape.icon.options
export const badgeColors = SquadBadge.shape.color.options

export function defaultBadge(id: string): SquadBadge {
  const index = Number.parseInt(id.slice(0, 8), 16) || 0
  return { icon: badgeIcons[index % badgeIcons.length]!, color: badgeColors[Math.floor(index / badgeIcons.length) % badgeColors.length]! }
}

export function teamBadge(squad: Squad): SquadBadge {
  return squad.badge ?? defaultBadge(squad.id)
}

function pick<T>(items: T[], previous?: T): T {
  const choices = items.filter((item) => item !== previous)
  return choices[Math.floor(Math.random() * choices.length)]!
}

export function randomBadge(previous?: SquadBadge): SquadBadge {
  return { icon: pick(badgeIcons, previous?.icon), color: pick(badgeColors, previous?.color) }
}
