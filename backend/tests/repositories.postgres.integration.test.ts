import crypto from 'crypto';
import { Pool } from 'pg';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { runPostgresMigrations } from '../src/repositories/migrations';
import { FallbackStorage } from '../src/repositories/fallback.storage';
import { InMemoryDbState } from '../src/repositories/types';
import { UserRepository } from '../src/repositories/user.repository';
import { RoomRepository } from '../src/repositories/room.repository';
import { ParticipantRepository } from '../src/repositories/participant.repository';
import { InvitationRepository } from '../src/repositories/invitation.repository';
import { HistoryRepository } from '../src/repositories/history.repository';
import { ChatRepository } from '../src/repositories/chat.repository';
import { assertSafeTestDatabaseUrl } from './helpers/pgTestGuard';

const hasDatabaseUrl = Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim());
const requireLivePg = process.env.REQUIRE_POSTGRES_INTEGRATION === 'true';

if (requireLivePg && !hasDatabaseUrl) {
  // Fail loudly when explicitly invoked for live PostgreSQL verification without DATABASE_URL
  assertSafeTestDatabaseUrl(process.env.DATABASE_URL, process.env.NODE_ENV);
}

const emptyInMemoryState: InMemoryDbState = {
  users: [],
  profiles: [],
  preferences: [],
  rooms: [],
  participants: [],
  invitations: [],
  chatMessages: [],
  roomEvents: [],
  videoSources: [],
  sessions: [],
  attendance: [],
  hostTransfers: [],
};

const noopStorage = {
  load: () => emptyInMemoryState,
  persist: () => {},
} as unknown as FallbackStorage;

