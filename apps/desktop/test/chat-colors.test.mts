import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_HOST_MEDIA_SELECTION,
  MAX_SESSION_VIEWERS,
  type ApprovedSessionSummary,
  type ParticipantColorSlot,
} from '@elm/protocol';
import {
  CHAT_BUBBLE_PALETTES,
  getChatBubbleColors,
  resolveChatBubbleColorSlot,
} from '../src/shared/chat-colors.ts';
import { computeWcagContrastRatio } from '../src/shared/theme.ts';

test('All 5 group chat bubble color slots are distinct and meet WCAG AA contrast in Dark and Light themes', () => {
  const slots: ParticipantColorSlot[] = [0, 1, 2, 3, 4];

  for (const mode of ['dark', 'light'] as const) {
    const seenBg = new Set<string>();
    const seenBorder = new Set<string>();

    for (const slot of slots) {
      const tokens = getChatBubbleColors(mode, slot);
      assert.equal(tokens.slot, slot);
      assert.equal(seenBg.has(tokens.bg), false, `Duplicate bg in ${mode} for slot ${slot}`);
      assert.equal(seenBorder.has(tokens.border), false, `Duplicate border in ${mode} for slot ${slot}`);
      seenBg.add(tokens.bg);
      seenBorder.add(tokens.border);

      const textContrast = computeWcagContrastRatio(tokens.text, tokens.bg);
      assert.ok(
        textContrast >= 4.5,
        `${mode} slot ${slot} text contrast ${textContrast.toFixed(2)} must be >= 4.5`
      );
      const accentContrast = computeWcagContrastRatio(tokens.senderAccent, tokens.bg);
      assert.ok(
        accentContrast >= 4.5,
        `${mode} slot ${slot} senderAccent contrast ${accentContrast.toFixed(2)} must be >= 4.5`
      );
    }
    assert.equal(Object.keys(CHAT_BUBBLE_PALETTES[mode]).length, 5);
  }
});

test('resolveChatBubbleColorSlot maps Host to 0 and Viewers to their assigned slots 1..4', () => {
  const session: ApprovedSessionSummary = {
    sessionId: 'sess-colors',
    inviteId: 'inv-1',
    hostAccountId: 'host-a',
    hostFriendCode: 'ELM-AAAA-BBBB',
    hostDisplayName: 'Host A',
    guestAccountId: 'viewer-1',
    guestFriendCode: 'ELM-CCCC-DDDD',
    guestDisplayName: 'Viewer 1',
    maxViewers: MAX_SESSION_VIEWERS,
    viewers: [
      {
        accountId: 'viewer-1',
        friendCode: 'ELM-CCCC-DDDD',
        displayName: 'Viewer 1',
        colorSlot: 1,
        joinedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        accountId: 'viewer-2',
        friendCode: 'ELM-EEEE-FFFF',
        displayName: 'Viewer 2',
        colorSlot: 2,
        joinedAt: '2026-01-01T00:01:00.000Z',
      },
      {
        accountId: 'viewer-3',
        friendCode: 'ELM-GGGG-HHHH',
        displayName: 'Viewer 3',
        colorSlot: 4,
        joinedAt: '2026-01-01T00:02:00.000Z',
      },
    ],
    hostMediaSelection: DEFAULT_HOST_MEDIA_SELECTION,
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  assert.equal(resolveChatBubbleColorSlot({ senderAccountId: 'host-a', session }), 0);
  assert.equal(resolveChatBubbleColorSlot({ senderAccountId: 'viewer-1', session }), 1);
  assert.equal(resolveChatBubbleColorSlot({ senderAccountId: 'viewer-2', session }), 2);
  assert.equal(resolveChatBubbleColorSlot({ senderAccountId: 'viewer-3', session }), 4);
  assert.equal(
    resolveChatBubbleColorSlot({ explicitSlot: 3, senderAccountId: 'unknown', session }),
    3
  );
});
