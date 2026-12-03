/**
 * @elm/protocol
 * Shared domain types, validation helpers, and constants between the Windows 11
 * Electron desktop app and the Cloudflare Workers + D1 + SQLite Durable Objects backend.
 */

export const PROTOCOL_VERSION = '0.5.0-phase5' as const;

/**
 * Maximum concurrent viewers permitted in a single Host screen-sharing session.
 * Slot 0 is reserved for the Host; slots 1..4 are assigned to active Viewers.
 */
export const MAX_SESSION_VIEWERS = 4 as const;
export type ViewerColorSlot = 1 | 2 | 3 | 4;
export type ParticipantColorSlot = 0 | ViewerColorSlot;
export const VIEWER_COLOR_SLOTS: readonly ViewerColorSlot[] = Object.freeze([
  1, 2, 3, 4,
] as const);

/**
 * Default liveness heartbeat configuration.
 * A liveness threshold detects abrupt peer/network loss when a close event cannot arrive;
 * it is NEVER a time limit on a healthy connected session.
 */
export const DEFAULT_LIVENESS_CONFIG = Object.freeze({
  heartbeatIntervalMs: 1000,
  livenessTimeoutMs: 3500,
});

/**
 * Configurable network resilience & recovery policy (STUN-only zero-bill pilot).
 * - P2P heartbeats run every 2s over a dedicated unordered DataChannel ('elm-liveness').
 * - Entering 'reconnecting' occurs after 6s of heartbeat silence or confirmed ICE disruption.
 * - Sessions survive transient drops up to the 45s recovery grace period before terminal teardown.
 */
export interface NetworkRecoveryConfig {
  readonly heartbeatIntervalMs: number;
  readonly reconnectingThresholdMs: number;
  readonly recoveryGracePeriodMs: number;
  readonly iceRestartBackoffMs: readonly number[];
}

export const DEFAULT_RECOVERY_CONFIG: NetworkRecoveryConfig = Object.freeze({
  heartbeatIntervalMs: 2000,
  reconnectingThresholdMs: 6000,
  recoveryGracePeriodMs: 45_000,
  iceRestartBackoffMs: Object.freeze([1000, 6000, 15_000, 28_000] as const),
});

export type TransportHealthState =
  | 'connecting'
  | 'connected'
  | 'degraded'
  | 'reconnecting'
  | 'ended';

export type VideoQualityTier = 0 | 1 | 2 | 3;

/**
 * Server-owned connection request deadline (120 seconds).
 * Does not apply once a request is accepted and a session starts.
 */
export const INVITE_TIMEOUT_MS = 120_000 as const;

/**
 * Presence heartbeat interval (10 seconds) and server-authoritative expiry timeout (30 seconds).
 * Presence freshness is always evaluated using server-generated timestamps.
 */
export const PRESENCE_HEARTBEAT_INTERVAL_MS = 10_000 as const;
export const PRESENCE_STALE_TIMEOUT_MS = 30_000 as const;
export const PRESENCE_SESSION_GRACE_TIMEOUT_MS = 60_000 as const;
export const PRESENCE_LOOKUP_MAX_BATCH_SIZE = 50 as const;
export const PRESENCE_LOOKUP_RATE_LIMIT_MAX_REQUESTS = 30 as const;
export const PRESENCE_LOOKUP_RATE_LIMIT_WINDOW_MS = 60_000 as const;

export type DevicePresenceConnectionState =
  | 'connecting'
  | 'online'
  | 'reconnecting'
  | 'offline'
  | 'unknown';

/**
 * Free-tier STUN-only ICE server configuration for WebRTC peer connections.
 * Media and private chat flow peer-to-peer (media A -> B, chat bidirectional via reliable DataChannel).
 * The Cloudflare Worker only coordinates signaling and session state.
 */
export const STUN_ICE_SERVERS: ReadonlyArray<{ readonly urls: string }> =
  Object.freeze([
    Object.freeze({ urls: 'stun:stun.l.google.com:19302' }),
    Object.freeze({ urls: 'stun:stun.cloudflare.com:3478' }),
  ]);

/**
 * Zero-bill pilot policy constants.
 * Strictly enforces STUN-only WebRTC, no TURN relays, no paid services, and no automatic upgrades.
 */
export const PILOT_NETWORK_POLICY = Object.freeze({
  stunOnly: true,
  turnEnabled: false,
  paidServicesEnabled: false,
  autoUpgradeEnabled: false,
  stunServers: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] as const,
  restrictiveNetworkLimitationMessage:
    'Direct peer-to-peer connection failed under STUN-only mode (stun:stun.l.google.com:19302, stun:stun.cloudflare.com:3478). Because this zero-bill pilot does not enable paid TURN relays, connections across symmetric NATs or UDP-blocking enterprise firewalls cannot complete. Switch to a less restrictive network or allow outbound UDP on ports 19302/3478.',
});

