import {
  DEFAULT_LIVENESS_CONFIG,
  INVITE_TIMEOUT_MS,
  MAX_SESSION_VIEWERS,
  PRESENCE_LOOKUP_RATE_LIMIT_MAX_REQUESTS,
  PRESENCE_LOOKUP_RATE_LIMIT_WINDOW_MS,
  PRESENCE_SESSION_GRACE_TIMEOUT_MS,
  PRESENCE_STALE_TIMEOUT_MS,
  sanitizeHostMediaSelection,
  VIEWER_COLOR_SLOTS,
  type AccountProfile,
  type ApprovedSessionSummary,
  type CoordinatorClientEvent,
  type CoordinatorServerEvent,
  type HostMediaSelection,
  type InviteIntent,
  type InviteStatus,
  type InviteSummary,
  type PresenceStateSnapshot,
  type ProtocolErrorCode,
  type SessionTeardownReceipt,
  type SessionTerminationReason,
  type SessionViewerSummary,
  type ViewerColorSlot,
  type WebRtcSignalEnvelope,
  type WebRtcSignalPayload,
} from '@elm/protocol';

interface InviteRow extends Record<string, SqlStorageValue> {
  invite_id: string;
  requester_account_id: string;
  requester_friend_code: string;
  requester_display_name: string;
  target_account_id: string;
  target_friend_code: string;
  target_display_name: string;
  intent: string;
  host_media_selection_json: string;
  status: string;
  created_at: string;
  expires_at: string;
  resolved_at: string | null;
}

interface ActiveSessionRow extends Record<string, SqlStorageValue> {
  session_id: string;
  invite_id: string;
  host_account_id: string;
  host_friend_code: string;
  host_display_name: string;
  guest_account_id: string;
  guest_friend_code: string;
  guest_display_name: string;
  host_media_selection_json: string;
  created_at: string;
  last_host_heartbeat_at: string;
  last_guest_heartbeat_at: string;
}

interface ActiveSessionViewerRow extends Record<string, SqlStorageValue> {
  session_id: string;
  viewer_account_id: string;
  viewer_friend_code: string;
  viewer_display_name: string;
  color_slot: number;
  joined_at: string;
  last_heartbeat_at: string;
}

interface TerminatedSessionRow extends Record<string, SqlStorageValue> {
  session_id: string;
  invite_id: string;
  host_account_id: string;
  guest_account_id: string;
  viewer_account_ids_json: string | null;
  reason: string;
  sub_reason: string;
  initiated_by_account_id: string | null;
  terminated_at: string;
  duplicate_call_count: number;
  detection_time_ms: number;
}

interface SessionSignalRow extends Record<string, SqlStorageValue> {
  seq: number;
  signal_id: string;
  session_id: string;
  sender_account_id: string;
  target_account_id: string;
  payload_json: string;
  created_at: string;
}

function mapInviteRow(row: InviteRow): InviteSummary {
  const intent: InviteIntent = row.intent === 'invite' ? 'invite' : 'connect';
  let hostMediaSelection: HostMediaSelection | undefined;
  if (intent === 'invite') {
    try {
      hostMediaSelection = sanitizeHostMediaSelection(
        JSON.parse(row.host_media_selection_json || '{}') as Partial<HostMediaSelection>
      );
    } catch {
      hostMediaSelection = sanitizeHostMediaSelection({ screenVideo: true });
    }
  }
  const createdMs = Date.parse(row.created_at);
  const fallbackExpiresAt = Number.isFinite(createdMs)
    ? new Date(createdMs + INVITE_TIMEOUT_MS).toISOString()
    : row.created_at;
  return {
    inviteId: row.invite_id,
    requesterAccountId: row.requester_account_id,
    requesterFriendCode: row.requester_friend_code,
    requesterDisplayName: row.requester_display_name,
    targetAccountId: row.target_account_id,
    targetFriendCode: row.target_friend_code,
    targetDisplayName: row.target_display_name,
    intent,
    ...(hostMediaSelection ? { hostMediaSelection } : {}),
    status: row.status as InviteStatus,
    createdAt: row.created_at,
    expiresAt: row.expires_at || fallbackExpiresAt,
    resolvedAt: row.resolved_at,
  };
}

function mapSessionRow(
  row: ActiveSessionRow,
  viewerRows?: readonly ActiveSessionViewerRow[]
): ApprovedSessionSummary {
  let media: HostMediaSelection = {
    screenVideo: false,
    microphoneAudio: false,
    deviceAudio: false,
  };
  try {
    media = sanitizeHostMediaSelection(
      JSON.parse(row.host_media_selection_json) as Partial<HostMediaSelection>
    );
  } catch {
    // Use safe default OFF
  }
  const viewers: SessionViewerSummary[] =
    viewerRows && viewerRows.length > 0
      ? viewerRows.map((v) => ({
          accountId: v.viewer_account_id,
          friendCode: v.viewer_friend_code,
          displayName: v.viewer_display_name,
          colorSlot: (
            v.color_slot >= 1 && v.color_slot <= 4 ? v.color_slot : 1
          ) as ViewerColorSlot,
          joinedAt: v.joined_at,
        }))
      : row.guest_account_id
      ? [
          {
            accountId: row.guest_account_id,
            friendCode: row.guest_friend_code,
            displayName: row.guest_display_name,
            colorSlot: 1,
            joinedAt: row.created_at,
          },
        ]
      : [];
  const primary = viewers[0];
  return {
    sessionId: row.session_id,
    inviteId: row.invite_id,
    hostAccountId: row.host_account_id,
    hostFriendCode: row.host_friend_code,
    hostDisplayName: row.host_display_name,
    guestAccountId: primary?.accountId ?? row.guest_account_id,
    guestFriendCode: primary?.friendCode ?? row.guest_friend_code,
    guestDisplayName: primary?.displayName ?? row.guest_display_name,
    viewers,
    maxViewers: MAX_SESSION_VIEWERS,
    hostMediaSelection: media,
    createdAt: row.created_at,
  };
}

function errorResponse(
  status: number,
  code: ProtocolErrorCode,
  message: string,
  extra?: Record<string, unknown>
): Response {
  return Response.json(
    {
      error: code,
      message,
      ...extra,
    },
    { status }
  );
}

/**
 * SQLite-backed Durable Object coordinating authenticated presence, incoming/outgoing
 * Friend Code invites, and 1:1 session approval enforcement.
 */
const REGISTER_RATE_LIMIT_MAX_REQUESTS = 25;
const REGISTER_RATE_LIMIT_WINDOW_MS = 60_000;
const INVITE_RATE_LIMIT_MAX_REQUESTS = 20;
const INVITE_RATE_LIMIT_WINDOW_MS = 60_000;
const SIGNAL_RATE_LIMIT_MAX_REQUESTS = 180;
const SIGNAL_RATE_LIMIT_WINDOW_MS = 60_000;
const PRESENCE_PRUNE_THROTTLE_MS = 5_000;
const DO_CLEANUP_ALARM_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RESOLVED_INVITE_RETENTION_MS = 24 * 60 * 60 * 1000;
const TERMINATED_SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const ORPHAN_SIGNAL_RETENTION_MS = 60 * 60 * 1000;
const MAX_WS_SOCKETS_PER_ACCOUNT = 4;

interface WsConnectionAttachment {
  readonly account: AccountProfile;
  readonly connectedAtMs: number;
}

export class SignalingCoordinator implements DurableObject {
  private readonly state: DurableObjectState;
  private readonly legacySocketsByAccount = new Map<string, Set<WebSocket>>();
  private readonly socketAccountsFallback = new WeakMap<WebSocket, AccountProfile>();
  private readonly lookupRateWindows = new Map<string, number[]>();
  private readonly registerRateWindows = new Map<string, number[]>();
  private readonly inviteRateWindows = new Map<string, number[]>();
  private readonly signalRateWindows = new Map<string, number[]>();
  private readonly now: () => number;
  private schemaInitialized = false;
  private lastPresencePruneMs = 0;

  constructor(
    state: DurableObjectState,
    _env: unknown,
    options?: { readonly now?: () => number }
  ) {
    this.state = state;
    this.now = options?.now ?? (() => Date.now());
  }

  private ensureSchema(): void {
    if (this.schemaInitialized) return;
    const sql = this.state.storage.sql;

    sql.exec(`
      CREATE TABLE IF NOT EXISTS presence_sessions (
        account_id TEXT PRIMARY KEY,
        friend_code TEXT NOT NULL,
        display_name TEXT NOT NULL,
        connected_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS invites (
        invite_id TEXT PRIMARY KEY,
        requester_account_id TEXT NOT NULL,
        requester_friend_code TEXT NOT NULL,
        requester_display_name TEXT NOT NULL,
        target_account_id TEXT NOT NULL,
        target_friend_code TEXT NOT NULL,
        target_display_name TEXT NOT NULL,
        intent TEXT NOT NULL DEFAULT 'connect',
        host_media_selection_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL DEFAULT '',
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS active_sessions (
        session_id TEXT PRIMARY KEY,
        invite_id TEXT NOT NULL UNIQUE,
        host_account_id TEXT NOT NULL UNIQUE,
        host_friend_code TEXT NOT NULL,
        host_display_name TEXT NOT NULL,
        guest_account_id TEXT NOT NULL UNIQUE,
        guest_friend_code TEXT NOT NULL,
        guest_display_name TEXT NOT NULL,
        host_media_selection_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_host_heartbeat_at TEXT NOT NULL,
        last_guest_heartbeat_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS active_session_viewers (
        session_id TEXT NOT NULL,
        viewer_account_id TEXT NOT NULL UNIQUE,
        viewer_friend_code TEXT NOT NULL,
        viewer_display_name TEXT NOT NULL,
        color_slot INTEGER NOT NULL,
        joined_at TEXT NOT NULL,
        last_heartbeat_at TEXT NOT NULL,
        PRIMARY KEY (session_id, viewer_account_id)
      );

      CREATE TABLE IF NOT EXISTS terminated_sessions (
        session_id TEXT PRIMARY KEY,
        invite_id TEXT NOT NULL,
        host_account_id TEXT NOT NULL,
        guest_account_id TEXT NOT NULL,
        viewer_account_ids_json TEXT NOT NULL DEFAULT '[]',
        reason TEXT NOT NULL,
        sub_reason TEXT NOT NULL,
        initiated_by_account_id TEXT,
        terminated_at TEXT NOT NULL,
        duplicate_call_count INTEGER NOT NULL DEFAULT 0,
        detection_time_ms INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS session_signals (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        signal_id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        sender_account_id TEXT NOT NULL,
        target_account_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);

    // Idempotent column upgrades for existing Durable Object SQLite tables
    for (const stmt of [
      `ALTER TABLE invites ADD COLUMN intent TEXT NOT NULL DEFAULT 'connect'`,
      `ALTER TABLE invites ADD COLUMN host_media_selection_json TEXT NOT NULL DEFAULT '{}'`,
      `ALTER TABLE invites ADD COLUMN expires_at TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE terminated_sessions ADD COLUMN viewer_account_ids_json TEXT NOT NULL DEFAULT '[]'`,
    ]) {
      try {
        sql.exec(stmt);
      } catch {
        // Column already exists
      }
    }

    // Create secondary indexes AFTER column upgrades so legacy DOs upgrade cleanly
    sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_invites_status_expires
        ON invites(status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_invites_target_status
        ON invites(target_account_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_invites_requester_status
        ON invites(requester_account_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_session_signals_session_seq
        ON session_signals(session_id, seq);
    `);

    // Backfill pre-existing 1:1 active_sessions rows into active_session_viewers
    // so live Worker upgrades preserve Viewer 1 in slot 1 without overwriting
    // sessions that already have viewer rows.
    sql.exec(`
      INSERT OR IGNORE INTO active_session_viewers (
        session_id,
        viewer_account_id,
        viewer_friend_code,
        viewer_display_name,
        color_slot,
        joined_at,
        last_heartbeat_at
      )
      SELECT
        s.session_id,
        s.guest_account_id,
        s.guest_friend_code,
        s.guest_display_name,
        1,
        s.created_at,
        s.last_guest_heartbeat_at
      FROM active_sessions s
      WHERE s.guest_account_id IS NOT NULL
        AND s.guest_account_id != ''
        AND NOT EXISTS (
          SELECT 1 FROM active_session_viewers v
          WHERE v.session_id = s.session_id
        )
    `);

    this.schemaInitialized = true;
    if (
      typeof this.state.setWebSocketAutoResponse === 'function' &&
      typeof WebSocketRequestResponsePair === 'function'
    ) {
      try {
        this.state.setWebSocketAutoResponse(
          new WebSocketRequestResponsePair('ping', 'pong')
        );
      } catch {
        // Ignore if test double omits WebSocketRequestResponsePair runtime
      }
    }
    void this.ensureCleanupAlarmScheduled();
  }

