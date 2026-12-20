'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { getSocket } from '../lib/socket';
import { apiRequest } from '../lib/api';
import { Participant } from '../components/theater/ParticipantPanel';
import { ChatMsg } from '../components/chat/ChatPanel';
import { VideoProviderType, PlaybackMode, BroadcastStatus } from '../types';

export interface PlaybackState {
  provider: VideoProviderType;
  playbackMode?: PlaybackMode;
  broadcastStatus?: BroadcastStatus;
  videoId: string;
  videoUrl: string;
  status: 'PLAYING' | 'PAUSED' | 'BUFFERING';
  currentPosition: number;
  playbackRate: number;
  lastServerTimestamp: number;
  sequenceNumber: number;
  isEmergencyPaused: boolean;
  emergencyPausedBy?: { userId: string; username: string } | null;
}

interface UseRoomSocketOptions {
  slug: string;
  inviteToken?: string;
  user: any;
}

export function useRoomSocket({ slug, inviteToken, user }: UseRoomSocketOptions) {
  const router = useRouter();
  const socket = getSocket();

  const [room, setRoom] = useState<any>(null);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [reactions, setReactions] = useState<{ id: string; emoji: string; x: number }[]>([]);

  // Access Control & Error State
  const [accessDenied, setAccessDenied] = useState<{
    status: boolean;
    code?: string;
    title?: string;
    message?: string;
  }>({ status: false });

  // Playback State
  const [playbackState, setPlaybackState] = useState<PlaybackState>({
    provider: 'YOUTUBE',
    playbackMode: 'VOD',
    broadcastStatus: 'UNKNOWN_UNVERIFIED',
    videoId: 'dQw4w9WgXcQ',
    videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    status: 'PAUSED',
    currentPosition: 0,
    playbackRate: 1.0,
    lastServerTimestamp: Date.now(),
    sequenceNumber: 1,
    isEmergencyPaused: false,
    emergencyPausedBy: null,
  });

  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  // Private room password state
  const [needsPassword, setNeedsPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  // Emergency Pause feedback & error state
  const [emergencyFeedback, setEmergencyFeedback] = useState<string | null>(null);
  const [emergencyError, setEmergencyError] = useState<string | null>(null);

  const inviteTokenRef = useRef(inviteToken);
  inviteTokenRef.current = inviteToken;
  const routerRef = useRef(router);
  routerRef.current = router;

  useEffect(() => {
    const userId = user?.id;
    if (!slug || !userId) return;

    let hasConnectedOnce = socket.connected;

    // Emit RECONNECT_ROOM only on genuine reconnections after the initial connect
    const handleReconnect = () => {
      if (!hasConnectedOnce) {
        hasConnectedOnce = true;
        return;
      }
      socket.emit('RECONNECT_ROOM', { roomSlug: slug, inviteToken: inviteTokenRef.current });
    };
    socket.on('connect', handleReconnect);

    if (!socket.connected) {
      socket.connect();
    }

    // Emit one initial JOIN_ROOM event with inviteToken when present
    socket.emit('JOIN_ROOM', { roomSlug: slug, inviteToken: inviteTokenRef.current });

    socket.on('INITIAL_ROOM_STATE', (data) => {
      setAccessDenied({ status: false });
      setRoom(data.room);
      setPlaybackState(data.playbackState);
      setCurrentTime(data.playbackState.currentPosition);
      setParticipants(data.participants || []);
      setMessages(data.messages || []);

      // Clean visible URL: remove the invitation token from address bar
      if (typeof window !== 'undefined' && window.location.search.includes('invite=')) {
        window.history.replaceState({}, '', `/room/${slug}`);
      }
    });

    socket.on('SYNC_STATE', (newState) => {
      setPlaybackState((prev) => {
        // Monotonic sequence verification: ignore older state packets
        if (newState.sequenceNumber < prev.sequenceNumber) {
          return prev;
        }
        return newState;
      });
    });

    socket.on('EMERGENCY_PAUSE_TRIGGERED', (data) => {
      setPlaybackState(data.playbackState);
    });

    socket.on('NEW_CHAT_MESSAGE', (msg: ChatMsg) => {
      setMessages((prev) => [...prev, msg]);
    });

    socket.on('NEW_REACTION', (data: { id: string; emoji: string }) => {
      const xPos = Math.random() * 80 + 10;
      setReactions((prev) => [...prev, { id: data.id, emoji: data.emoji, x: xPos }]);
      setTimeout(() => {
        setReactions((prev) => prev.filter((r) => r.id !== data.id));
      }, 3000);
    });

    socket.on('USER_JOINED', (data) => {
      if (data.participants) setParticipants(data.participants);
      if (data.systemMessage) setMessages((prev) => [...prev, data.systemMessage]);
    });

    socket.on('USER_LEFT', (data: { userId: string; username: string; participants?: Participant[] }) => {
      if (data.participants) {
        setParticipants(data.participants);
      } else {
        setParticipants((prev) => prev.filter((p) => p.userId !== data.userId));
      }
    });

    socket.on('HOST_TRANSFERRED', (data: { roomSlug: string; newHostId: string; newHostUsername: string; participants?: Participant[] }) => {
      setRoom((prev: any) => (prev ? { ...prev, ownerId: data.newHostId } : prev));
      if (data.participants) {
        setParticipants(data.participants);
      } else {
        setParticipants((prev) =>
          prev.map((p) => {
            if (p.userId === data.newHostId) return { ...p, role: 'OWNER' as const };
            if (p.role === 'OWNER') return { ...p, role: 'PARTICIPANT' as const };
            return p;
          })
        );
      }
    });

    socket.on('ROOM_CLOSED', (data: { roomSlug: string; reason?: string }) => {
      if (typeof window !== 'undefined') {
        sessionStorage.setItem('room_closed_notification', data.reason || 'The host has ended this watch room.');
      }
      router.push('/dashboard');
    });

    socket.on('KICKED_FROM_ROOM', (data: { roomSlug: string; reason: string }) => {
      alert(data.reason || 'You have been removed from this theater room.');
      router.push('/dashboard');
    });

    socket.on('ERROR', (err: any) => {
      console.warn('[Socket Room Error]', err);
      if (err.code === 'AGE_CLASSIFICATION_REQUIRED') {
        setAccessDenied({
          status: true,
          code: err.code,
          title: 'Age Eligibility Verification Required',
          message:
            err.message ||
            'Age classification required: Please submit your date of birth to verify eligibility before accessing rooms, media, or Google Drive.',
        });
      } else if (err.code === 'GUARDIAN_CONSENT_REQUIRED' || err.code === 'GUARDIAN_CONSENT_WITHDRAWN') {
        setAccessDenied({
          status: true,
          code: err.code,
          title: 'Account Access Restricted',
          message: err.message,
        });
      } else if (err.code === 'ROOM_CLOSED' || err.message?.includes('closed by the host') || err.message?.includes('closed')) {
        setAccessDenied({
          status: true,
          code: err.code || 'ROOM_CLOSED',
          title: 'Theater Room Closed',
          message: err.message || 'This watch room has been closed by the host.',
        });
      } else if (err.code === 'INVITE_REQUIRED' || err.message?.includes('invitation')) {
        setAccessDenied({
          status: true,
          code: err.code || 'INVITE_REQUIRED',
          title: 'Private Theater — Invitation Required',
          message: err.message || 'This watch party is private. A valid invitation link is required to enter.',
        });
      } else if (err.code === 'ROOM_FULL' || err.message?.includes('capacity')) {
        setAccessDenied({
          status: true,
          code: err.code || 'ROOM_FULL',
          title: 'Theater Room Full',
          message: err.message || 'This room has reached its maximum viewer capacity.',
        });
      } else if (err.code === 'UNAUTHENTICATED') {
        const returnUrl = `/room/${slug}${inviteToken ? `?invite=${encodeURIComponent(inviteToken)}` : ''}`;
        router.push(`/login?returnUrl=${encodeURIComponent(returnUrl)}`);
      } else if (err.message && err.message.includes('password')) {
        setNeedsPassword(true);
      } else if (err.code === 'FORBIDDEN' || err.code === 'EMERGENCY_PAUSE_FAILED' || err.code === 'NOT_IN_ROOM') {
        setEmergencyError(err.message || 'Action failed: permission denied.');
      }
    });

    return () => {
      socket.emit('LEAVE_ROOM');
      socket.off('connect', handleReconnect);
      socket.off('INITIAL_ROOM_STATE');
      socket.off('SYNC_STATE');
      socket.off('EMERGENCY_PAUSE_TRIGGERED');
      socket.off('NEW_CHAT_MESSAGE');
      socket.off('NEW_REACTION');
      socket.off('USER_JOINED');
      socket.off('USER_LEFT');
      socket.off('HOST_TRANSFERRED');
      socket.off('ROOM_CLOSED');
      socket.off('KICKED_FROM_ROOM');
      socket.off('ERROR');
    };
  }, [slug, user?.id, socket]);

  // Sync actions
  const handlePlay = useCallback(() => {
    socket.emit('PLAY', { reportedPosition: currentTime });
  }, [socket, currentTime]);

  const handlePause = useCallback(() => {
    socket.emit('PAUSE', { reportedPosition: currentTime });
  }, [socket, currentTime]);

  const handleSeek = useCallback((targetTime: number) => {
    setCurrentTime(targetTime);
    socket.emit('SEEK', { targetPosition: targetTime });
  }, [socket]);

  const handleEmergencyPause = useCallback(() => {
    setEmergencyError(null);
    if (!socket.connected) {
      setEmergencyError('Connection lost. Please wait while reconnecting to the theater...');
      socket.connect();
      return;
    }

    socket.emit(
      'EMERGENCY_PAUSE',
      { roomSlug: slug },
      (res?: { success: boolean; error?: string }) => {
        if (res && !res.success) {
          setEmergencyError(res.error || 'Failed to activate Emergency Pause.');
        } else {
          setEmergencyFeedback('Emergency Pause activated!');
          setTimeout(() => setEmergencyFeedback(null), 3500);
        }
      }
    );
  }, [socket, slug]);

  const handleResumeFromEmergency = useCallback(() => {
    setEmergencyError(null);
    socket.emit(
      'RESUME_FROM_EMERGENCY',
      { roomSlug: slug },
      (res?: { success: boolean; error?: string }) => {
        if (res && !res.success) {
          setEmergencyError(res.error || 'Only the room host can clear Emergency Pause.');
        }
      }
    );
  }, [socket, slug]);

  const handleChangeRate = useCallback((rate: number) => {
    socket.emit('CHANGE_PLAYBACK_RATE', { rate });
  }, [socket]);

  const handleSendMessage = useCallback((content: string) => {
    socket.emit('SEND_CHAT_MESSAGE', { content });
  }, [socket]);

  const handleSendReaction = useCallback((emoji: string) => {
    socket.emit('SEND_REACTION', { emoji });
  }, [socket]);

  const handleChangeVideo = useCallback((newVideoUrl: string) => {
    socket.emit('CHANGE_VIDEO', { videoUrl: newVideoUrl });
  }, [socket]);

  const handlePasswordSubmit = useCallback(async (password: string) => {
    setPasswordError(null);
    try {
      await apiRequest(`/api/rooms/${slug}/join`, {
        method: 'POST',
        body: JSON.stringify({ inviteToken, password }),
      });
      setNeedsPassword(false);
      socket.emit('JOIN_ROOM', { roomSlug: slug, inviteToken, password });
    } catch (err: any) {
      setPasswordError(err.message || 'Incorrect room password.');
    }
  }, [slug, inviteToken, socket]);

  const handleKickParticipant = useCallback(async (targetUserId: string) => {
    try {
      await apiRequest(`/api/rooms/${slug}/kick`, {
        method: 'POST',
        body: JSON.stringify({ targetUserId }),
      });
      setParticipants((prev) => prev.filter((p) => p.userId !== targetUserId));
    } catch (e: any) {
      alert(e.message || 'Failed to kick participant.');
    }
  }, [slug]);

  const handleTransferHost = useCallback(async (newHostId: string) => {
    const res = await apiRequest<{
      success: boolean;
      newHostId: string;
      newHostUsername: string;
      room?: any;
    }>(`/api/rooms/${slug}/transfer-host`, {
      method: 'POST',
      body: JSON.stringify({ newHostId }),
    });

    setRoom((prev: any) => (prev ? { ...prev, ownerId: newHostId } : prev));
    setParticipants((prev) =>
      prev.map((p) => {
        if (p.userId === newHostId) return { ...p, role: 'OWNER' as const };
        if (p.role === 'OWNER') return { ...p, role: 'PARTICIPANT' as const };
        return p;
      })
    );
    return res;
  }, [slug]);

  const handleTransferOwnership = useCallback(async (newOwnerId: string) => {
    try {
      await handleTransferHost(newOwnerId);
    } catch (e: any) {
      alert(e.message || 'Failed to transfer ownership.');
    }
  }, [handleTransferHost]);

  const handleLeaveRoom = useCallback(async () => {
    try {
      await apiRequest(`/api/rooms/${slug}/leave`, { method: 'POST' });
    } catch (e) {
      // Ignore network error on exit
    }
    socket.emit('LEAVE_ROOM');
    router.push('/dashboard');
  }, [slug, socket, router]);

  const handleEndRoom = useCallback(async () => {
    const res = await apiRequest<{ success: boolean; message?: string }>(`/api/rooms/${slug}/end`, {
      method: 'POST',
    });
    socket.emit('LEAVE_ROOM');
    if (typeof window !== 'undefined') {
      sessionStorage.setItem('room_closed_notification', 'You have closed the watch room.');
    }
    router.push('/dashboard');
    return res;
  }, [slug, socket, router]);

  const confirmPlaybackMode = useCallback(
    (payload: {
      videoId: string;
      mode: PlaybackMode;
      broadcastStatus: BroadcastStatus;
      sequenceNumber?: number;
    }) => {
      socket.emit('NOTIFY_PLAYBACK_MODE_CONFIRMED', payload);
    },
    [socket]
  );

  const retryJoinRoom = () => {
    if (!slug) return;
    setAccessDenied({ status: false });
    if (!socket.connected) {
      socket.connect();
    }
    socket.emit('JOIN_ROOM', { roomSlug: slug, inviteToken: inviteTokenRef.current });
  };

  return {
    room,
    participants,
    messages,
    reactions,
    accessDenied,
    retryJoinRoom,
    playbackState,
    currentTime,
    setCurrentTime,
    duration,
    setDuration,
    needsPassword,
    passwordError,
    handlePlay,
    handlePause,
    handleSeek,
    handleEmergencyPause,
    handleResumeFromEmergency,
    handleChangeRate,
    handleSendMessage,
    handleSendReaction,
    handleChangeVideo,
    confirmPlaybackMode,
    handlePasswordSubmit,
    handleKickParticipant,
    handleTransferOwnership,
    handleTransferHost,
    handleLeaveRoom,
    handleEndRoom,
    emergencyFeedback,
    emergencyError,
    clearEmergencyError: () => setEmergencyError(null),
  };
}