/**
 * Validates that an ICE server list contains only STUN URLs (`stun:` / `stuns:`)
 * and rejects any `turn:` or `turns:` relay servers.
 */
export function validateStunOnlyIceServers(
  iceServers: ReadonlyArray<{ readonly urls: string | readonly string[] }>
): { readonly valid: boolean; readonly rejectedUrls: readonly string[] } {
  const rejectedUrls: string[] = [];
  for (const entry of iceServers) {
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    for (const rawUrl of urls) {
      const normalized = String(rawUrl).trim().toLowerCase();
      if (!normalized.startsWith('stun:') && !normalized.startsWith('stuns:')) {
        rejectedUrls.push(String(rawUrl));
      }
    }
  }
  return {
    valid: rejectedUrls.length === 0 && iceServers.length > 0,
    rejectedUrls,
  };
}

/**
 * Friend Code format: ELM-XXXX-XXXX where X is an unambiguous uppercase alphanumeric
 * character (excluding 0, O, 1, I, L to prevent visual confusion).
 */
export const FRIEND_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ' as const;
export const FRIEND_CODE_REGEX =
  /^ELM-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/;

export function normalizeFriendCode(input: string): string {
  return input.trim().toUpperCase();
}

export function isValidFriendCode(input: string): boolean {
  return FRIEND_CODE_REGEX.test(normalizeFriendCode(input));
}

export function generateRandomFriendCode(
  getRandomBytes: (length: number) => Uint8Array = (len) => {
    const arr = new Uint8Array(len);
    crypto.getRandomValues(arr);
    return arr;
  }
): string {
  const bytes = getRandomBytes(8);
  let part1 = '';
  let part2 = '';
  for (let i = 0; i < 4; i++) {
    part1 += FRIEND_CODE_ALPHABET[bytes[i] % FRIEND_CODE_ALPHABET.length];
    part2 += FRIEND_CODE_ALPHABET[bytes[i + 4] % FRIEND_CODE_ALPHABET.length];
  }
  return `ELM-${part1}-${part2}`;
}

/**
 * Host (User A) capture toggles chosen independently before accepting an invite
 * and controllable individually during an active session.
 * Both audio options MUST default to OFF.
 * Screen Video refers strictly to a window or display selected by User A (never a webcam).
 */
export interface HostMediaSelection {
  readonly screenVideo: boolean;
  readonly microphoneAudio: boolean;
  readonly deviceAudio: boolean;
}

export const DEFAULT_HOST_MEDIA_SELECTION: HostMediaSelection = Object.freeze({
  screenVideo: false,
  microphoneAudio: false,
  deviceAudio: false,
});

export function sanitizeHostMediaSelection(
  input?: Partial<HostMediaSelection> | null
): HostMediaSelection {
  return {
    screenVideo: Boolean(input?.screenVideo),
    microphoneAudio: Boolean(input?.microphoneAudio),
    deviceAudio: Boolean(input?.deviceAudio),
  };
}

/**
 * Allowed screen capture surface types for User A (webcam is explicitly excluded).
 */
export type AllowedScreenSurface = 'window' | 'display';

/**
 * High-level session lifecycle states.
 * Note: Ended sessions ('ended') can NEVER be resumed; a fresh invite and fresh
 * acceptance using the permanent Friend Code are always required.
 */
export type SessionLifecycleState =
  | 'idle'
  | 'invite_pending'
  | 'accepted_chat_connected'
  | 'sharing_active'
  | 'ended';

/**
 * Reasons that immediately terminate an active session for both peers.
 * Minimizing the window is explicitly NOT a disconnect trigger.
 */
export type SessionTerminationReason =
  | 'user_top_bar_disconnect'
  | 'app_closed'
  | 'connection_lost'
  | 'invite_declined';

/**
 * Authenticated account profile stored in D1.
 * The Friend Code is generated once on initial account creation and reused across all
 * subsequent sign-ins and app restarts.
 */
export interface AccountProfile {
  readonly accountId: string;
  readonly provider: string;
  readonly providerSubject: string;
  readonly displayName: string;
  readonly friendCode: string;
  readonly createdAt: string;
}

export interface AuthSessionResponse {
  readonly token: string;
  readonly account: AccountProfile;
  readonly expiresAt: string;
}

/**
 * Standardized protocol error codes for invite, presence, and session enforcement.
 */