  private async ensureCleanupAlarmScheduled(): Promise<void> {
    try {
      const storage = this.state.storage as DurableObjectStorage & {
        getAlarm?: () => Promise<number | null>;
        setAlarm?: (scheduledTime: number | Date) => Promise<void>;
      };
      if (
        typeof storage?.getAlarm !== 'function' ||
        typeof storage?.setAlarm !== 'function'
      ) {
        return;
      }
      const existing = await storage.getAlarm();
      if (existing === null) {
        await storage.setAlarm(this.now() + DO_CLEANUP_ALARM_INTERVAL_MS);
      }
    } catch {
      // Ignore alarm scheduling failures in restricted/mock environments
    }
  }

  /**
   * Daily Durable Object Alarm to prune old resolved invites (>24h), old
   * terminated sessions (>7d), and orphaned signals (>1h). Never deletes active
   * sessions, active viewers, or pending invites.
   */
  public async alarm(): Promise<void> {
    this.ensureSchema();
    const sql = this.state.storage.sql;
    const nowMs = this.now();
    const inviteCutoffIso = new Date(nowMs - RESOLVED_INVITE_RETENTION_MS).toISOString();
    const termCutoffIso = new Date(nowMs - TERMINATED_SESSION_RETENTION_MS).toISOString();
    const signalCutoffIso = new Date(nowMs - ORPHAN_SIGNAL_RETENTION_MS).toISOString();

    sql.exec(
      `DELETE FROM invites
       WHERE status IN ('accepted', 'declined', 'cancelled', 'expired')
         AND resolved_at IS NOT NULL
         AND resolved_at < ?`,
      inviteCutoffIso
    );
    sql.exec(
      `DELETE FROM terminated_sessions
       WHERE terminated_at < ?`,
      termCutoffIso
    );
    sql.exec(
      `DELETE FROM session_signals
       WHERE created_at < ?
         AND session_id NOT IN (SELECT session_id FROM active_sessions)`,
      signalCutoffIso
    );

    try {
      const storage = this.state.storage as DurableObjectStorage & {
        setAlarm?: (scheduledTime: number | Date) => Promise<void>;
      };
      if (typeof storage?.setAlarm === 'function') {
        await storage.setAlarm(nowMs + DO_CLEANUP_ALARM_INTERVAL_MS);
      }
    } catch {
      // Ignore alarm re-arm failure
    }
  }

  private isAccountOnline(
    accountId: string,
    nowMs: number = this.now()
  ): boolean {
    this.ensureSchema();
    const rows = this.state.storage.sql
      .exec<{ account_id: string; updated_at: string }>(
        `SELECT account_id, updated_at FROM presence_sessions WHERE account_id = ?`,
        accountId
      )
      .toArray();
    if (rows.length === 0) return false;
    const updatedMs = Date.parse(rows[0].updated_at);
    const hasActiveSession = this.getActiveSessionForAccount(accountId) !== null;
    const staleThresholdMs = hasActiveSession
      ? PRESENCE_SESSION_GRACE_TIMEOUT_MS
      : PRESENCE_STALE_TIMEOUT_MS;
    if (!Number.isFinite(updatedMs) || nowMs - updatedMs > staleThresholdMs) {
      this.markAccountOffline(accountId, 'connection_lost', 'presence_stale');
      return false;
    }
    return true;
  }

  private refreshExistingPresence(
    account: AccountProfile,
    nowMs: number = this.now()
  ): void {
    if (!this.isAccountOnline(account.accountId, nowMs)) {
      return;
    }
    this.state.storage.sql.exec(
      `UPDATE presence_sessions SET updated_at = ? WHERE account_id = ?`,
      new Date(nowMs).toISOString(),
      account.accountId
    );
  }

  private checkSlidingWindowRateLimit(
    windows: Map<string, number[]>,
    key: string,
    maxRequests: number,
    windowMs: number,
    nowMs: number = this.now()
  ): { readonly allowed: boolean; readonly retryAfterSec: number } {
    const cutoff = nowMs - windowMs;
    if (windows.size > 500) {
      for (const [k, tsList] of windows.entries()) {
        if (tsList.length === 0 || tsList[tsList.length - 1] <= cutoff) {
          windows.delete(k);
        }
      }
    }
    const prev = windows.get(key) ?? [];
    const recent = prev.filter((ts) => ts > cutoff);
    if (recent.length >= maxRequests) {
      const oldestMs = recent[0] ?? nowMs;
      const retryAfterMs = Math.max(1000, oldestMs + windowMs - nowMs);
      windows.set(key, recent);
      return {
        allowed: false,
        retryAfterSec: Math.ceil(retryAfterMs / 1000),
      };
    }
    recent.push(nowMs);
    windows.set(key, recent);
    return { allowed: true, retryAfterSec: 0 };
  }

  private checkLookupRateLimit(
    callerAccountId: string,
    nowMs: number = this.now()
  ): { readonly allowed: boolean; readonly retryAfterSec: number } {
    return this.checkSlidingWindowRateLimit(
      this.lookupRateWindows,
      callerAccountId,
      PRESENCE_LOOKUP_RATE_LIMIT_MAX_REQUESTS,
      PRESENCE_LOOKUP_RATE_LIMIT_WINDOW_MS,
      nowMs
    );
  }

  private pruneStalePresences(nowMs: number = this.now()): void {
    this.ensureSchema();
    const rows = this.state.storage.sql
      .exec<{ account_id: string; updated_at: string }>(
        `SELECT account_id, updated_at FROM presence_sessions`
      )
      .toArray();
    for (const row of rows) {
      const updatedMs = Date.parse(row.updated_at);
      const hasActiveSession =
        this.getActiveSessionForAccount(row.account_id) !== null;
      const staleThresholdMs = hasActiveSession
        ? PRESENCE_SESSION_GRACE_TIMEOUT_MS
        : PRESENCE_STALE_TIMEOUT_MS;
      if (!Number.isFinite(updatedMs) || nowMs - updatedMs > staleThresholdMs) {
        this.markAccountOffline(row.account_id, 'connection_lost', 'presence_stale');
      }
    }
  }

  private expireStaleInvites(nowMs: number = this.now()): void {
    this.ensureSchema();
    if (
      this.lastPresencePruneMs === 0 ||
      nowMs < this.lastPresencePruneMs ||
      nowMs - this.lastPresencePruneMs >= PRESENCE_PRUNE_THROTTLE_MS
    ) {
      this.lastPresencePruneMs = nowMs;
      this.pruneStalePresences(nowMs);
    }
    const sql = this.state.storage.sql;
    const nowIso = new Date(nowMs).toISOString();
    const pendingRows = sql
      .exec<InviteRow>(`SELECT * FROM invites WHERE status = 'pending'`)
      .toArray();

    for (const row of pendingRows) {
      const expiresMs = row.expires_at
        ? Date.parse(row.expires_at)
        : Date.parse(row.created_at) + INVITE_TIMEOUT_MS;
      if (Number.isFinite(expiresMs) && nowMs >= expiresMs) {
        sql.exec(
          `UPDATE invites SET status = 'expired', resolved_at = ?
           WHERE invite_id = ? AND status = 'pending'`,
          nowIso,
          row.invite_id
        );
        const expired = mapInviteRow({
          ...row,
          status: 'expired',
          resolved_at: nowIso,
        });
        this.sendEventToAccount(row.requester_account_id, {
          type: 'invite:updated',
          invite: expired,
          reason: 'expired',
        });
        this.sendEventToAccount(row.target_account_id, {
          type: 'invite:updated',
          invite: expired,
          reason: 'expired',
        });
      }
    }
  }

  private getSessionViewerRows(sessionId: string): ActiveSessionViewerRow[] {
    this.ensureSchema();
    return this.state.storage.sql
      .exec<ActiveSessionViewerRow>(
        `SELECT * FROM active_session_viewers
         WHERE session_id = ?
         ORDER BY color_slot ASC, joined_at ASC`,
        sessionId
      )
      .toArray();
  }

  private hydrateSessionRow(row: ActiveSessionRow): ApprovedSessionSummary {
    const viewers = this.getSessionViewerRows(row.session_id);
    return mapSessionRow(row, viewers);
  }

  private isSessionParticipant(
    session: ApprovedSessionSummary,
    accountId: string
  ): boolean {
    if (session.hostAccountId === accountId) return true;
    const viewers = session.viewers ?? [];
    if (viewers.some((v) => v.accountId === accountId)) return true;
    return session.guestAccountId === accountId;
  }

  private isTerminatedSessionParticipant(
    row: TerminatedSessionRow,
    accountId: string
  ): boolean {
    if (row.host_account_id === accountId || row.guest_account_id === accountId) {
      return true;
    }
    if (row.viewer_account_ids_json) {
      try {
        const ids = JSON.parse(row.viewer_account_ids_json) as unknown;
        if (Array.isArray(ids) && ids.includes(accountId)) {
          return true;
        }
      } catch {
        // Ignore malformed JSON
      }
    }
    return false;
  }

  private allocateViewerColorSlot(sessionId: string): ViewerColorSlot | null {
    const used = new Set(
      this.getSessionViewerRows(sessionId).map((r) => r.color_slot)
    );
    for (const slot of VIEWER_COLOR_SLOTS) {
      if (!used.has(slot)) return slot;
    }
    return null;
  }

  private getActiveSessionForAccount(
    accountId: string
  ): ApprovedSessionSummary | null {
    this.ensureSchema();
    const hostRows = this.state.storage.sql
      .exec<ActiveSessionRow>(
        `SELECT * FROM active_sessions
         WHERE host_account_id = ? OR guest_account_id = ?
         LIMIT 1`,
        accountId,
        accountId
      )
      .toArray();
    if (hostRows.length > 0) {
      return this.hydrateSessionRow(hostRows[0]);
    }
    const viewerRows = this.state.storage.sql
      .exec<{ session_id: string }>(
        `SELECT session_id FROM active_session_viewers
         WHERE viewer_account_id = ?
         LIMIT 1`,
        accountId
      )
      .toArray();
    if (viewerRows.length > 0) {
      const sessRows = this.state.storage.sql
        .exec<ActiveSessionRow>(
          `SELECT * FROM active_sessions WHERE session_id = ? LIMIT 1`,
          viewerRows[0].session_id
        )
        .toArray();
      if (sessRows.length > 0) {
        return this.hydrateSessionRow(sessRows[0]);
      }
    }
    return null;
  }