describe.runIf(hasDatabaseUrl || requireLivePg)(
  'Phase 17.3.4: Full Repository PostgreSQL 16 Integration Suite (synctheater_test)',
  () => {
    let pool: Pool;
    let userRepo: UserRepository;
    let roomRepo: RoomRepository;
    let participantRepo: ParticipantRepository;
    let invitationRepo: InvitationRepository;
    let historyRepo: HistoryRepository;
    let chatRepo: ChatRepository;

    const runTag = `repo_pg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const createdUserIds: string[] = [];
    const createdRoomIds: string[] = [];
    const createdSessionIds: string[] = [];

    const getPool = () => pool;
    const isConnected = () => true;

    beforeAll(async () => {
      assertSafeTestDatabaseUrl(process.env.DATABASE_URL, process.env.NODE_ENV);

      pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        connectionTimeoutMillis: 3000,
      });

      const ping = await pool.query<{ ok: number }>('SELECT 1 AS ok');
      expect(ping.rows[0]?.ok).toBe(1);

      await runPostgresMigrations(pool);

      const expectedTables = [
        'chat_messages',
        'host_transfer_history',
        'participant_attendance',
        'room_invitations',
        'room_participants',
        'room_sessions',
        'rooms',
        'user_preferences',
        'user_profiles',
        'users',
      ];
      const tableCheck = await pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = ANY($1)
         ORDER BY table_name`,
        [expectedTables]
      );
      expect(tableCheck.rows.map((r) => r.table_name)).toEqual(expectedTables);

      userRepo = new UserRepository(getPool, isConnected, emptyInMemoryState, noopStorage);
      roomRepo = new RoomRepository(getPool, isConnected, emptyInMemoryState, noopStorage);
      participantRepo = new ParticipantRepository(getPool, isConnected, emptyInMemoryState, noopStorage);
      invitationRepo = new InvitationRepository(getPool, isConnected, emptyInMemoryState, noopStorage);
      historyRepo = new HistoryRepository(getPool, isConnected, emptyInMemoryState, noopStorage);
      chatRepo = new ChatRepository(getPool, isConnected, emptyInMemoryState, noopStorage);
    });

    afterAll(async () => {
      if (!pool) return;
      try {
        if (createdSessionIds.length > 0) {
          await pool.query(`DELETE FROM room_sessions WHERE id = ANY($1)`, [createdSessionIds]);
        }
        if (createdRoomIds.length > 0) {
          await pool.query(`DELETE FROM rooms WHERE id = ANY($1)`, [createdRoomIds]);
        }
        if (createdUserIds.length > 0) {
          await pool.query(`DELETE FROM users WHERE id = ANY($1)`, [createdUserIds]);
        }
      } finally {
        await pool.end();
      }
    });

    describe('A. Authentication & UserRepository', () => {
      it('creates users with profile/preferences, supports case-insensitive lookup, updates, and rejects duplicate email', async () => {
        const email = `User_${runTag}@example.test`;
        const username = `User_${runTag}`;
        const created = await userRepo.createUser({
          email,
          username,
          passwordHash: 'bcrypt-placeholder-hash',
        });
        createdUserIds.push(created.id);

        const byEmail = await userRepo.findUserByEmail(email.toLowerCase());
        const byName = await userRepo.findUserByUsername(username.toLowerCase());
        const byId = await userRepo.findUserById(created.id);
        expect(byEmail?.id).toBe(created.id);
        expect(byName?.id).toBe(created.id);
        expect(byId?.email).toBe(email);
        expect(await userRepo.findUserById(`missing_${runTag}`)).toBeNull();

        // Exact-case duplicate email must fail with PostgreSQL unique constraint 23505
        await expect(
          userRepo.createUser({
            email,
            username: `${username}_dup`,
            passwordHash: 'bcrypt-placeholder-hash-2',
          })
        ).rejects.toThrow();

        // Case-insensitive lookup still detects mixed-case email (used by AuthService.register)
        expect((await userRepo.findUserByEmail(email.toLowerCase()))?.id).toBe(created.id);

        // Password reset token update and atomic consumption
        const resetToken = `rst_${runTag}`;
        await userRepo.updateResetToken(created.id, resetToken, new Date(Date.now() + 60_000));
        const foundByToken = await userRepo.findUserByResetToken(resetToken);
        expect(foundByToken?.id).toBe(created.id);

        const consumed = await userRepo.consumeResetTokenAndSetPassword(
          resetToken,
          resetToken,
          'updated-placeholder-hash'
        );
        expect(consumed?.id).toBe(created.id);
        expect(await userRepo.findUserByResetToken(resetToken)).toBeNull();
      });
    });

    describe('B. RoomRepository & Authorization Visibility', () => {
      it('creates private rooms, enforces owner/participant visibility, updates, and cascades deleteRoom', async () => {
        const owner = await userRepo.createUser({
          email: `owner_${runTag}@example.test`,
          username: `Owner_${runTag}`,
          passwordHash: 'hash',
        });
        const outsider = await userRepo.createUser({
          email: `outsider_${runTag}@example.test`,
          username: `Outsider_${runTag}`,
          passwordHash: 'hash',
        });
        createdUserIds.push(owner.id, outsider.id);

        const room = await roomRepo.createRoom({
          name: `PG Room ${runTag}`,
          ownerId: owner.id,
          maxCapacity: 15,
        });
        createdRoomIds.push(room.id);

        expect(room.privacy).toBe('PRIVATE');
        expect((await roomRepo.findRoomById(room.id))?.ownerId).toBe(owner.id);
        expect((await roomRepo.findRoomBySlug(room.slug))?.id).toBe(room.id);
        expect(await roomRepo.findRoomById(`missing_room_${runTag}`)).toBeNull();

        await roomRepo.updateRoomVideo(room.id, 'abc12345678', 'https://youtu.be/abc12345678', 'YOUTUBE');
        const updated = await roomRepo.findRoomById(room.id);
        expect(updated?.currentVideoId).toBe('abc12345678');

        // Outsider cannot see owner's private room
        const ownerRooms = await roomRepo.listRoomsForUser(owner.id);
        const outsiderRooms = await roomRepo.listRoomsForUser(outsider.id);
        expect(ownerRooms.some((r) => r.id === room.id && r.isOwner)).toBe(true);
        expect(outsiderRooms.some((r) => r.id === room.id)).toBe(false);

        // Chat message + cascade on deleteRoom
        await chatRepo.saveChatMessage({
          roomId: room.id,
          userId: owner.id,
          username: owner.username,
          content: 'PG cascade test',
        });
        expect(await chatRepo.listMessagesForRoom(room.id)).toHaveLength(1);

        await roomRepo.deleteRoom(room.id);
        expect(await roomRepo.findRoomById(room.id)).toBeNull();
        expect(await chatRepo.listMessagesForRoom(room.id)).toHaveLength(0);
      });
    });

    describe('C. ParticipantRepository & Custodianship', () => {
      it('handles insertion, duplicate upsert, removal, referential integrity, and concurrent custodianship', async () => {
        const host = await userRepo.createUser({
          email: `p_host_${runTag}@example.test`,
          username: `PHost_${runTag}`,
          passwordHash: 'hash',
        });
        const guest1 = await userRepo.createUser({
          email: `p_g1_${runTag}@example.test`,
          username: `PGuest1_${runTag}`,
          passwordHash: 'hash',
        });
        const guest2 = await userRepo.createUser({
          email: `p_g2_${runTag}@example.test`,
          username: `PGuest2_${runTag}`,
          passwordHash: 'hash',
        });
        createdUserIds.push(host.id, guest1.id, guest2.id);

        const room = await roomRepo.createRoom({
          name: `Custodian Room ${runTag}`,
          ownerId: host.id,
        });
        createdRoomIds.push(room.id);

        // Concurrent non-owner joins: row-level lock must assign MODERATOR to at most one
        const [p1, p2] = await Promise.all([
          participantRepo.addParticipantWithCustodianship(room.id, guest1.id, false),
          participantRepo.addParticipantWithCustodianship(room.id, guest2.id, false),
        ]);
        const roles = [p1.role, p2.role].sort();
        expect(roles).toEqual(['MODERATOR', 'PARTICIPANT']);

        // Duplicate upsert preserves or updates cleanly
        const readded = await participantRepo.addParticipant(room.id, guest1.id, p1.role);
        expect(readded.userId).toBe(guest1.id);
        expect(await participantRepo.listParticipants(room.id)).toHaveLength(2);

        // Removal
        expect(await participantRepo.removeParticipant(room.id, guest2.id)).toBe(true);
        expect(await participantRepo.findParticipant(room.id, guest2.id)).toBeNull();

        // Referential integrity: non-existent room fails FK constraint
        await expect(
          participantRepo.addParticipant(`missing_room_${runTag}`, guest1.id, 'PARTICIPANT')
        ).rejects.toThrow();
      });
    });

    describe('D. InvitationRepository', () => {
      it('enforces single-use maxUses under concurrency, expiration, and revocation', async () => {
        const host = await userRepo.createUser({
          email: `i_host_${runTag}@example.test`,
          username: `IHost_${runTag}`,
          passwordHash: 'hash',
        });
        createdUserIds.push(host.id);

        const room = await roomRepo.createRoom({
          name: `Invite Room ${runTag}`,
          ownerId: host.id,
        });
        createdRoomIds.push(room.id);

        // Single-use invitation
        const singleToken = `inv_single_${runTag}`;
        await invitationRepo.createInvitation({
          roomId: room.id,
          token: singleToken,
          createdBy: host.id,
          maxUses: 1,
          expiresAt: new Date(Date.now() + 60_000),
        });

        const [u1, u2] = await Promise.all([
          invitationRepo.incrementInvitationUse(singleToken),
          invitationRepo.incrementInvitationUse(singleToken),
        ]);
        expect([u1, u2].filter(Boolean)).toHaveLength(1);

        // Expired invitation
        const expToken = `inv_exp_${runTag}`;
        await invitationRepo.createInvitation({
          roomId: room.id,
          token: expToken,
          createdBy: host.id,
          expiresAt: new Date(Date.now() - 60_000),
        });
        expect(await invitationRepo.incrementInvitationUse(expToken)).toBe(false);

        // Revocation
        const revToken = `inv_rev_${runTag}`;
        await invitationRepo.createInvitation({
          roomId: room.id,
          token: revToken,
          createdBy: host.id,
        });
        expect(await invitationRepo.revokeInvitation(revToken)).toBe(true);
        expect(await invitationRepo.incrementInvitationUse(revToken)).toBe(false);
      });
    });

    describe('E. HistoryRepository & F. Transaction Rollback Integrity', () => {
      it('persists sessions, attendance, host transfer, idempotent finalization, and preserves history after room deletion', async () => {
        const host = await userRepo.createUser({
          email: `h_host_${runTag}@example.test`,
          username: `HHost_${runTag}`,
          passwordHash: 'hash',
        });
        const successor = await userRepo.createUser({
          email: `h_succ_${runTag}@example.test`,
          username: `HSucc_${runTag}`,
          passwordHash: 'hash',
        });
        createdUserIds.push(host.id, successor.id);

        const room = await roomRepo.createRoom({
          name: `History Room ${runTag}`,
          ownerId: host.id,
        });
        createdRoomIds.push(room.id);

        const session = await historyRepo.createSession({
          roomId: room.id,
          roomSlug: room.slug,
          roomName: room.name,
          originalHostId: host.id,
          originalHostUsername: host.username,
        });
        createdSessionIds.push(session.id);

        const att1 = await historyRepo.recordAttendanceJoin({
          sessionId: session.id,
          userId: successor.id,
          displayName: successor.username,
          isOriginalHost: false,
        });
        // Reconnect returns existing open attendance interval
        const attReconnect = await historyRepo.recordAttendanceJoin({
          sessionId: session.id,
          userId: successor.id,
          displayName: successor.username,
          isOriginalHost: false,
        });
        expect(attReconnect.id).toBe(att1.id);

        await historyRepo.recordHostTransfer({
          sessionId: session.id,
          previousHostId: host.id,
          previousHostUsername: host.username,
          newHostId: successor.id,
          newHostUsername: successor.username,
        });

        const finalized1 = await historyRepo.finalizeSession(session.id, 'HOST_ENDED');
        const finalized2 = await historyRepo.finalizeSession(session.id, 'HOST_ENDED');
        expect(finalized1?.status).toBe('CLOSED');
        expect(finalized2?.endedAt?.getTime()).toBe(finalized1?.endedAt?.getTime());

        // Delete operational room; historical session must remain intact
        await roomRepo.deleteRoom(room.id);
        const preserved = await historyRepo.findSessionById(session.id);
        expect(preserved?.id).toBe(session.id);
        expect(preserved?.finalHostId).toBe(successor.id);
      });

      it('rolls back failed host transfer transaction without partial writes and releases client', async () => {
        const host = await userRepo.createUser({
          email: `tx_host_${runTag}@example.test`,
          username: `TxHost_${runTag}`,
          passwordHash: 'hash',
        });
        createdUserIds.push(host.id);

        // Non-existent sessionId triggers FK violation inside recordHostTransfer transaction
        await expect(
          historyRepo.recordHostTransfer({
            sessionId: `nonexistent_sess_${runTag}`,
            previousHostId: host.id,
            previousHostUsername: host.username,
            newHostId: host.id,
            newHostUsername: host.username,
          })
        ).rejects.toThrow();

        // Pool remains healthy and usable after rollback + client.release()
        const check = await pool.query<{ ok: number }>('SELECT 1 AS ok');
        expect(check.rows[0]?.ok).toBe(1);
      });
    });
  }
);