export type ProtocolErrorCode =
  | 'UNAUTHORIZED'
  | 'AUTH_PROVIDER_NOT_CONFIGURED'
  | 'INVALID_FRIEND_CODE_FORMAT'
  | 'FRIEND_CODE_NOT_FOUND'
  | 'SELF_INVITE_NOT_ALLOWED'
  | 'TARGET_OFFLINE'
  | 'DUPLICATE_PENDING_INVITE'
  | 'OUTGOING_INVITE_ALREADY_PENDING'
  | 'USER_ALREADY_IN_ACTIVE_SESSION'
  | 'SESSION_VIEWER_LIMIT_REACHED'
  | 'CANNOT_JOIN_VIEWER_SESSION'
  | 'INVITE_NOT_FOUND'
  | 'INVITE_ALREADY_RESOLVED'
  | 'INVITE_EXPIRED'
  | 'NOT_INVITE_OWNER'
  | 'NOT_INVITE_SENDER'
  | 'UNAUTHORIZED_SESSION_PARTICIPANT'
  | 'SIGNALING_NOT_ADMITTED_BEFORE_ACCEPTANCE'
  | 'SESSION_ALREADY_ENDED'
  | 'INVALID_SIGNAL_PAYLOAD'
  | 'RESTRICTIVE_NETWORK_STUN_ONLY_LIMITATION'
  | 'MEDIA_AND_CHAT_DEFERRED_IN_PHASE2'
  | 'INVALID_DEVICE_CREDENTIAL'
  | 'DEVICE_SECRET_MISMATCH'
  | 'INVALID_REQUEST'
  | 'RATE_LIMITED';

/**
 * Local-only user/device profile stored on-device and never transmitted to the backend.
 * Optional email/phone P2P sharing flags default to OFF (false).
 */
export interface LocalDeviceProfile {
  readonly name: string;
  readonly email: string;
  readonly phone: string;
  readonly shareEmailWithPeers?: boolean;
  readonly sharePhoneWithPeers?: boolean;
  readonly updatedAt: string;
}

export type DeviceRegistrationStatus =
  | 'unregistered'
  | 'registering'
  | 'registered'
  | 'offline'
  | 'error';

export interface AnonymousDeviceRegistrationRequest {
  readonly deviceId: string;
  readonly deviceSecret: string;
}

export interface AnonymousDeviceRegistrationResponse {
  readonly token: string;
  readonly expiresAt: string;
  readonly account: AccountProfile;
  readonly alreadyRegistered: boolean;
}

/**
 * Structured receipt produced by the unified idempotent session teardown path.
 * Repeated teardown calls for the same sessionId return `alreadyEnded: true`
 * and increment `duplicateCallCount` without throwing or repeating side effects.
 */
export interface SessionTeardownReceipt {
  readonly sessionId: string;
  readonly reason: SessionTerminationReason;
  readonly subReason: string;
  readonly initiatedByAccountId: string | null;
  readonly terminatedAt: string;
  readonly alreadyEnded: boolean;
  readonly duplicateCallCount: number;
  readonly hostTracksStoppedCount: number;
  readonly peerConnectionsClosed: boolean;
  readonly dataChannelsClosed: boolean;
  readonly guestViewerCleared: boolean;
  readonly permissionsInvalidated: boolean;
  readonly signalingMembershipInvalidated: boolean;
  readonly detectionTimeMs: number;
}

/**
 * Distinct media capture sources controlled strictly by Host A.
 */
export type MediaSourceKind =
  | 'screenVideo'
  | 'microphoneAudio'
  | 'deviceAudio';

export const STREAM_ID_BY_SOURCE: Readonly<Record<MediaSourceKind, string>> =
  Object.freeze({
    screenVideo: 'elm-stream-screenVideo',
    microphoneAudio: 'elm-stream-microphoneAudio',
    deviceAudio: 'elm-stream-deviceAudio',
  });

export type MediaSourceStatusKind =
  | 'off'
  | 'approved_awaiting_start'
  | 'starting'
  | 'active'
  | 'stopped_by_host'
  | 'permission_denied'
  | 'source_disappeared'
  | 'unsupported';

export interface MediaSourceStatusDescriptor {
  readonly source: MediaSourceKind;
  readonly approved: boolean;
  readonly active: boolean;
  readonly status: MediaSourceStatusKind;
  readonly message: string;
  readonly trackId: string | null;
  readonly streamId: string | null;
  readonly label: string | null;
}

export type HostMediaRuntimeState = Readonly<
  Record<MediaSourceKind, MediaSourceStatusDescriptor>
>;