  private getPendingIncomingInvites(
    accountId: string,
    options?: { readonly skipExpiryCheck?: boolean }
  ): InviteSummary[] {
    if (!options?.skipExpiryCheck) {
      this.expireStaleInvites();
    }
    return this.state.storage.sql
      .exec<InviteRow>(
        `SELECT * FROM invites
         WHERE target_account_id = ? AND status = 'pending'
         ORDER BY created_at ASC, rowid ASC`,
        accountId
      )
      .toArray()
      .map(mapInviteRow);
  }

  private getPendingOutgoingInvite(
    accountId: string,
    options?: { readonly skipExpiryCheck?: boolean }
  ): InviteSummary | null {
    if (!options?.skipExpiryCheck) {
      this.expireStaleInvites();
    }
    const rows = this.state.storage.sql
      .exec<InviteRow>(
        `SELECT * FROM invites
         WHERE requester_account_id = ? AND status = 'pending'
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
        accountId
      )
      .toArray();
    return rows.length > 0 ? mapInviteRow(rows[0]) : null;
  }

  private getRecentExpiredOutgoingInvite(accountId: string): InviteSummary | null {
    const latestRows = this.state.storage.sql
      .exec<InviteRow>(
        `SELECT * FROM invites
         WHERE requester_account_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
        accountId
      )
      .toArray();
    if (latestRows.length === 0) return null;
    const latest = latestRows[0];
    if (latest.status !== 'expired') return null;
    return mapInviteRow(latest);
  }

  private buildPresenceSnapshot(account: AccountProfile): PresenceStateSnapshot {
    this.ensureSchema();
    this.expireStaleInvites();
    const outgoingInvite = this.getPendingOutgoingInvite(account.accountId, {
      skipExpiryCheck: true,
    });
    const activeSession = this.getActiveSessionForAccount(account.accountId);
    return {
      online: this.isAccountOnline(account.accountId),
      account,
      incomingInvites: this.getPendingIncomingInvites(account.accountId, {
        skipExpiryCheck: true,
      }),
      outgoingInvite,
      recentExpiredOutgoingInvite:
        !outgoingInvite && !activeSession
          ? this.getRecentExpiredOutgoingInvite(account.accountId)
          : null,
      activeSession,
    };
  }

  private getAccountWebSockets(accountId: string): WebSocket[] {
    if (typeof this.state.getWebSockets === 'function') {
      return this.state.getWebSockets(`acct:${accountId}`);
    }
    return Array.from(this.legacySocketsByAccount.get(accountId) ?? []);
  }

  private getSocketAccount(ws: WebSocket): AccountProfile | null {
    const withAttachment = ws as WebSocket & {
      deserializeAttachment?: () => unknown;
    };
    if (typeof withAttachment.deserializeAttachment === 'function') {
      try {
        const attachment = withAttachment.deserializeAttachment() as
          | Partial<WsConnectionAttachment>
          | null
          | undefined;
        if (attachment?.account?.accountId) {
          return attachment.account;
        }
      } catch {
        // Ignore attachment deserialization errors and fall back
      }
    }
    return this.socketAccountsFallback.get(ws) ?? null;
  }

  private sendEventToAccount(
    accountId: string,
    event: CoordinatorServerEvent
  ): void {
    const sockets = this.getAccountWebSockets(accountId);
    if (sockets.length === 0) return;
    const payload = JSON.stringify(event);
    for (const ws of sockets) {
      try {
        ws.send(payload);
      } catch {
        // Ignore closed socket errors
      }
    }
  }

  private markAccountOnline(account: AccountProfile): void {
    this.ensureSchema();
    const now = new Date(this.now()).toISOString();
    this.state.storage.sql.exec(
      `INSERT INTO presence_sessions (account_id, friend_code, display_name, connected_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET
         friend_code = excluded.friend_code,
         display_name = excluded.display_name,
         updated_at = excluded.updated_at`,
      account.accountId,
      account.friendCode,
      account.displayName,
      now,
      now
    );
  }

  private mapTerminatedReceipt(
    row: TerminatedSessionRow,
    alreadyEnded: boolean
  ): SessionTeardownReceipt {
    return {
      sessionId: row.session_id,
      reason: row.reason as SessionTerminationReason,
      subReason: row.sub_reason,
      initiatedByAccountId: row.initiated_by_account_id,
      terminatedAt: row.terminated_at,
      alreadyEnded,
      duplicateCallCount: row.duplicate_call_count,
      hostTracksStoppedCount: 0,
      peerConnectionsClosed: true,
      dataChannelsClosed: true,
      guestViewerCleared: true,
      permissionsInvalidated: true,
      signalingMembershipInvalidated: true,
      detectionTimeMs: row.detection_time_ms,
    };
  }

  /**
   * Removes a single viewer from an active multi-viewer session (when >= 2 viewers
   * are connected), leaving the Host and remaining viewers connected and allowing
   * the departing viewer to rejoin later via a fresh invite + Host Accept.
   */
  private removeViewerFromMultiSession(params: {
    active: ActiveSessionRow;
    viewerAccountId: string;
    reason: SessionTerminationReason;
    subReason: string;
    detectionTimeMs?: number;
  }): {
    ok: true;
    status: 200;
    disconnected: true;
    alreadyEnded: false;
    sessionId: string;
    receipt: SessionTeardownReceipt;
    updatedSession: ApprovedSessionSummary;
  } {
    const sql = this.state.storage.sql;
    const now = new Date(this.now()).toISOString();
    const detectionTimeMs = Math.max(1, Math.round(params.detectionTimeMs ?? 1));

    sql.exec(
      `DELETE FROM active_session_viewers
       WHERE session_id = ? AND viewer_account_id = ?`,
      params.active.session_id,
      params.viewerAccountId
    );
    sql.exec(
      `DELETE FROM session_signals
       WHERE session_id = ?
         AND (sender_account_id = ? OR target_account_id = ?)`,
      params.active.session_id,
      params.viewerAccountId,
      params.viewerAccountId
    );

    const remainingViewers = this.getSessionViewerRows(params.active.session_id);
    if (
      params.active.guest_account_id === params.viewerAccountId &&
      remainingViewers.length > 0
    ) {
      const nextPrimary = remainingViewers[0];
      sql.exec(
        `UPDATE active_sessions
         SET guest_account_id = ?,
             guest_friend_code = ?,
             guest_display_name = ?,
             last_guest_heartbeat_at = ?
         WHERE session_id = ?`,
        nextPrimary.viewer_account_id,
        nextPrimary.viewer_friend_code,
        nextPrimary.viewer_display_name,
        nextPrimary.last_heartbeat_at,
        params.active.session_id
      );
    }

    const refreshedRows = sql
      .exec<ActiveSessionRow>(
        `SELECT * FROM active_sessions WHERE session_id = ? LIMIT 1`,
        params.active.session_id
      )
      .toArray();
    const updatedSession = this.hydrateSessionRow(
      refreshedRows[0] ?? params.active
    );

    const receipt: SessionTeardownReceipt = {
      sessionId: params.active.session_id,
      reason: params.reason,
      subReason: params.subReason,
      initiatedByAccountId: params.viewerAccountId,
      terminatedAt: now,
      alreadyEnded: false,
      duplicateCallCount: 0,
      hostTracksStoppedCount: 0,
      peerConnectionsClosed: true,
      dataChannelsClosed: true,
      guestViewerCleared: true,
      permissionsInvalidated: true,
      signalingMembershipInvalidated: true,
      detectionTimeMs,
    };

    // Notify departing viewer that their view has ended
    this.sendEventToAccount(params.viewerAccountId, {
      type: 'session:ended',
      sessionId: params.active.session_id,
      reason: params.reason,
      subReason: params.subReason,
      receipt,
    });

    // Notify Host and remaining viewers that only this viewer left
    const leftEvent: CoordinatorServerEvent = {
      type: 'session:viewer-left',
      session: updatedSession,
      viewerAccountId: params.viewerAccountId,
      reason: params.reason,
      subReason: params.subReason,
    };
    this.sendEventToAccount(params.active.host_account_id, leftEvent);
    for (const v of remainingViewers) {
      this.sendEventToAccount(v.viewer_account_id, leftEvent);
    }

    return {
      ok: true,
      status: 200,
      disconnected: true,
      alreadyEnded: false,
      sessionId: params.active.session_id,
      receipt,
      updatedSession,
    };
  }

