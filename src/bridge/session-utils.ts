import type { Session } from '@luckylillia-dev/plugin-sdk'
import type { InboundMessageParams } from '../types.js'

const OWNER_ROLE_IDS = new Set(['owner', 'group_owner'])
const ADMIN_ROLE_IDS = new Set(['admin', 'administrator', 'group_admin'])

/** Normalized group privilege role extracted from Satori member roles. */
export type GroupMemberRole = 'owner' | 'admin' | 'member'

/**
 * Resolves the sender's normalized group role (`owner`, `admin`, or `member`) from Satori roles.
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

/** Reports whether the session sender holds group owner or administrator privileges. */
export function isGroupAdmin(session: Session): boolean {
  const role = resolveGroupRole(session)
  return role === 'owner' || role === 'admin'
}

/** Resolves whether a Satori session belongs to a private chat or group chat and its group ID. */
export function resolveSessionTarget(session: Session): { isPrivate: boolean; groupId: string } {
  const isPrivate = Boolean(session.isDirect || !session.guildId)
  return {
    isPrivate,
    groupId: isPrivate ? '' : (session.guildId ?? ''),
  }
}

/** Extracts the best display nickname for a Satori session sender (ignoring empty strings). */
export function resolveSenderNickname(session: Session): string {
  return (
    session.event.member?.nick ||
    session.event.user?.nick ||
    session.event.user?.name ||
    session.userId ||
    ''
  )
}

/** Extracts the best available group or channel display name from a Satori session. */
export function resolveGroupName(session: Session): string {
  return session.event.guild?.name || session.event.channel?.name || ''
}

/** Resolves the channel target ID (`groupId || channelId` for groups, `sender.userId` for DMs). */
export function resolveInboundTargetId(
  params: Pick<InboundMessageParams, 'messageType' | 'groupId' | 'channelId' | 'sender'>,
): string {
  return params.messageType === 'group'
    ? params.groupId || params.channelId
    : params.sender.userId
}