export interface WebRtcTrackDescriptor {
  readonly source: MediaSourceKind;
  readonly kind: 'video' | 'audio';
  readonly trackId: string;
  readonly streamId: string;
  readonly label: string;
}

/**
 * WebRTC signaling payloads exchanged through SignalingCoordinator ONLY after
 * an invite is accepted. The Worker coordinates SDP/ICE and session state,
 * never media frames or chat payloads.
 */
export type WebRtcSignalPayload =
  | {
      readonly type: 'offer';
      readonly sdp: string;
      readonly activeTracks: readonly WebRtcTrackDescriptor[];
      readonly negotiationId?: string;
    }
  | {
      readonly type: 'answer';
      readonly sdp: string;
      readonly negotiationId?: string;
    }
  | {
      readonly type: 'ice-candidate';
      readonly candidate: string;
      readonly sdpMid: string | null;
      readonly sdpMLineIndex: number | null;
    }
  | {
      readonly type: 'media-status';
      readonly activeTracks: readonly WebRtcTrackDescriptor[];
      readonly sourceStatuses: Partial<
        Record<
          MediaSourceKind,
          { readonly status: MediaSourceStatusKind; readonly message: string }
        >
      >;
    }
  | {
      readonly type: 'ice-restart-request';
      readonly reason?: string;
      readonly requestedAt?: string;
    }
  | {
      readonly type: 'teardown';
      readonly reason: SessionTerminationReason;
      readonly subReason?: string;
    };

export interface WebRtcSignalEnvelope {
  readonly seq: number;
  readonly signalId: string;
  readonly sessionId: string;
  readonly senderAccountId: string;
  readonly targetAccountId: string;
  readonly payload: WebRtcSignalPayload;
  readonly createdAt: string;
}

/**
 * Ephemeral private chat message sent peer-to-peer over a reliable, ordered
 * WebRTC DataChannel ('elm-private-chat'). Never persisted in D1, SQLite, or disk.
 */
export type ChatDeliveryStatus = 'sent' | 'delivered' | 'seen';

export interface EphemeralChatMessage {
  readonly messageId: string;
  readonly sessionId: string;
  readonly senderAccountId: string;
  readonly senderDisplayName: string;
  readonly senderColorSlot?: ParticipantColorSlot;
  readonly text: string;
  readonly sentAt: string;
}

export type InviteIntent = 'connect' | 'invite';

export type InviteStatus =
  | 'pending'
  | 'accepted'
  | 'declined'
  | 'cancelled'
  | 'expired';

export interface InviteSummary {
  readonly inviteId: string;
  readonly requesterAccountId: string;
  readonly requesterFriendCode: string;
  readonly requesterDisplayName: string;
  readonly targetAccountId: string;
  readonly targetFriendCode: string;
  readonly targetDisplayName: string;
  readonly intent: InviteIntent;
  readonly hostMediaSelection?: HostMediaSelection;
  readonly status: InviteStatus;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly resolvedAt: string | null;
}

export interface SessionViewerSummary {
  readonly accountId: string;
  readonly friendCode: string;
  readonly displayName: string;
  readonly colorSlot: ViewerColorSlot;
  readonly joinedAt: string;
}

export interface ApprovedSessionSummary {
  readonly sessionId: string;
  readonly inviteId: string;
  readonly hostAccountId: string;
  readonly hostFriendCode: string;
  readonly hostDisplayName: string;
  readonly guestAccountId: string;
  readonly guestFriendCode: string;
  readonly guestDisplayName: string;
  readonly viewers?: readonly SessionViewerSummary[];
  readonly maxViewers?: number;
  readonly hostMediaSelection: HostMediaSelection;
  readonly createdAt: string;
}

/**
 * Returns the normalized list of active viewers for a session.
 * Falls back to the legacy single-guest fields when `viewers` is absent.
 */
export function getSessionViewers(
  session: ApprovedSessionSummary | null | undefined
): readonly SessionViewerSummary[] {
  if (!session) return [];
  if (Array.isArray(session.viewers) && session.viewers.length > 0) {
    return session.viewers;
  }
  if (session.guestAccountId) {
    return [
      {
        accountId: session.guestAccountId,
        friendCode: session.guestFriendCode,
        displayName: session.guestDisplayName,
        colorSlot: 1,
        joinedAt: session.createdAt,
      },
    ];
  }
  return [];
}

/**
 * Resolves the deterministic color slot (0 = Host, 1..4 = Viewer) for a participant.
 */
