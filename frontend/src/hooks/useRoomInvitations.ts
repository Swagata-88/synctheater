'use client';

import { useState, useEffect, useCallback } from 'react';
import {
  generateInviteUrl,
  createRoomInvitation,
  listRoomInvitations,
  revokeRoomInvitation,
} from '../lib/api';
import { copyToClipboard } from '../lib/clipboard';

interface UseRoomInvitationsOptions {
  slug: string;
  inviteToken?: string;
  isOwnerOrMod: boolean;
  roomId?: string;
}

export function isUsableInvitation(inv: any, now: number = Date.now()): boolean {
  if (!inv || !inv.token || inv.isRevoked) {
    return false;
  }
  if (inv.expiresAt && new Date(inv.expiresAt).getTime() <= now) {
    return false;
  }
  if (inv.maxUses !== null && inv.maxUses !== undefined && Number(inv.usesCount ?? 0) >= Number(inv.maxUses)) {
    return false;
  }
  return true;
}

export function useRoomInvitations({
  slug,
  inviteToken,
  isOwnerOrMod,
  roomId,
}: UseRoomInvitationsOptions) {
  const [activeInviteUrl, setActiveInviteUrl] = useState<string>('');
  const [invitationsList, setInvitationsList] = useState<any[]>([]);
  const [inviteCopiedToast, setInviteCopiedToast] = useState(false);
  const [isLoadingInvite, setIsLoadingInvite] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);

  useEffect(() => {
    if (inviteToken) {
      setActiveInviteUrl(generateInviteUrl(slug, inviteToken));
    }
  }, [slug, inviteToken]);

  const loadInvitations = useCallback(async (): Promise<string | null> => {
    if (!slug) return null;
    setIsLoadingInvite(true);
    setInviteError(null);
    try {
      const res = await listRoomInvitations(slug);
      setInvitationsList(res.invitations || []);
      const active = res.invitations?.find((inv) => isUsableInvitation(inv));
      if (active) {
        const url = active.inviteUrl || generateInviteUrl(slug, active.token);
        setActiveInviteUrl(url);
        return url;
      } else if (isOwnerOrMod) {
        const newInv = await createRoomInvitation(slug);
        const url = newInv.invitation.inviteUrl || generateInviteUrl(slug, newInv.invitation.token);
        setActiveInviteUrl(url);
        setInvitationsList([newInv.invitation, ...(res.invitations || [])]);
        return url;
      }
      setActiveInviteUrl('');
      return null;
    } catch (err: any) {
      console.warn('Could not load invitations:', err);
      setActiveInviteUrl('');
      setInviteError(err?.message || 'Failed to load or generate invitation link.');
      return null;
    } finally {
      setIsLoadingInvite(false);
    }
  }, [slug, isOwnerOrMod]);

  const ensureInviteUrl = useCallback(async (): Promise<string | null> => {
    if (activeInviteUrl && activeInviteUrl.includes('invite=')) {
      return activeInviteUrl;
    }
    if (inviteToken) {
      const url = generateInviteUrl(slug, inviteToken);
      setActiveInviteUrl(url);
      return url;
    }
    if (!isOwnerOrMod) {
      setInviteError('Only the room host or moderators can generate invitation links.');
      return null;
    }
    return loadInvitations();
  }, [activeInviteUrl, inviteToken, slug, isOwnerOrMod, loadInvitations]);

  useEffect(() => {
    if (roomId && isOwnerOrMod) {
      loadInvitations();
    }
  }, [roomId, isOwnerOrMod, loadInvitations]);

  const handleCopyInviteUrl = async (urlToCopy?: string) => {
    const target =
      urlToCopy ||
      activeInviteUrl ||
      (inviteToken ? generateInviteUrl(slug, inviteToken) : '');
    if (!target) return;

    const res = await copyToClipboard(target);
    if (res.success) {
      setInviteCopiedToast(true);
      setTimeout(() => setInviteCopiedToast(false), 2500);
    } else {
      prompt('Copy invitation URL below:', target);
    }
  };

  const handleCreateNewInvitation = async (options: {
    maxUses?: number;
    expiresInHours?: number;
  }) => {
    try {
      const res = await createRoomInvitation(slug, options);
      const url = res.invitation.inviteUrl || generateInviteUrl(slug, res.invitation.token);
      setActiveInviteUrl(url);
      setInvitationsList((prev) => [res.invitation, ...prev]);
    } catch (err: any) {
      alert(err.message || 'Failed to create invitation.');
    }
  };

  const handleRevokeInvitation = async (token: string) => {
    if (
      !confirm(
        'Are you sure you want to revoke this invitation link? Any recipient using it will be blocked.'
      )
    ) {
      return;
    }
    try {
      await revokeRoomInvitation(slug, token);
      setInvitationsList((prev) =>
        prev.map((inv) => (inv.token === token ? { ...inv, isRevoked: true } : inv))
      );
      if (activeInviteUrl.includes(token)) {
        setActiveInviteUrl('');
      }
    } catch (err: any) {
      alert(err.message || 'Failed to revoke invitation.');
    }
  };

  return {
    activeInviteUrl,
    invitationsList,
    inviteCopiedToast,
    isLoadingInvite,
    inviteError,
    loadInvitations,
    ensureInviteUrl,
    handleCopyInviteUrl,
    handleCreateNewInvitation,
    handleRevokeInvitation,
  };
}
