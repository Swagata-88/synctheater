import { Server } from 'socket.io';
import { db } from '../../database';
import { getConsentRestrictionDetails, isAccountRestrictedForConsent } from '../../modules/auth/age.service';
import { AuthenticatedSocket, RoomPresence } from '../types';

export const activePresence = new Map<string, RoomPresence>();
let ioInstance: Server | null = null;

export function setIoInstance(io: Server) {
  ioInstance = io;
}

export function getIoInstance(): Server | null {
  return ioInstance;
}

export function getOrCreatePresence(roomId: string): RoomPresence {
  let presence = activePresence.get(roomId);
  if (!presence) {
    presence = {
      userSockets: new Map(),
      disconnectTimeouts: new Map(),
      guestSockets: new Set(),
    };
    activePresence.set(roomId, presence);
  }
  return presence;
}

export async function kickUserFromRoom(roomSlug: string, targetUserId: string, reason?: string): Promise<void> {
  const room = await db.findRoomBySlug(roomSlug);
  if (!room) return;

  const presence = activePresence.get(room.id);
  const roomChannel = `room:${roomSlug}`;

  if (ioInstance && presence) {
    const targetSockets = presence.userSockets.get(targetUserId);
    if (targetSockets && targetSockets.size > 0) {
      for (const socketId of targetSockets) {
        const clientSocket = ioInstance.sockets.sockets.get(socketId);
        if (clientSocket) {
          clientSocket.emit('KICKED_FROM_ROOM', {
            roomSlug,
            reason: reason || 'You have been removed from the theater room by a moderator.',
          });
          clientSocket.leave(roomChannel);
          (clientSocket as AuthenticatedSocket).roomId = undefined;
          (clientSocket as AuthenticatedSocket).roomSlug = undefined;
        }
      }
      presence.userSockets.delete(targetUserId);
      const pendingTimeout = presence.disconnectTimeouts.get(targetUserId);
      if (pendingTimeout) {
        clearTimeout(pendingTimeout);
        presence.disconnectTimeouts.delete(targetUserId);
      }
    }
  }

  // Remove participant from database
  await db.removeParticipant(room.id, targetUserId);
  const updatedParticipants = await db.listParticipants(room.id);

  if (ioInstance) {
    // Notify room of departure
    ioInstance.to(roomChannel).emit('USER_LEFT', {
      userId: targetUserId,
      username: 'Participant',
      participants: updatedParticipants,
    });

    const targetUser = await db.findUserById(targetUserId);
    const username = targetUser?.username || 'A participant';
    const sysMsg = await db.createChatMessage({
      roomId: room.id,
      userId: 'system',
      username: 'System Alert',
      content: `⚠️ ${username} was removed from the theater by a moderator.`,
      isSystem: true,
    });
    ioInstance.to(roomChannel).emit('NEW_CHAT_MESSAGE', sysMsg);
  }
}

export async function broadcastHostTransfer(
  roomSlug: string,
  newHostId: string,
  newHostUsername: string,
  participants: any[]
): Promise<void> {
  const room = await db.findRoomBySlug(roomSlug);
  if (!room) return;
  const roomChannel = `room:${roomSlug}`;

  if (ioInstance) {
    ioInstance.to(roomChannel).emit('HOST_TRANSFERRED', {
      roomSlug,
      newHostId,
      newHostUsername,
      participants,
    });

    const sysMsg = await db.createChatMessage({
      roomId: room.id,
      userId: 'system',
      username: 'System Alert',
      content: `👑 ${newHostUsername} is now the host of the theater.`,
      isSystem: true,
    });
    ioInstance.to(roomChannel).emit('NEW_CHAT_MESSAGE', sysMsg);
  }
}

export async function broadcastRoomClosed(
  roomSlug: string,
  reason = 'The host has ended this watch room.'
): Promise<void> {
  const room = await db.findRoomBySlug(roomSlug);
  const roomChannel = `room:${roomSlug}`;

  if (ioInstance) {
    ioInstance.to(roomChannel).emit('ROOM_CLOSED', {
      roomSlug,
      reason,
    });

    const roomSockets = await ioInstance.in(roomChannel).fetchSockets();
    for (const s of roomSockets) {
      s.leave(roomChannel);
      (s as any).roomId = undefined;
      (s as any).roomSlug = undefined;
      (s as any).activeSessionId = undefined;
    }
  }

  if (room) {
    const presence = activePresence.get(room.id);
    if (presence) {
      for (const timeout of presence.disconnectTimeouts.values()) {
        clearTimeout(timeout);
      }
      activePresence.delete(room.id);
    }
  }
}

export async function revokeUserSocketSessions(
  targetUserId: string,
  reason?: string
): Promise<{ disconnectedSockets: number; affectedRooms: string[] }> {
  if (!ioInstance) {
    return { disconnectedSockets: 0, affectedRooms: [] };
  }

  let disconnectedSockets = 0;
  const affectedRooms = new Set<string>();
  const message =
    reason || 'Access denied: Guardian consent has been withdrawn for this account.';

  for (const clientSocket of ioInstance.sockets.sockets.values()) {
    const authSocket = clientSocket as AuthenticatedSocket;
    if (authSocket.user?.userId !== targetUserId) continue;

    const roomId = authSocket.roomId;
    const roomSlug = authSocket.roomSlug;

    authSocket.emit('ERROR', {
      code: 'GUARDIAN_CONSENT_WITHDRAWN',
      message,
    });

    if (roomId && roomSlug) {
      affectedRooms.add(roomSlug);
      const roomChannel = `room:${roomSlug}`;
      authSocket.leave(roomChannel);
      authSocket.roomId = undefined;
      authSocket.roomSlug = undefined;

      const presence = activePresence.get(roomId);
      if (presence) {
        const userSet = presence.userSockets.get(targetUserId);
        if (userSet) {
          userSet.delete(authSocket.id);
          if (userSet.size === 0) {
            presence.userSockets.delete(targetUserId);
          }
        }
        const pendingTimeout = presence.disconnectTimeouts.get(targetUserId);
        if (pendingTimeout) {
          clearTimeout(pendingTimeout);
          presence.disconnectTimeouts.delete(targetUserId);
        }
      }

      try {
        const updatedParticipants = await db.listParticipants(roomId);
        ioInstance.to(roomChannel).emit('USER_LEFT', {
          userId: targetUserId,
          username: authSocket.user?.username || 'Participant',
          participants: updatedParticipants,
        });
      } catch {
        // Best-effort room presence broadcast
      }
    }

    authSocket.disconnect(true);
    disconnectedSockets += 1;
  }

  return {
    disconnectedSockets,
    affectedRooms: Array.from(affectedRooms),
  };
}

export async function assertSocketConsentEligible(
  socket: AuthenticatedSocket
): Promise<{ eligible: true } | { eligible: false; code: string; message: string }> {
  if (!socket.user?.userId) {
    return {
      eligible: false,
      code: 'UNAUTHENTICATED',
      message: 'Authentication required. Please sign in to access private watch rooms.',
    };
  }
  try {
    const userRecord = await db.findUserById(socket.user.userId);
    if (!userRecord) {
      return {
        eligible: false,
        code: 'UNAUTHENTICATED',
        message: 'Authentication required. User account not found.',
      };
    }
    if (isAccountRestrictedForConsent(userRecord)) {
      const details = getConsentRestrictionDetails(userRecord);
      return {
        eligible: false,
        code: details.code,
        message: details.message,
      };
    }
    return { eligible: true };
  } catch {
    return {
      eligible: false,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Unable to verify account eligibility at this time. Please try again later.',
    };
  }
}