  /**
   * Unified idempotent session teardown path in SignalingCoordinator.
   * - In 1:1 (1 Host + 1 Viewer): either participant ends the entire session for both.
   * - In Multi-Viewer (1 Host + 2..4 Viewers): only the Host ends the session for everyone;
   *   a Viewer disconnecting removes only themselves and allows them to rejoin later.
   */
  private teardownSessionIdempotent(params: {
    sessionId?: string;
    callerAccountId?: string;
    reason: SessionTerminationReason;
    subReason?: string;
    detectionTimeMs?: number;
    forceFullTeardown?: boolean;
  }):
    | {
        ok: true;
        status: 200;
        disconnected: true;
        alreadyEnded: boolean;
        sessionId: string;
        receipt: SessionTeardownReceipt;
      }
    | {
        ok: false;
        status: number;
        code: ProtocolErrorCode;
        message: string;
      } {
    this.ensureSchema();
    const sql = this.state.storage.sql;

    let targetSessionId = params.sessionId;
    if (!targetSessionId && params.callerAccountId) {
      const activeForCaller = this.getActiveSessionForAccount(
        params.callerAccountId
      );
      if (activeForCaller) {
        targetSessionId = activeForCaller.sessionId;
      } else {
        const lastTerminated = sql
          .exec<TerminatedSessionRow>(
            `SELECT * FROM terminated_sessions
             ORDER BY rowid DESC
             LIMIT 20`
          )
          .toArray()
          .find((row) =>
            this.isTerminatedSessionParticipant(row, params.callerAccountId!)
          );
        if (lastTerminated) {
          targetSessionId = lastTerminated.session_id;
        }
      }
    }

    if (!targetSessionId) {
      return {
        ok: false,
        status: 403,
        code: 'UNAUTHORIZED_SESSION_PARTICIPANT',
        message: 'No matching active or recently ended session found for caller.',
      };
    }

    // 1. Check if session is currently active
    const activeRows = sql
      .exec<ActiveSessionRow>(
        `SELECT * FROM active_sessions WHERE session_id = ? LIMIT 1`,
        targetSessionId
      )
      .toArray();

    if (activeRows.length > 0) {
      const active = activeRows[0];
      const viewerRows = this.getSessionViewerRows(active.session_id);
      const hydrated = mapSessionRow(active, viewerRows);
      if (
        params.callerAccountId &&
        !this.isSessionParticipant(hydrated, params.callerAccountId)
      ) {
        return {
          ok: false,
          status: 403,
          code: 'UNAUTHORIZED_SESSION_PARTICIPANT',
          message: 'Caller is not an approved participant of this session.',
        };
      }

      const subReason = params.subReason || params.reason;
      const isCallerViewer =
        Boolean(params.callerAccountId) &&
        params.callerAccountId !== active.host_account_id;

      // Multi-viewer rule: when 2+ viewers are active, a viewer leaving removes only themselves
      if (
        isCallerViewer &&
        !params.forceFullTeardown &&
        viewerRows.length >= 2
      ) {
        const partial = this.removeViewerFromMultiSession({
          active,
          viewerAccountId: params.callerAccountId!,
          reason: params.reason,
          subReason,
          detectionTimeMs: params.detectionTimeMs,
        });
        return {
          ok: true,
          status: 200,
          disconnected: true,
          alreadyEnded: false,
          sessionId: partial.sessionId,
          receipt: partial.receipt,
        };
      }

      // Full session teardown (Host ended, or 1:1 session where sole viewer ended)
      const now = new Date(this.now()).toISOString();
      const detectionTimeMs = Math.max(1, Math.round(params.detectionTimeMs ?? 1));
      const allViewerIds = Array.from(
        new Set([
          ...viewerRows.map((v) => v.viewer_account_id),
          ...(active.guest_account_id ? [active.guest_account_id] : []),
        ])
      );

      sql.exec(
        `DELETE FROM active_session_viewers WHERE session_id = ?`,
        active.session_id
      );
      sql.exec(
        `DELETE FROM active_sessions WHERE session_id = ?`,
        active.session_id
      );
      sql.exec(
        `DELETE FROM session_signals WHERE session_id = ?`,
        active.session_id
      );

      sql.exec(
        `INSERT INTO terminated_sessions (
          session_id,
          invite_id,
          host_account_id,
          guest_account_id,
          viewer_account_ids_json,
          reason,
          sub_reason,
          initiated_by_account_id,
          terminated_at,
          duplicate_call_count,
          detection_time_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          duplicate_call_count = terminated_sessions.duplicate_call_count + 1`,
        active.session_id,
        active.invite_id,
        active.host_account_id,
        active.guest_account_id,
        JSON.stringify(allViewerIds),
        params.reason,
        subReason,
        params.callerAccountId ?? null,
        now,
        detectionTimeMs
      );

      const termRow: TerminatedSessionRow = {
        session_id: active.session_id,
        invite_id: active.invite_id,
        host_account_id: active.host_account_id,
        guest_account_id: active.guest_account_id,
        viewer_account_ids_json: JSON.stringify(allViewerIds),
        reason: params.reason,
        sub_reason: subReason,
        initiated_by_account_id: params.callerAccountId ?? null,
        terminated_at: now,
        duplicate_call_count: 0,
        detection_time_ms: detectionTimeMs,
      };
      const receipt = this.mapTerminatedReceipt(termRow, false);

      this.sendEventToAccount(active.host_account_id, {
        type: 'session:ended',
        sessionId: active.session_id,
        reason: params.reason,
        subReason,
        receipt,
      });
      for (const viewerId of allViewerIds) {
        this.sendEventToAccount(viewerId, {
          type: 'session:ended',
          sessionId: active.session_id,
          reason: params.reason,
          subReason,
          receipt,
        });
      }

      return {
        ok: true,
        status: 200,
        disconnected: true,
        alreadyEnded: false,
        sessionId: active.session_id,
        receipt,
      };
    }

    // 2. Check if session was already terminated (idempotent duplicate teardown)
    const termRows = sql
      .exec<TerminatedSessionRow>(
        `SELECT * FROM terminated_sessions WHERE session_id = ? LIMIT 1`,
        targetSessionId
      )
      .toArray();

    if (termRows.length > 0) {
      const term = termRows[0];
      if (
        params.callerAccountId &&
        !this.isTerminatedSessionParticipant(term, params.callerAccountId)
      ) {
        return {
          ok: false,
          status: 403,
          code: 'UNAUTHORIZED_SESSION_PARTICIPANT',
          message: 'Caller was not a participant of this session.',
        };
      }

      const nextCount = Number(term.duplicate_call_count ?? 0) + 1;
      sql.exec(
        `UPDATE terminated_sessions SET duplicate_call_count = ? WHERE session_id = ?`,
        nextCount,
        term.session_id
      );

      const updatedRow: TerminatedSessionRow = {
        ...term,
        duplicate_call_count: nextCount,
      };
      const receipt = this.mapTerminatedReceipt(updatedRow, true);

      return {
        ok: true,
        status: 200,
        disconnected: true,
        alreadyEnded: true,
        sessionId: term.session_id,
        receipt,
      };
    }

    return {
      ok: false,
      status: 403,
      code: 'UNAUTHORIZED_SESSION_PARTICIPANT',
      message: 'No matching active session found for caller.',
    };
  }

  private markAccountOffline(
    accountId: string,
    reason: SessionTerminationReason = 'connection_lost',
    subReason: string = 'peer_offline'
  ): SessionTeardownReceipt | null {
    this.ensureSchema();
    const sql = this.state.storage.sql;
    const now = new Date(this.now()).toISOString();

    sql.exec(`DELETE FROM presence_sessions WHERE account_id = ?`, accountId);

    // Cancel any pending invites involving this account
    const pendingRows = sql
      .exec<InviteRow>(
        `SELECT * FROM invites
         WHERE (requester_account_id = ? OR target_account_id = ?)
           AND status = 'pending'`,
        accountId,
        accountId
      )
      .toArray();

    for (const row of pendingRows) {
      sql.exec(
        `UPDATE invites SET status = 'cancelled', resolved_at = ? WHERE invite_id = ?`,
        now,
        row.invite_id
      );
      const updated = mapInviteRow({
        ...row,
        status: 'cancelled',
        resolved_at: now,
      });
      this.sendEventToAccount(row.requester_account_id, {
        type: 'invite:updated',
        invite: updated,
        reason: 'peer_offline',
      });
      this.sendEventToAccount(row.target_account_id, {
        type: 'invite:updated',
        invite: updated,
        reason: 'peer_offline',
      });
    }

    // End any active session involving this account via the single idempotent teardown path
    const activeSession = this.getActiveSessionForAccount(accountId);
    if (activeSession) {
      const res = this.teardownSessionIdempotent({
        sessionId: activeSession.sessionId,
        callerAccountId: accountId,
        reason,
        subReason,
      });
      return res.ok ? res.receipt : null;
    }
    return null;
  }

  private recordAndDeliverSignal(
    session: ApprovedSessionSummary,
    senderAccountId: string,
    payload: WebRtcSignalPayload,
    explicitTargetAccountId?: string
  ): WebRtcSignalEnvelope | { error: ProtocolErrorCode; message: string } {
    this.ensureSchema();
    const sql = this.state.storage.sql;
    let targetAccountId: string;
    if (senderAccountId === session.hostAccountId) {
      const viewers = session.viewers ?? [];
      if (explicitTargetAccountId) {
        const match = viewers.find(
          (v) => v.accountId === explicitTargetAccountId
        );
        if (!match) {
          return {
            error: 'UNAUTHORIZED_SESSION_PARTICIPANT',
            message:
              'Target viewer is not an active participant of this session.',
          };
        }
        targetAccountId = match.accountId;
      } else if (viewers.length === 1) {
        targetAccountId = viewers[0].accountId;
      } else if (session.guestAccountId && viewers.length === 0) {
        targetAccountId = session.guestAccountId;
      } else {
        return {
          error: 'INVALID_SIGNAL_PAYLOAD',
          message:
            'Host must specify targetAccountId when signaling in a multi-viewer session.',
        };
      }
    } else {
      targetAccountId = session.hostAccountId;
    }
    const signalId = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    sql.exec(
      `INSERT INTO session_signals (
        signal_id,
        session_id,
        sender_account_id,
        target_account_id,
        payload_json,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`,
      signalId,
      session.sessionId,
      senderAccountId,
      targetAccountId,
      JSON.stringify(payload),
      createdAt
    );

    const rows = sql
      .exec<{ seq: number }>(
        `SELECT seq FROM session_signals WHERE signal_id = ? LIMIT 1`,
        signalId
      )
      .toArray();
    const seq = rows[0]?.seq ?? 0;

    const envelope: WebRtcSignalEnvelope = {
      seq,
      signalId,
      sessionId: session.sessionId,
      senderAccountId,
      targetAccountId,
      payload,
      createdAt,
    };

    this.sendEventToAccount(targetAccountId, {
      type: 'session:signal',
      envelope,
    });

    return envelope;
  }

  private recordSessionHeartbeatForCaller(
    caller: AccountProfile,
    sessionId?: string,
    timestampIso?: string
  ):
    | { ok: true; sessionId: string; role: 'host' | 'guest'; heartbeatAt: string }
    | { ok: false; status: number; code: ProtocolErrorCode; message: string } {
    const gate = this.evaluateSignalingGate(caller.accountId, sessionId);
    if (!gate.allowed) {
      return {
        ok: false,
        status: gate.status,
        code: gate.code,
        message: gate.message,
      };
    }

    const sql = this.state.storage.sql;
    const nowIso = timestampIso || new Date(this.now()).toISOString();
    const isHost = caller.accountId === gate.session.hostAccountId;
    this.refreshExistingPresence(caller);

    if (isHost) {
      sql.exec(
        `UPDATE active_sessions SET last_host_heartbeat_at = ? WHERE session_id = ?`,
        nowIso,
        gate.session.sessionId
      );
    } else {
      sql.exec(
        `UPDATE active_session_viewers
         SET last_heartbeat_at = ?
         WHERE session_id = ? AND viewer_account_id = ?`,
        nowIso,
        gate.session.sessionId,
        caller.accountId
      );
      sql.exec(
        `UPDATE active_sessions SET last_guest_heartbeat_at = ? WHERE session_id = ?`,
        nowIso,
        gate.session.sessionId
      );
    }

    return {
      ok: true,
      sessionId: gate.session.sessionId,
      role: isHost ? 'host' : 'guest',
      heartbeatAt: nowIso,
    };
  }

  private querySessionSignals(
    sessionId: string,
    targetAccountId: string,
    afterSeq: number
  ): WebRtcSignalEnvelope[] {
    const rows = this.state.storage.sql
      .exec<SessionSignalRow>(
        `SELECT * FROM session_signals
         WHERE session_id = ?
           AND target_account_id = ?
           AND seq > ?
         ORDER BY seq ASC`,
        sessionId,
        targetAccountId,
        afterSeq
      )
      .toArray();

    return rows.map((row) => ({
      seq: row.seq,
      signalId: row.signal_id,
      sessionId: row.session_id,
      senderAccountId: row.sender_account_id,
      targetAccountId: row.target_account_id,
      payload: JSON.parse(row.payload_json) as WebRtcSignalPayload,
      createdAt: row.created_at,
    }));
  }

  private handleWebSocketUpgrade(
    request: Request,
    account: AccountProfile
  ): Response {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket Upgrade', { status: 426 });
    }

    const pair = new WebSocketPair();
    const clientSocket = pair[0];
    const serverSocket = pair[1];

    // Cap concurrent sockets per account so reconnect loops cannot leak sockets
    const existing = this.getAccountWebSockets(account.accountId);
    if (existing.length >= MAX_WS_SOCKETS_PER_ACCOUNT) {
      const oldest = existing[0];
      if (oldest) {
        try {
          oldest.close(1008, 'Replaced by newer connection');
        } catch {
          // Ignore already-closed socket
        }
      }
    }

    this.socketAccountsFallback.set(serverSocket, account);
    const withAttachment = serverSocket as WebSocket & {
      serializeAttachment?: (attachment: unknown) => void;
    };
    if (typeof withAttachment.serializeAttachment === 'function') {
      withAttachment.serializeAttachment({
        account,
        connectedAtMs: this.now(),
      } satisfies WsConnectionAttachment);
    }

    if (typeof this.state.acceptWebSocket === 'function') {
      this.state.acceptWebSocket(serverSocket, [`acct:${account.accountId}`]);
    } else {
      serverSocket.accept();
      let accountSockets = this.legacySocketsByAccount.get(account.accountId);
      if (!accountSockets) {
        accountSockets = new Set<WebSocket>();
        this.legacySocketsByAccount.set(account.accountId, accountSockets);
      }
      accountSockets.add(serverSocket);
      serverSocket.addEventListener('message', (msgEvent) => {
        void this.webSocketMessage(
          serverSocket,
          msgEvent.data as string | ArrayBuffer
        );
      });
      serverSocket.addEventListener('close', (ev) => {
        const closeEv = ev as { code?: number; reason?: string; wasClean?: boolean };
        void this.webSocketClose(
          serverSocket,
          closeEv.code ?? 1000,
          closeEv.reason ?? '',
          closeEv.wasClean ?? true
        );
      });
      serverSocket.addEventListener('error', (err) => {
        void this.webSocketError(serverSocket, err);
      });
    }

