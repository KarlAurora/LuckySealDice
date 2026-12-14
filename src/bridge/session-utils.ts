import type { Session } from '@luckylillia-dev/plugin-sdk'

const OWNER_ROLE_IDS = new Set(['owner', 'group_owner'])
const ADMIN_ROLE_IDS = new Set(['admin', 'administrator', 'group_admin'])

export type GroupMemberRole = 'owner' | 'admin' | 'member'

/**
 * Resolve the sender's normalized group role (`owner`, `admin`, or `member`) from Satori roles.
 */
export function resolveGroupRole(session: Session): GroupMemberRole {
  const roles = session.event.member?.roles ?? []
  for (const role of roles) {
    const roleId = String(role?.id ?? role?.name ?? '').toLowerCase()
    if (OWNER_ROLE_IDS.has(roleId)) return 'owner'
    if (ADMIN_ROLE_IDS.has(roleId)) return 'admin'
  }
  return 'member'
}

/**
 * Report whether the session sender holds group owner or administrator privileges.
 */
export function isGroupAdmin(session: Session): boolean {
  const role = resolveGroupRole(session)
  return role === 'owner' || role === 'admin'
}

/**
 * Resolve whether a Satori session belongs to a private chat or group chat and its group ID.
 */
export function resolveSessionTarget(session: Session): { isPrivate: boolean; groupId: string } {
  const isPrivate = Boolean(session.isDirect || !session.guildId)
  return {
    isPrivate,
    groupId: isPrivate ? '' : (session.guildId ?? ''),
  }
}
