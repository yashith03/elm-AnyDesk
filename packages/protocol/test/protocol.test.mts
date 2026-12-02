import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_HOST_MEDIA_SELECTION,
  DEFAULT_LIVENESS_CONFIG,
  generateRandomFriendCode,
  getParticipantColorSlot,
  getSessionViewers,
  isValidFriendCode,
  MAX_SESSION_VIEWERS,
  normalizeFriendCode,
  PILOT_NETWORK_POLICY,
  PROTOCOL_VERSION,
  REQUIRED_API_CAPABILITIES,
  sanitizeHostMediaSelection,
  STUN_ICE_SERVERS,
  validateStunOnlyIceServers,
  VIEWER_COLOR_SLOTS,
  type ApprovedSessionSummary,
} from '../src/index.ts';

test('Protocol version, Friend Code generation/validation, and audio-off defaults', () => {
  assert.equal(PROTOCOL_VERSION, '0.5.0-phase5');
  assert.equal(DEFAULT_HOST_MEDIA_SELECTION.screenVideo, false);
  assert.equal(DEFAULT_HOST_MEDIA_SELECTION.microphoneAudio, false);
  assert.equal(DEFAULT_HOST_MEDIA_SELECTION.deviceAudio, false);

  const sanitized = sanitizeHostMediaSelection({ screenVideo: true });
  assert.deepEqual(sanitized, {
    screenVideo: true,
    microphoneAudio: false,
    deviceAudio: false,
  });

  const code = generateRandomFriendCode();
  assert.equal(isValidFriendCode(code), true);
  assert.equal(isValidFriendCode(code.toLowerCase()), true);
  assert.equal(normalizeFriendCode(`  ${code.toLowerCase()} `), code);
  assert.equal(isValidFriendCode('ELM-0000-1111'), false);
});

test('STUN-only zero-bill pilot policy rejects TURN relays and disables auto-upgrades', () => {
  assert.equal(PILOT_NETWORK_POLICY.stunOnly, true);
  assert.equal(PILOT_NETWORK_POLICY.turnEnabled, false);
  assert.equal(PILOT_NETWORK_POLICY.paidServicesEnabled, false);
  assert.equal(PILOT_NETWORK_POLICY.autoUpgradeEnabled, false);
  assert.ok(DEFAULT_LIVENESS_CONFIG.livenessTimeoutMs > DEFAULT_LIVENESS_CONFIG.heartbeatIntervalMs);

  const validStunCheck = validateStunOnlyIceServers(STUN_ICE_SERVERS);
  assert.equal(validStunCheck.valid, true);
  assert.equal(validStunCheck.rejectedUrls.length, 0);

  const rejectedTurnCheck = validateStunOnlyIceServers([
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'turn:turn.example.com:3478?transport=udp' },
    { urls: 'turns:turn.example.com:5349' },
  ]);
  assert.equal(rejectedTurnCheck.valid, false);
  assert.deepEqual(rejectedTurnCheck.rejectedUrls, [
    'turn:turn.example.com:3478?transport=udp',
    'turns:turn.example.com:5349',
  ]);
});

test('Multi-viewer session constants, viewer normalization, and deterministic color slots', () => {
  assert.equal(MAX_SESSION_VIEWERS, 4);
  assert.deepEqual(VIEWER_COLOR_SLOTS, [1, 2, 3, 4]);
  assert.ok(REQUIRED_API_CAPABILITIES.includes('multi_viewer_sessions'));

  const legacySession: ApprovedSessionSummary = {
    sessionId: 'sess-legacy',
    inviteId: 'inv-1',
    hostAccountId: 'host-1',
    hostFriendCode: 'ELM-AAAA-BBBB',
    hostDisplayName: 'Host',
    guestAccountId: 'guest-1',
    guestFriendCode: 'ELM-CCCC-DDDD',
    guestDisplayName: 'Guest 1',
    hostMediaSelection: DEFAULT_HOST_MEDIA_SELECTION,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  assert.equal(getSessionViewers(legacySession).length, 1);
  assert.equal(getParticipantColorSlot(legacySession, 'host-1'), 0);
  assert.equal(getParticipantColorSlot(legacySession, 'guest-1'), 1);

  const multiSession: ApprovedSessionSummary = {
    ...legacySession,
    maxViewers: MAX_SESSION_VIEWERS,
    viewers: [
      {
        accountId: 'guest-1',
        friendCode: 'ELM-CCCC-DDDD',
        displayName: 'Guest 1',
        colorSlot: 1,
        joinedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        accountId: 'guest-2',
        friendCode: 'ELM-EEEE-FFFF',
        displayName: 'Guest 2',
        colorSlot: 3,
        joinedAt: '2026-01-01T00:01:00.000Z',
      },
    ],
  };
  assert.equal(getSessionViewers(multiSession).length, 2);
  assert.equal(getParticipantColorSlot(multiSession, 'host-1'), 0);
  assert.equal(getParticipantColorSlot(multiSession, 'guest-1'), 1);
  assert.equal(getParticipantColorSlot(multiSession, 'guest-2'), 3);
});