    this.markAccountOnline(account);

    // Send initial presence snapshot immediately
    serverSocket.send(
      JSON.stringify({
        type: 'presence:snapshot',
        snapshot: this.buildPresenceSnapshot(account),
      } satisfies CoordinatorServerEvent)
    );

    return new Response(null, { status: 101, webSocket: clientSocket });
  }

  public async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer
  ): Promise<void> {
    this.ensureSchema();
    const account = this.getSocketAccount(ws);
    if (!account) return;

    try {
      const text =
        typeof message === 'string'
          ? message
          : new TextDecoder().decode(message);
      if (text === 'ping') {
        try {
          ws.send('pong');
        } catch {
          // Ignore send error
        }
        return;
      }
      const parsed = JSON.parse(text) as Partial<CoordinatorClientEvent> & {
        type?: string;
        sessionId?: string;
        friendCode?: string;
        targetAccountId?: string;
        afterSeq?: number;
        timestampMs?: number;
        lightweight?: boolean;
        payload?: WebRtcSignalPayload;
      };

      if (parsed.type === 'presence:ping') {
        this.markAccountOnline(account);
        if (parsed.lightweight === true) {
          ws.send(
            JSON.stringify({
              type: 'presence:pong',
              serverTime: new Date(this.now()).toISOString(),
            } satisfies CoordinatorServerEvent)
          );
        } else {
          ws.send(
            JSON.stringify({
              type: 'presence:snapshot',
              snapshot: this.buildPresenceSnapshot(account),
            } satisfies CoordinatorServerEvent)
          );
        }
        return;
      }

      if (parsed.type === 'session:heartbeat') {
        const timestampIso =
          typeof parsed.timestampMs === 'number' &&
          Number.isFinite(parsed.timestampMs)
            ? new Date(parsed.timestampMs).toISOString()
            : undefined;
        const hb = this.recordSessionHeartbeatForCaller(
          account,
          parsed.sessionId,
          timestampIso
        );
        if (!hb.ok) {
          ws.send(
            JSON.stringify({
              type: 'error',
              code: hb.code,
              message: hb.message,
            } satisfies CoordinatorServerEvent)
          );
          return;
        }
        ws.send(
          JSON.stringify({
            type: 'session:heartbeat-ack',
            sessionId: hb.sessionId,
            heartbeatAtMs: this.now(),
          } satisfies CoordinatorServerEvent)
        );
        return;
      }

      if (parsed.type === 'session:sync') {
        const check = this.evaluateSignalingGate(
          account.accountId,
          parsed.sessionId,
          parsed.friendCode
        );
        if (!check.allowed) {
          ws.send(
            JSON.stringify({
              type: 'error',
              code: check.code,
              message: check.message,
            } satisfies CoordinatorServerEvent)
          );
          return;
        }
        const signals = this.querySessionSignals(
          check.session.sessionId,
          account.accountId,
          Number(parsed.afterSeq ?? 0)
        );
        ws.send(
          JSON.stringify({
            type: 'session:signals-batch',
            sessionId: check.session.sessionId,
            signals,
          } satisfies CoordinatorServerEvent)
        );
        return;
      }

      // Enforce signaling gate and sliding-window rate limit on WebSocket signal messages
      if (
        parsed.type?.startsWith('webrtc:') ||
        parsed.type?.startsWith('signal:') ||
        parsed.type === 'session:signal'
      ) {
        const check = this.evaluateSignalingGate(
          account.accountId,
          parsed.sessionId,
          parsed.friendCode
        );
        if (!check.allowed) {
          ws.send(
            JSON.stringify({
              type: 'error',
              code: check.code,
              message: check.message,
            } satisfies CoordinatorServerEvent)
          );
          return;
        }

        const signalRate = this.checkSlidingWindowRateLimit(
          this.signalRateWindows,
          `${check.session.sessionId}:${account.accountId}`,
          SIGNAL_RATE_LIMIT_MAX_REQUESTS,
          SIGNAL_RATE_LIMIT_WINDOW_MS
        );
        if (!signalRate.allowed) {
          ws.send(
            JSON.stringify({
              type: 'error',
              code: 'RATE_LIMITED',
              message: 'Too many signaling messages in a short window. Slow down.',
            } satisfies CoordinatorServerEvent)
          );
          return;
        }

        if (parsed.payload && typeof parsed.payload.type === 'string') {
          const delivered = this.recordAndDeliverSignal(
            check.session,
            account.accountId,
            parsed.payload,
            parsed.targetAccountId
          );
          if ('error' in delivered) {
            ws.send(
              JSON.stringify({
                type: 'error',
                code: delivered.error,
                message: delivered.message,
              } satisfies CoordinatorServerEvent)
            );
          }
        }
      }
    } catch {
      // Ignore malformed client frames
    }
  }

  public async webSocketClose(
    ws: WebSocket,
    _code: number,
    _reason: string,
    _wasClean: boolean
  ): Promise<void> {
    this.ensureSchema();
    const account = this.getSocketAccount(ws);
    if (!account) return;

    const legacySet = this.legacySocketsByAccount.get(account.accountId);
    if (legacySet) {
      legacySet.delete(ws);
      if (legacySet.size === 0) {
        this.legacySocketsByAccount.delete(account.accountId);
      }
    }

    const remaining = this.getAccountWebSockets(account.accountId).filter(
      (s) => s !== ws && (s.readyState === undefined || s.readyState === 1)
    );
    if (
      remaining.length === 0 &&
      this.getActiveSessionForAccount(account.accountId) === null
    ) {
      // Do not immediately tombstone an active session on transient WS disconnect;
      // let the active-session presence grace window handle genuine loss.
      this.markAccountOffline(account.accountId, 'connection_lost');
    }
  }

  public async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    await this.webSocketClose(ws, 1011, 'WebSocket error', false);
  }

  private evaluateSignalingGate(
    callerAccountId: string,
    sessionId?: string,
    attemptedFriendCode?: string
  ):
    | { allowed: true; session: ApprovedSessionSummary }
    | { allowed: false; status: number; code: ProtocolErrorCode; message: string } {
    this.ensureSchema();

    // 1. Knowing a Friend Code NEVER grants permission to join or signal an approved session
    if (attemptedFriendCode && !sessionId) {
      return {
        allowed: false,
        status: 403,
        code: 'UNAUTHORIZED_SESSION_PARTICIPANT',
        message:
          'Knowing a Friend Code does not grant access to join or signal a session.',
      };
    }

    // 2. If a specific sessionId is targeted, check if that approved session exists
    if (sessionId) {
      const rows = this.state.storage.sql
        .exec<ActiveSessionRow>(
          `SELECT * FROM active_sessions WHERE session_id = ? LIMIT 1`,
          sessionId
        )
        .toArray();

      if (rows.length === 0) {
        const terminatedRows = this.state.storage.sql
          .exec<TerminatedSessionRow>(
            `SELECT * FROM terminated_sessions WHERE session_id = ? LIMIT 1`,
            sessionId
          )
          .toArray();

        if (terminatedRows.length > 0) {
          const term = terminatedRows[0];
          if (!this.isTerminatedSessionParticipant(term, callerAccountId)) {
            return {
              allowed: false,
              status: 403,
              code: 'UNAUTHORIZED_SESSION_PARTICIPANT',
              message:
                'Caller is not an approved participant of this session. Knowing a Friend Code cannot join an approved session.',
            };
          }
          return {
            allowed: false,
            status: 409,
            code: 'SESSION_ALREADY_ENDED',
            message: `Stale session event rejected: session ${sessionId} has already ended (${term.reason}) and can never be resumed. Send a fresh invite and accept again.`,
          };
        }

        return {
          allowed: false,
          status: 403,
          code: 'SIGNALING_NOT_ADMITTED_BEFORE_ACCEPTANCE',
          message:
            'No signaling is admitted before an invite is explicitly accepted by the intended owner.',
        };
      }

      const session = this.hydrateSessionRow(rows[0]);
      if (!this.isSessionParticipant(session, callerAccountId)) {
        return {
          allowed: false,
          status: 403,
          code: 'UNAUTHORIZED_SESSION_PARTICIPANT',
          message:
            'Caller is not an approved participant of this session. Knowing a Friend Code cannot join an approved session.',
        };
      }

      return {
        allowed: true,
        session,
      };
    }

    // 3. No sessionId provided: check if caller has any approved session at all
    const callerSession = this.getActiveSessionForAccount(callerAccountId);
    if (!callerSession) {
      return {
        allowed: false,
        status: 403,
        code: 'SIGNALING_NOT_ADMITTED_BEFORE_ACCEPTANCE',
        message:
          'No signaling is admitted while idle or while an invite is pending/declined.',
      };
    }

    return {
      allowed: true,
      session: callerSession,
    };
  }

  async fetch(request: Request): Promise<Response> {
    this.ensureSchema();
    const url = new URL(request.url);
    const sql = this.state.storage.sql;

    // WebSocket Upgrade for real-time presence & invite notifications
    if (url.pathname === '/internal/ws') {
      const accountHeader = request.headers.get('X-Elm-Account-Json');
      if (!accountHeader) {
        return errorResponse(401, 'UNAUTHORIZED', 'Missing authenticated account.');
      }
      const account = JSON.parse(accountHeader) as AccountProfile;
      return this.handleWebSocketUpgrade(request, account);
    }

    // Connect Presence
    if (request.method === 'POST' && url.pathname === '/internal/presence/connect') {
      const body = (await request.json()) as { account: AccountProfile };
      this.markAccountOnline(body.account);
      return Response.json({
        snapshot: this.buildPresenceSnapshot(body.account),
        serverTime: new Date(this.now()).toISOString(),
      });
    }

    // Presence Heartbeat (server-timestamped freshness refresh & auto-recovery)
    if (request.method === 'POST' && url.pathname === '/internal/presence/heartbeat') {
      const body = (await request.json()) as { account: AccountProfile };
      this.markAccountOnline(body.account);
      return Response.json({
        snapshot: this.buildPresenceSnapshot(body.account),
        serverTime: new Date(this.now()).toISOString(),
      });
    }

    // Disconnect Presence
    if (
      request.method === 'POST' &&
      url.pathname === '/internal/presence/disconnect'
    ) {
      const body = (await request.json()) as {
        accountId: string;
        reason?: SessionTerminationReason;
        subReason?: string;
      };
      const receipt = this.markAccountOffline(
        body.accountId,
        body.reason ?? 'user_top_bar_disconnect',
        body.subReason ?? body.reason ?? 'user_top_bar_disconnect'
      );
      return Response.json({ ok: true, receipt });
    }

    // Get Presence & Session State Snapshot
    if (request.method === 'POST' && url.pathname === '/internal/presence/state') {
      const body = (await request.json()) as { account: AccountProfile };
      this.refreshExistingPresence(body.account);
      return Response.json({
        snapshot: this.buildPresenceSnapshot(body.account),
        serverTime: new Date(this.now()).toISOString(),
      });
    }

    // Global IP rate limit for anonymous device registration
    if (
      request.method === 'POST' &&
      url.pathname === '/internal/rate-limit/register'
    ) {
      const body = (await request.json().catch(() => ({}))) as {
        ip?: string;
      };
      const ip = typeof body.ip === 'string' && body.ip.trim() ? body.ip.trim() : '';
      if (!ip) {
        return Response.json({ allowed: true, retryAfterSec: 0 });
      }
      const rate = this.checkSlidingWindowRateLimit(
        this.registerRateWindows,
        ip,
        REGISTER_RATE_LIMIT_MAX_REQUESTS,
        REGISTER_RATE_LIMIT_WINDOW_MS
      );
      if (!rate.allowed) {
        return Response.json(
          {
            error: 'RATE_LIMITED',
            message: `Too many device registration attempts from this network. Retry in ${rate.retryAfterSec}s.`,
          },
          {
            status: 429,
            headers: { 'Retry-After': String(rate.retryAfterSec) },
          }
        );
      }
      return Response.json({ allowed: true, retryAfterSec: 0 });
    }

    // Batch Presence Lookup for Saved/Recent Peer Codes (authenticated & rate-limited)
    if (request.method === 'POST' && url.pathname === '/internal/presence/lookup') {
      const body = (await request.json()) as {
        callerAccountId?: string;
        requestedCodes?: string[];
        accounts: Array<{ accountId: string; friendCode: string }>;
      };
      if (body.callerAccountId) {
        const rate = this.checkLookupRateLimit(body.callerAccountId);
        if (!rate.allowed) {
          return Response.json(
            {
              error: 'RATE_LIMITED',
              message:
                'Too many presence lookup requests. Please wait a moment and try again.',
            },
            {
              status: 429,
              headers: { 'Retry-After': String(rate.retryAfterSec) },
            }
          );
        }
      }
      const statuses: Record<string, boolean> = {};
      for (const code of body.requestedCodes ?? []) {
        statuses[code] = false;
      }
      for (const acc of body.accounts ?? []) {
        statuses[acc.friendCode] = this.isAccountOnline(acc.accountId);
      }
      return Response.json({
        statuses,
        serverTime: new Date(this.now()).toISOString(),
      });
    }

    // Create Invite (Connect = ask to view friend's screen; Invite = ask friend to view your screen)
    if (request.method === 'POST' && url.pathname === '/internal/invites/create') {
      const body = (await request.json()) as {
        requester: AccountProfile;
        target: AccountProfile;
        intent?: InviteIntent;
        hostMediaSelection?: Partial<HostMediaSelection>;
        expiresInMs?: number;
      };
      const { requester, target } = body;
      const inviteRate = this.checkSlidingWindowRateLimit(
        this.inviteRateWindows,
        requester.accountId,
        INVITE_RATE_LIMIT_MAX_REQUESTS,
        INVITE_RATE_LIMIT_WINDOW_MS
      );
      if (!inviteRate.allowed) {
        return Response.json(
          {
            error: 'RATE_LIMITED',
            message: `Invite rate limit exceeded. Retry in ${inviteRate.retryAfterSec}s.`,
          },
          {
            status: 429,
            headers: { 'Retry-After': String(inviteRate.retryAfterSec) },
          }
        );
      }
      const intent: InviteIntent = body.intent === 'invite' ? 'invite' : 'connect';
      const inviteMediaSelection =
        intent === 'invite'
          ? sanitizeHostMediaSelection({
              screenVideo: body.hostMediaSelection?.screenVideo ?? true,
              microphoneAudio: body.hostMediaSelection?.microphoneAudio ?? false,
              deviceAudio: body.hostMediaSelection?.deviceAudio ?? false,
            })
          : sanitizeHostMediaSelection(null);
      this.expireStaleInvites();

      // 1. Self-invite check
      if (
        requester.accountId === target.accountId ||
        requester.friendCode === target.friendCode
      ) {
        return errorResponse(
          400,
          'SELF_INVITE_NOT_ALLOWED',
          'You cannot send a session invite to your own Friend Code.'
        );
      }

      // 2. Ensure requester is marked online when actively sending an invite
      if (!this.isAccountOnline(requester.accountId)) {
        this.markAccountOnline(requester);
      }

      // 3. Enforce multi-viewer session membership & viewer cap (1 Host + up to MAX_SESSION_VIEWERS)
      const requesterActiveSession = this.getActiveSessionForAccount(
        requester.accountId
      );
      const targetActiveSession = this.getActiveSessionForAccount(
        target.accountId
      );

      if (intent === 'connect') {
        // Requester wants to join Target's screen as a Viewer
        if (requesterActiveSession) {
          return errorResponse(
            409,
            'USER_ALREADY_IN_ACTIVE_SESSION',
            'You are already in an active session. Leave or disconnect first before sending a new invite.'
          );
        }
        if (targetActiveSession) {
          if (targetActiveSession.hostAccountId !== target.accountId) {
            return errorResponse(
              409,
              'CANNOT_JOIN_VIEWER_SESSION',
              'That peer is currently viewing another session and is not hosting.'
            );
          }
          const viewerCount = (targetActiveSession.viewers ?? []).length;
          if (viewerCount >= MAX_SESSION_VIEWERS) {
            return errorResponse(
              409,
              'SESSION_VIEWER_LIMIT_REACHED',
              `This host session already has the maximum of ${MAX_SESSION_VIEWERS} viewers connected.`
            );
          }
        }
      } else {
        // intent === 'invite': Requester (Host) invites Target to view their screen
        if (requesterActiveSession) {
          if (requesterActiveSession.hostAccountId !== requester.accountId) {
            return errorResponse(
              409,
              'USER_ALREADY_IN_ACTIVE_SESSION',
              'You are currently a viewer in another session. Leave first before inviting viewers.'
            );
          }
          const viewerCount = (requesterActiveSession.viewers ?? []).length;
          if (viewerCount >= MAX_SESSION_VIEWERS) {
            return errorResponse(
              409,
              'SESSION_VIEWER_LIMIT_REACHED',
              `Your session already has the maximum of ${MAX_SESSION_VIEWERS} viewers connected.`
            );
          }
        }
        if (targetActiveSession) {
          return errorResponse(
            409,
            'USER_ALREADY_IN_ACTIVE_SESSION',
            'The target peer is already in another active session.'
          );
        }
      }

      // 4. Offline owner check
      if (!this.isAccountOnline(target.accountId)) {
        return errorResponse(
          409,
          'TARGET_OFFLINE',
          'The owner of this Friend Code is currently offline.'
        );
      }

      // 5. Duplicate request check (same requester -> same target)
      const duplicateRows = sql
        .exec<InviteRow>(
          `SELECT * FROM invites
           WHERE requester_account_id = ?
             AND target_account_id = ?
             AND status = 'pending'
           LIMIT 1`,
          requester.accountId,
          target.accountId
        )
        .toArray();

      if (duplicateRows.length > 0) {
        return errorResponse(
          409,
          'DUPLICATE_PENDING_INVITE',
          'An invite to this Friend Code is already pending response.',
          { invite: mapInviteRow(duplicateRows[0]) }
        );
      }

      // 6. Single outgoing pending invite per requester
      const existingOutgoing = this.getPendingOutgoingInvite(
        requester.accountId
      );
      if (existingOutgoing) {
        return errorResponse(
          409,
          'OUTGOING_INVITE_ALREADY_PENDING',
          'You already have a pending outgoing invite. Wait for a response or cancel it first.',
          { invite: existingOutgoing }
        );
      }

      const inviteId = crypto.randomUUID();
      const nowMs = this.now();
      const now = new Date(nowMs).toISOString();
      const ttlMs =
        typeof body.expiresInMs === 'number' &&
        Number.isFinite(body.expiresInMs) &&
        body.expiresInMs > 0 &&
        body.expiresInMs <= INVITE_TIMEOUT_MS
          ? body.expiresInMs
          : INVITE_TIMEOUT_MS;
      const expiresAt = new Date(nowMs + ttlMs).toISOString();

      sql.exec(
        `INSERT INTO invites (
          invite_id,
          requester_account_id,
          requester_friend_code,
          requester_display_name,
          target_account_id,
          target_friend_code,
          target_display_name,
          intent,
          host_media_selection_json,
          status,
          created_at,
          expires_at,
          resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)`,
        inviteId,
        requester.accountId,
        requester.friendCode,
        requester.displayName,
        target.accountId,
        target.friendCode,
        target.displayName,
        intent,
        JSON.stringify(inviteMediaSelection),
        now,
        expiresAt
      );

      const invite: InviteSummary = {
        inviteId,
        requesterAccountId: requester.accountId,
        requesterFriendCode: requester.friendCode,
        requesterDisplayName: requester.displayName,
        targetAccountId: target.accountId,
        targetFriendCode: target.friendCode,
        targetDisplayName: target.displayName,
        intent,
        ...(intent === 'invite' ? { hostMediaSelection: inviteMediaSelection } : {}),
        status: 'pending',
        createdAt: now,
        expiresAt,
        resolvedAt: null,
      };

      // Notify intended recipient in real time
      this.sendEventToAccount(target.accountId, {
        type: 'invite:incoming',
        invite,
      });

      return Response.json(
        {
          invite,
          snapshot: this.buildPresenceSnapshot(requester),
        },
        { status: 201 }
      );
    }

    // Cancel Outgoing Invite (Sender only)
    if (request.method === 'POST' && url.pathname === '/internal/invites/cancel') {
      const body = (await request.json()) as {
        caller: AccountProfile;
        inviteId: string;
      };
      this.expireStaleInvites();

      const rows = sql
        .exec<InviteRow>(
          `SELECT * FROM invites WHERE invite_id = ? LIMIT 1`,
          body.inviteId
        )
        .toArray();

      if (rows.length === 0) {
        return errorResponse(404, 'INVITE_NOT_FOUND', 'Invite not found.');
      }
      const inviteRow = rows[0];

      if (body.caller.accountId !== inviteRow.requester_account_id) {
        return errorResponse(
          403,
          'NOT_INVITE_SENDER',
          'Only the request sender can cancel a pending request.'
        );
      }

      if (inviteRow.status === 'expired') {
        return errorResponse(
          409,
          'INVITE_EXPIRED',
          'This connection request has already expired.'
        );
      }

      if (inviteRow.status !== 'pending') {
        return errorResponse(
          409,
          'INVITE_ALREADY_RESOLVED',
          `Invite has already been ${inviteRow.status}.`
        );
      }

      const now = new Date(this.now()).toISOString();
      sql.exec(
        `UPDATE invites SET status = 'cancelled', resolved_at = ?
         WHERE invite_id = ? AND status = 'pending'`,
        now,
        inviteRow.invite_id
      );

      const cancelledInvite = mapInviteRow({
        ...inviteRow,
        status: 'cancelled',
        resolved_at: now,
      });

      this.sendEventToAccount(inviteRow.requester_account_id, {
        type: 'invite:updated',
        invite: cancelledInvite,
        reason: 'cancelled_by_sender',
      });
      this.sendEventToAccount(inviteRow.target_account_id, {
        type: 'invite:updated',
        invite: cancelledInvite,
        reason: 'cancelled_by_sender',
      });

      return Response.json({
        invite: cancelledInvite,
        snapshot: this.buildPresenceSnapshot(body.caller),
      });
    }

    // Respond to Invite (Target accepts or declines)
    if (request.method === 'POST' && url.pathname === '/internal/invites/respond') {
      const body = (await request.json()) as {
        responder: AccountProfile;
        inviteId: string;
        action: 'accept' | 'decline';
        mediaSelection?: Partial<HostMediaSelection>;
      };
      this.expireStaleInvites();

      const rows = sql
        .exec<InviteRow>(
          `SELECT * FROM invites WHERE invite_id = ? LIMIT 1`,
          body.inviteId
        )
        .toArray();

      if (rows.length === 0) {
        return errorResponse(
          404,
          'INVITE_NOT_FOUND',
          'Invite not found.'
        );
      }

      const inviteRow = rows[0];

      // 1. Accept/Decline ONLY from the intended recipient
      if (body.responder.accountId !== inviteRow.target_account_id) {
        return errorResponse(
          403,
          'NOT_INVITE_OWNER',
          'Only the intended Friend Code owner (User A) can accept or decline this invite.'
        );
      }

      // 2. Expired or already resolved invite check (single outcome guarantee)
      if (inviteRow.status === 'expired') {
        return errorResponse(
          409,
          'INVITE_EXPIRED',
          'This connection request has expired.'
        );
      }

      if (inviteRow.status !== 'pending') {
        return errorResponse(
          409,
          'INVITE_ALREADY_RESOLVED',
          `Invite has already been ${inviteRow.status}.`
        );
      }

      const now = new Date(this.now()).toISOString();

      if (body.action === 'decline') {
        sql.exec(
          `UPDATE invites SET status = 'declined', resolved_at = ? WHERE invite_id = ?`,
          now,
          inviteRow.invite_id
        );

        const declinedInvite = mapInviteRow({
          ...inviteRow,
          status: 'declined',
          resolved_at: now,
        });

        this.sendEventToAccount(inviteRow.requester_account_id, {
          type: 'invite:updated',
          invite: declinedInvite,
          reason: 'declined_by_owner',
        });
        this.sendEventToAccount(inviteRow.target_account_id, {
          type: 'invite:updated',
          invite: declinedInvite,
          reason: 'declined_by_owner',
        });

        return Response.json({
          invite: declinedInvite,
          session: null,
          snapshot: this.buildPresenceSnapshot(body.responder),
        });
      }

      // action === 'accept'
      // 3. Determine Host vs Viewer role first, then validate multi-viewer capacity
      const isReverseInvite = inviteRow.intent === 'invite';
      const hostAccountId = isReverseInvite
        ? inviteRow.requester_account_id
        : inviteRow.target_account_id;
      const hostFriendCode = isReverseInvite
        ? inviteRow.requester_friend_code
        : inviteRow.target_friend_code;
      const hostDisplayName = isReverseInvite
        ? inviteRow.requester_display_name
        : inviteRow.target_display_name;
      const guestAccountId = isReverseInvite
        ? inviteRow.target_account_id
        : inviteRow.requester_account_id;
      const guestFriendCode = isReverseInvite
        ? inviteRow.target_friend_code
        : inviteRow.requester_friend_code;
      const guestDisplayName = isReverseInvite
        ? inviteRow.target_display_name
        : inviteRow.requester_display_name;

      // Viewer must not already be in an active session
      const guestExistingSession =
        this.getActiveSessionForAccount(guestAccountId);
      if (guestExistingSession) {
        sql.exec(
          `UPDATE invites SET status = 'cancelled', resolved_at = ? WHERE invite_id = ?`,
          now,
          inviteRow.invite_id
        );
        return errorResponse(
          409,
          'USER_ALREADY_IN_ACTIVE_SESSION',
          'Viewer is already in another active session.'
        );
      }

      // Host may either be idle OR already hosting a session with < MAX_SESSION_VIEWERS
      const hostExistingSession = this.getActiveSessionForAccount(hostAccountId);
      if (hostExistingSession) {
        if (hostExistingSession.hostAccountId !== hostAccountId) {
          return errorResponse(
            409,
            'USER_ALREADY_IN_ACTIVE_SESSION',
            'Host is currently viewing another session and cannot host right now.'
          );
        }
        const currentViewers = hostExistingSession.viewers ?? [];
        if (currentViewers.length >= MAX_SESSION_VIEWERS) {
          return errorResponse(
            409,
            'SESSION_VIEWER_LIMIT_REACHED',
            `Session already has the maximum of ${MAX_SESSION_VIEWERS} viewers connected.`
          );
        }
      }

      // 4. Verify requester is still online
      if (!this.isAccountOnline(inviteRow.requester_account_id)) {
        sql.exec(
          `UPDATE invites SET status = 'cancelled', resolved_at = ? WHERE invite_id = ?`,
          now,
          inviteRow.invite_id
        );
        return errorResponse(
          409,
          'TARGET_OFFLINE',
          'The requester went offline before the invite was accepted.'
        );
      }

      // 5. Media consent assignment
      let hostPresetSelection: Partial<HostMediaSelection> | undefined;
      if (isReverseInvite) {
        try {
          hostPresetSelection = JSON.parse(
            inviteRow.host_media_selection_json || '{}'
          ) as Partial<HostMediaSelection>;
        } catch {
          hostPresetSelection = { screenVideo: true };
        }
      }
      const mediaSelection = isReverseInvite
        ? sanitizeHostMediaSelection({
            screenVideo: hostPresetSelection?.screenVideo ?? true,
            microphoneAudio: hostPresetSelection?.microphoneAudio ?? false,
            deviceAudio: hostPresetSelection?.deviceAudio ?? false,
          })
        : sanitizeHostMediaSelection(body.mediaSelection);

      sql.exec(
        `UPDATE invites SET status = 'accepted', resolved_at = ? WHERE invite_id = ?`,
        now,
        inviteRow.invite_id
      );

      let approvedSession: ApprovedSessionSummary;
      let joinedViewer: SessionViewerSummary;
      const isJoiningExistingHostSession = Boolean(hostExistingSession);

      if (hostExistingSession) {
        const allocatedSlot = this.allocateViewerColorSlot(
          hostExistingSession.sessionId
        );
        if (!allocatedSlot) {
          return errorResponse(
            409,
            'SESSION_VIEWER_LIMIT_REACHED',
            `Session already has the maximum of ${MAX_SESSION_VIEWERS} viewers connected.`
          );
        }

        sql.exec(
          `INSERT INTO active_session_viewers (
            session_id,
            viewer_account_id,
            viewer_friend_code,
            viewer_display_name,
            color_slot,
            joined_at,
            last_heartbeat_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          hostExistingSession.sessionId,
          guestAccountId,
          guestFriendCode,
          guestDisplayName,
          allocatedSlot,
          now,
          now
        );

        const refreshed = sql
          .exec<ActiveSessionRow>(
            `SELECT * FROM active_sessions WHERE session_id = ? LIMIT 1`,
            hostExistingSession.sessionId
          )
          .toArray();
        approvedSession = this.hydrateSessionRow(refreshed[0]);
        joinedViewer = {
          accountId: guestAccountId,
          friendCode: guestFriendCode,
          displayName: guestDisplayName,
          colorSlot: allocatedSlot,
          joinedAt: now,
        };
      } else {
        const sessionId = crypto.randomUUID();
        sql.exec(
          `INSERT INTO active_sessions (
            session_id,
            invite_id,
            host_account_id,
            host_friend_code,
            host_display_name,
            guest_account_id,
            guest_friend_code,
            guest_display_name,
            host_media_selection_json,
            created_at,
            last_host_heartbeat_at,
            last_guest_heartbeat_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          sessionId,
          inviteRow.invite_id,
          hostAccountId,
          hostFriendCode,
          hostDisplayName,
          guestAccountId,
          guestFriendCode,
          guestDisplayName,
          JSON.stringify(mediaSelection),
          now,
          now,
          now
        );
        sql.exec(
          `INSERT INTO active_session_viewers (
            session_id,
            viewer_account_id,
            viewer_friend_code,
            viewer_display_name,
            color_slot,
            joined_at,
            last_heartbeat_at
          ) VALUES (?, ?, ?, ?, 1, ?, ?)`,
          sessionId,
          guestAccountId,
          guestFriendCode,
          guestDisplayName,
          now,
          now
        );
        joinedViewer = {
          accountId: guestAccountId,
          friendCode: guestFriendCode,
          displayName: guestDisplayName,
          colorSlot: 1,
          joinedAt: now,
        };
        approvedSession = {
          sessionId,
          inviteId: inviteRow.invite_id,
          hostAccountId,
          hostFriendCode,
          hostDisplayName,
          guestAccountId,
          guestFriendCode,
          guestDisplayName,
          viewers: [joinedViewer],
          maxViewers: MAX_SESSION_VIEWERS,
          hostMediaSelection: mediaSelection,
          createdAt: now,
        };
      }

      // 6. Cancel other pending invites for the joining Viewer.
      // Only cancel remaining pending invites for the Host if the viewer cap (4) is now reached.
      const viewerCountAfterJoin = (approvedSession.viewers ?? []).length;
      const cancelHostInvites = viewerCountAfterJoin >= MAX_SESSION_VIEWERS;
      const otherPending = cancelHostInvites
        ? sql
            .exec<InviteRow>(
              `SELECT * FROM invites
               WHERE status = 'pending'
                 AND invite_id != ?
                 AND (
                   requester_account_id IN (?, ?)
                   OR target_account_id IN (?, ?)
                 )`,
              inviteRow.invite_id,
              guestAccountId,
              hostAccountId,
              guestAccountId,
              hostAccountId
            )
            .toArray()
        : sql
            .exec<InviteRow>(
              `SELECT * FROM invites
               WHERE status = 'pending'
                 AND invite_id != ?
                 AND (
                   requester_account_id = ?
                   OR target_account_id = ?
                 )`,
              inviteRow.invite_id,
              guestAccountId,
              guestAccountId
            )
            .toArray();

      for (const other of otherPending) {
        sql.exec(
          `UPDATE invites SET status = 'cancelled', resolved_at = ? WHERE invite_id = ?`,
          now,
          other.invite_id
        );
        const cancelledSummary = mapInviteRow({
          ...other,
          status: 'cancelled',
          resolved_at: now,
        });
        const cancelReason =
          cancelHostInvites &&
          (other.target_account_id === hostAccountId ||
            other.requester_account_id === hostAccountId)
            ? 'session_viewer_limit_reached'
            : 'participant_entered_active_session';
        this.sendEventToAccount(other.requester_account_id, {
          type: 'invite:updated',
          invite: cancelledSummary,
          reason: cancelReason,
        });
        this.sendEventToAccount(other.target_account_id, {
          type: 'invite:updated',
          invite: cancelledSummary,
          reason: cancelReason,
        });
      }

      const acceptedInvite = mapInviteRow({
        ...inviteRow,
        status: 'accepted',
        resolved_at: now,
      });

      this.sendEventToAccount(inviteRow.requester_account_id, {
        type: 'invite:updated',
        invite: acceptedInvite,
        reason: 'accepted_by_owner',
      });

      if (isJoiningExistingHostSession) {
        // Send session:approved to the newly joined viewer
        this.sendEventToAccount(guestAccountId, {
          type: 'session:approved',
          session: approvedSession,
        });
        // Broadcast session:viewer-joined to Host + all previously connected viewers
        const joinedEvent: CoordinatorServerEvent = {
          type: 'session:viewer-joined',
          session: approvedSession,
          viewer: joinedViewer,
        };
        this.sendEventToAccount(hostAccountId, joinedEvent);
        for (const v of approvedSession.viewers ?? []) {
          if (v.accountId !== guestAccountId) {
            this.sendEventToAccount(v.accountId, joinedEvent);
          }
        }
      } else {
        this.sendEventToAccount(inviteRow.requester_account_id, {
          type: 'session:approved',
          session: approvedSession,
        });
        this.sendEventToAccount(inviteRow.target_account_id, {
          type: 'session:approved',
          session: approvedSession,
        });
      }

      return Response.json({
        invite: acceptedInvite,
        session: approvedSession,
        snapshot: this.buildPresenceSnapshot(body.responder),
      });
    }

    // Disconnect Active Session (Single idempotent teardown path; ends session for both participants; never resumable)
    if (
      request.method === 'POST' &&
      url.pathname === '/internal/sessions/disconnect'
    ) {
      const body = (await request.json()) as {
        caller: AccountProfile;
        sessionId?: string;
        reason?: SessionTerminationReason;
        subReason?: string;
        detectionTimeMs?: number;
      };

      const result = this.teardownSessionIdempotent({
        sessionId: body.sessionId,
        callerAccountId: body.caller.accountId,
        reason: body.reason ?? 'user_top_bar_disconnect',
        subReason: body.subReason,
        detectionTimeMs: body.detectionTimeMs,
      });

      if (!result.ok) {
        return errorResponse(result.status, result.code, result.message);
      }

      return Response.json({
        disconnected: true,
        alreadyEnded: result.alreadyEnded,
        sessionId: result.sessionId,
        receipt: result.receipt,
        snapshot: this.buildPresenceSnapshot(body.caller),
      });
    }

    // Liveness Heartbeat from Approved Session Participant
    // Note: Liveness threshold is NOT a time limit on a connected session;
    // sessions stay connected indefinitely as long as heartbeats arrive.
    if (
      request.method === 'POST' &&
      url.pathname === '/internal/sessions/heartbeat'
    ) {
      const body = (await request.json()) as {
        caller: AccountProfile;
        sessionId?: string;
        timestampIso?: string;
      };

      const hb = this.recordSessionHeartbeatForCaller(
        body.caller,
        body.sessionId,
        body.timestampIso
      );
      if (!hb.ok) {
        return errorResponse(hb.status, hb.code, hb.message);
      }

      return Response.json({
        ok: true,
        sessionId: hb.sessionId,
        role: hb.role,
        heartbeatAt: hb.heartbeatAt,
      });
    }

    // Liveness Check: Detects abrupt connection loss (force quit, internet drop, sleep)
    // when a close event cannot arrive, and invokes the unified idempotent teardown path.
    if (
      request.method === 'POST' &&
      url.pathname === '/internal/sessions/check-liveness'
    ) {
      const body = (await request.json()) as {
        caller: AccountProfile;
        sessionId?: string;
        nowIso?: string;
        livenessTimeoutMs?: number;
      };

      const targetSessionId =
        body.sessionId ||
        this.getActiveSessionForAccount(body.caller.accountId)?.sessionId;

      if (!targetSessionId) {
        return errorResponse(
          403,
          'SIGNALING_NOT_ADMITTED_BEFORE_ACCEPTANCE',
          'No active session found to check liveness.'
        );
      }

      const activeRows = sql
        .exec<ActiveSessionRow>(
          `SELECT * FROM active_sessions WHERE session_id = ? LIMIT 1`,
          targetSessionId
        )
        .toArray();

      if (activeRows.length === 0) {
        const termRows = sql
          .exec<TerminatedSessionRow>(
            `SELECT * FROM terminated_sessions WHERE session_id = ? LIMIT 1`,
            targetSessionId
          )
          .toArray();
        if (termRows.length > 0) {
          const term = termRows[0];
          if (!this.isTerminatedSessionParticipant(term, body.caller.accountId)) {
            return errorResponse(
              403,
              'UNAUTHORIZED_SESSION_PARTICIPANT',
              'Caller is not a participant of this session.'
            );
          }
          return Response.json({
            alive: false,
            alreadyEnded: true,
            sessionId: term.session_id,
            receipt: this.mapTerminatedReceipt(term, true),
          });
        }

        return errorResponse(
          403,
          'SIGNALING_NOT_ADMITTED_BEFORE_ACCEPTANCE',
          'Session not found.'
        );
      }

      const active = activeRows[0];
      const viewerRows = this.getSessionViewerRows(active.session_id);
      const hydrated = mapSessionRow(active, viewerRows);
      if (!this.isSessionParticipant(hydrated, body.caller.accountId)) {
        return errorResponse(
          403,
          'UNAUTHORIZED_SESSION_PARTICIPANT',
          'Caller is not an approved participant of this session.'
        );
      }

      const nowMs = body.nowIso ? Date.parse(body.nowIso) : this.now();
      const timeoutMs =
        body.livenessTimeoutMs ?? DEFAULT_LIVENESS_CONFIG.livenessTimeoutMs;
      const hostAgeMs = Math.max(
        0,
        nowMs - Date.parse(active.last_host_heartbeat_at)
      );
      const viewerAges = viewerRows.map((v) => ({
        row: v,
        ageMs: Math.max(0, nowMs - Date.parse(v.last_heartbeat_at)),
      }));
      const guestAgeMs =
        viewerAges.length > 0
          ? Math.max(...viewerAges.map((v) => v.ageMs))
          : Math.max(0, nowMs - Date.parse(active.last_guest_heartbeat_at));
      const sessionDurationMs = Math.max(
        0,
        nowMs - Date.parse(active.created_at)
      );

      const hostExpired = hostAgeMs > timeoutMs;
      const expiredViewers = viewerAges.filter((v) => v.ageMs > timeoutMs);
      const guestExpired =
        viewerAges.length > 0
          ? expiredViewers.length > 0
          : guestAgeMs > timeoutMs;

      if (hostExpired) {
        const subReason = guestExpired
          ? 'liveness_timeout_both_peers'
          : 'liveness_timeout_host_a';
        const teardown = this.teardownSessionIdempotent({
          sessionId: active.session_id,
          callerAccountId: body.caller.accountId,
          reason: 'connection_lost',
          subReason,
          detectionTimeMs: Math.max(hostAgeMs, guestAgeMs),
          forceFullTeardown: true,
        });
        if (!teardown.ok) {
          return errorResponse(teardown.status, teardown.code, teardown.message);
        }
        return Response.json({
          alive: false,
          alreadyEnded: teardown.alreadyEnded,
          sessionId: active.session_id,
          hostHeartbeatAgeMs: hostAgeMs,
          guestHeartbeatAgeMs: guestAgeMs,
          livenessTimeoutMs: timeoutMs,
          sessionDurationMs,
          receipt: teardown.receipt,
        });
      }

      if (guestExpired) {
        // If 1:1 (or all viewers expired), tear down the whole session;
        // otherwise remove only the timed-out viewer(s) so others stay connected.
        if (
          viewerRows.length <= 1 ||
          expiredViewers.length >= viewerRows.length
        ) {
          const teardown = this.teardownSessionIdempotent({
            sessionId: active.session_id,
            callerAccountId: body.caller.accountId,
            reason: 'connection_lost',
            subReason: 'liveness_timeout_guest_b',
            detectionTimeMs: Math.max(hostAgeMs, guestAgeMs),
            forceFullTeardown: true,
          });
          if (!teardown.ok) {
            return errorResponse(
              teardown.status,
              teardown.code,
              teardown.message
            );
          }
          return Response.json({
            alive: false,
            alreadyEnded: teardown.alreadyEnded,
            sessionId: active.session_id,
            hostHeartbeatAgeMs: hostAgeMs,
            guestHeartbeatAgeMs: guestAgeMs,
            livenessTimeoutMs: timeoutMs,
            sessionDurationMs,
            receipt: teardown.receipt,
          });
        }

        let lastReceipt: SessionTeardownReceipt | undefined;
        for (const exp of expiredViewers) {
          const res = this.removeViewerFromMultiSession({
            active,
            viewerAccountId: exp.row.viewer_account_id,
            reason: 'connection_lost',
            subReason: 'liveness_timeout_viewer',
            detectionTimeMs: exp.ageMs,
          });
          lastReceipt = res.receipt;
        }
        const callerWasRemoved = expiredViewers.some(
          (e) => e.row.viewer_account_id === body.caller.accountId
        );
        return Response.json({
          alive: !callerWasRemoved,
          alreadyEnded: false,
          sessionId: active.session_id,
          hostHeartbeatAgeMs: hostAgeMs,
          guestHeartbeatAgeMs: guestAgeMs,
          livenessTimeoutMs: timeoutMs,
          sessionDurationMs,
          ...(lastReceipt ? { receipt: lastReceipt } : {}),
        });
      }

      return Response.json({
        alive: true,
        sessionId: active.session_id,
        hostHeartbeatAgeMs: hostAgeMs,
        guestHeartbeatAgeMs: guestAgeMs,
        livenessTimeoutMs: timeoutMs,
        sessionDurationMs,
      });
    }

    // Security Gate & WebRTC Signaling Endpoint: Join or Signal Session
    // Verifies:
    // 1. Knowing a Friend Code cannot join an approved session.
    // 2. No signaling is admitted before acceptance.
    // 3. Only approved participants (Host A or Guest B) can exchange SDP/ICE/media-status signals.
    if (
      request.method === 'POST' &&
      url.pathname === '/internal/sessions/join-or-signal'
    ) {
      const body = (await request.json()) as {
        caller: AccountProfile;
        sessionId?: string;
        friendCode?: string;
        signalType?: string;
        targetAccountId?: string;
        payload?: WebRtcSignalPayload;
      };

      const gate = this.evaluateSignalingGate(
        body.caller.accountId,
        body.sessionId,
        body.friendCode
      );
      if (!gate.allowed) {
        return errorResponse(gate.status, gate.code, gate.message);
      }

      if (body.payload) {
        const signalRate = this.checkSlidingWindowRateLimit(
          this.signalRateWindows,
          `${gate.session.sessionId}:${body.caller.accountId}`,
          SIGNAL_RATE_LIMIT_MAX_REQUESTS,
          SIGNAL_RATE_LIMIT_WINDOW_MS
        );
        if (!signalRate.allowed) {
          return Response.json(
            {
              error: 'RATE_LIMITED',
              message: `Signaling rate limit exceeded. Retry in ${signalRate.retryAfterSec}s.`,
            },
            {
              status: 429,
              headers: { 'Retry-After': String(signalRate.retryAfterSec) },
            }
          );
        }
        this.refreshExistingPresence(body.caller);
        const pType = body.payload.type;
        if (
          pType !== 'offer' &&
          pType !== 'answer' &&
          pType !== 'ice-candidate' &&
          pType !== 'media-status' &&
          pType !== 'ice-restart-request' &&
          pType !== 'teardown'
        ) {
          return errorResponse(
            400,
            'INVALID_SIGNAL_PAYLOAD',
            'Worker only accepts WebRTC signaling payloads (offer, answer, ice-candidate, media-status, ice-restart-request, teardown), never media frames or chat payloads.'
          );
        }

        const delivered = this.recordAndDeliverSignal(
          gate.session,
          body.caller.accountId,
          body.payload,
          body.targetAccountId
        );
        if ('error' in delivered) {
          const status =
            delivered.error === 'UNAUTHORIZED_SESSION_PARTICIPANT' ? 403 : 400;
          return errorResponse(status, delivered.error, delivered.message);
        }
        return Response.json({
          admitted: true,
          session: gate.session,
          envelope: delivered,
        });
      }

      return Response.json({
        admitted: true,
        session: gate.session,
      });
    }

    // Poll / Dequeue WebRTC Signals for an Approved Session Participant
    if (
      request.method === 'POST' &&
      url.pathname === '/internal/sessions/signals'
    ) {
      const body = (await request.json()) as {
        caller: AccountProfile;
        sessionId?: string;
        afterSeq?: number;
      };

      const gate = this.evaluateSignalingGate(
        body.caller.accountId,
        body.sessionId
      );
      if (!gate.allowed) {
        return errorResponse(gate.status, gate.code, gate.message);
      }

      const afterSeq = Number(body.afterSeq ?? 0);
      const signals = this.querySessionSignals(
        gate.session.sessionId,
        body.caller.accountId,
        afterSeq
      );

      return Response.json({
        session: gate.session,
        signals,
      });
    }

    return errorResponse(404, 'INVITE_NOT_FOUND', 'Unknown coordinator route.');
  }
}