export function getParticipantColorSlot(
  session: ApprovedSessionSummary | null | undefined,
  accountId: string
): ParticipantColorSlot {
  if (!session) return 1;
  if (accountId === session.hostAccountId) return 0;
  const viewers = getSessionViewers(session);
  const found = viewers.find((v) => v.accountId === accountId);
  if (found) return found.colorSlot;
  return 1;
}

export interface PresenceStateSnapshot {
  readonly online: boolean;
  readonly account: AccountProfile;
  readonly incomingInvites: readonly InviteSummary[];
  readonly outgoingInvite: InviteSummary | null;
  readonly recentExpiredOutgoingInvite?: InviteSummary | null;
  readonly activeSession: ApprovedSessionSummary | null;
}

/**
 * WebSocket / Server-to-Client real-time events from SignalingCoordinator DO.
 */
export type CoordinatorServerEvent =
  | {
      readonly type: 'presence:snapshot';
      readonly snapshot: PresenceStateSnapshot;
    }
  | {
      readonly type: 'invite:incoming';
      readonly invite: InviteSummary;
    }
  | {
      readonly type: 'invite:updated';
      readonly invite: InviteSummary;
      readonly reason?: string;
    }
  | {
      readonly type: 'session:approved';
      readonly session: ApprovedSessionSummary;
    }
  | {
      readonly type: 'session:viewer-joined';
      readonly session: ApprovedSessionSummary;
      readonly viewer: SessionViewerSummary;
    }
  | {
      readonly type: 'session:viewer-left';
      readonly session: ApprovedSessionSummary;
      readonly viewerAccountId: string;
      readonly reason: SessionTerminationReason;
      readonly subReason?: string;
    }
  | {
      readonly type: 'session:signal';
      readonly envelope: WebRtcSignalEnvelope;
    }
  | {
      readonly type: 'session:ended';
      readonly sessionId: string;
      readonly reason: SessionTerminationReason;
      readonly subReason?: string;
      readonly receipt?: SessionTeardownReceipt;
    }
  | {
      readonly type: 'presence:pong';
      readonly serverTime: string;
    }
  | {
      readonly type: 'session:signals-batch';
      readonly sessionId: string;
      readonly signals: readonly WebRtcSignalEnvelope[];
    }
  | {
      readonly type: 'session:heartbeat-ack';
      readonly sessionId: string;
      readonly heartbeatAtMs: number;
    }
  | {
      readonly type: 'error';
      readonly code: ProtocolErrorCode;
      readonly message: string;
    };

/**
 * WebSocket / Client-to-Server real-time messages sent to SignalingCoordinator DO.
 */
export type CoordinatorClientEvent =
  | {
      readonly type: 'presence:ping';
      readonly lightweight?: boolean;
    }
  | {
      readonly type: 'session:heartbeat';
      readonly sessionId: string;
      readonly timestampMs?: number;
    }
  | {
      readonly type: 'session:sync';
      readonly sessionId: string;
      readonly afterSeq: number;
    }
  | {
      readonly type: 'session:signal';
      readonly sessionId: string;
      readonly friendCode?: string;
      readonly targetAccountId?: string;
      readonly payload: WebRtcSignalPayload;
    };

/**
 * Pilot installer & download metadata served by the Worker download page (`GET /download/manifest.json`).
 */
export interface PilotDownloadManifest {
  readonly appName: string;
  readonly version: string;
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly platform: 'win32-x64';
  readonly installerFilename: string;
  readonly installerDownloadUrl: string;
  readonly installerSha256: string;
  readonly autoUpgradeEnabled: false;
  readonly stunOnlyPilot: true;
  readonly turnEnabled: false;
  readonly paidServicesEnabled: false;
  readonly stunServers: readonly string[];
  readonly restrictiveNetworkNotice: string;
}

/**
 * Required backend capabilities expected by the current desktop client.
 * Older Workers (e.g. pre-f7b8477) omit `capabilities` on GET /health.
 */
export const REQUIRED_API_CAPABILITIES = Object.freeze([
  'presence_heartbeat',
  'presence_lookup',
  'invite_cancel',
  'session_heartbeat',
  'mutation_snapshots',
  'multi_viewer_sessions',
] as const);

export type ApiCapability = (typeof REQUIRED_API_CAPABILITIES)[number];

export interface BackendCompatibilityStatus {
  readonly checked: boolean;
  readonly compatible: boolean;
  readonly missingCapabilities: readonly string[];
  readonly serverProtocolVersion: string | null;
  readonly message: string | null;
}

/**
 * API health check response contract.
 */
export interface ApiHealthResponse {
  readonly status: 'ok';
  readonly phase: 'phase-5-staging-and-installer-pilot';
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly timestamp: string;
  readonly capabilities?: readonly string[];
}
