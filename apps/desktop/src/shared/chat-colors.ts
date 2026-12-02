import {
  getParticipantColorSlot,
  type ApprovedSessionSummary,
  type ParticipantColorSlot,
} from '@elm/protocol';
import type { ThemeMode } from './theme';

export interface ChatBubbleColorTokens {
  readonly slot: ParticipantColorSlot;
  readonly label: string;
  readonly bg: string;
  readonly border: string;
  readonly text: string;
  readonly senderAccent: string;
  readonly dot: string;
}

/**
 * 5 distinct, high-contrast chat bubble palettes (Slot 0 = Host, Slots 1..4 = Viewers)
 * tuned for WCAG AA (>= 4.5:1 text contrast) in both Dark and Light themes.
 */
export const CHAT_BUBBLE_PALETTES: Readonly<
  Record<ThemeMode, Readonly<Record<ParticipantColorSlot, ChatBubbleColorTokens>>>
> = Object.freeze({
  dark: Object.freeze({
    0: Object.freeze({
      slot: 0,
      label: 'Host (Cobalt)',
      bg: '#162844',
      border: '#3b82f6',
      text: '#f1f5f9',
      senderAccent: '#93c5fd',
      dot: '#60a5fa',
    }),
    1: Object.freeze({
      slot: 1,
      label: 'Viewer 1 (Emerald)',
      bg: '#0f2e25',
      border: '#10b981',
      text: '#ecfdf5',
      senderAccent: '#6ee7b7',
      dot: '#34d399',
    }),
    2: Object.freeze({
      slot: 2,
      label: 'Viewer 2 (Amber)',
      bg: '#33240d',
      border: '#f59e0b',
      text: '#fef3c7',
      senderAccent: '#fcd34d',
      dot: '#fbbf24',
    }),
    3: Object.freeze({
      slot: 3,
      label: 'Viewer 3 (Violet)',
      bg: '#261842',
      border: '#a855f7',
      text: '#f5f3ff',
      senderAccent: '#d8b4fe',
      dot: '#c084fc',
    }),
    4: Object.freeze({
      slot: 4,
      label: 'Viewer 4 (Rose)',
      bg: '#381626',
      border: '#f43f5e',
      text: '#fff1f2',
      senderAccent: '#fda4af',
      dot: '#fb7185',
    }),
  }),
  light: Object.freeze({
    0: Object.freeze({
      slot: 0,
      label: 'Host (Cobalt)',
      bg: '#dbeafe',
      border: '#2563eb',
      text: '#0f172a',
      senderAccent: '#1d4ed8',
      dot: '#2563eb',
    }),
    1: Object.freeze({
      slot: 1,
      label: 'Viewer 1 (Emerald)',
      bg: '#d1fae5',
      border: '#059669',
      text: '#064e3b',
      senderAccent: '#047857',
      dot: '#059669',
    }),
    2: Object.freeze({
      slot: 2,
      label: 'Viewer 2 (Amber)',
      bg: '#fef3c7',
      border: '#d97706',
      text: '#451a03',
      senderAccent: '#b45309',
      dot: '#d97706',
    }),
    3: Object.freeze({
      slot: 3,
      label: 'Viewer 3 (Violet)',
      bg: '#ede9fe',
      border: '#7c3aed',
      text: '#2e1065',
      senderAccent: '#6d28d9',
      dot: '#7c3aed',
    }),
    4: Object.freeze({
      slot: 4,
      label: 'Viewer 4 (Rose)',
      bg: '#ffe4e6',
      border: '#e11d48',
      text: '#4c0519',
      senderAccent: '#be123c',
      dot: '#e11d48',
    }),
  }),
});

export function getChatBubbleColors(
  themeMode: ThemeMode,
  slot: ParticipantColorSlot
): ChatBubbleColorTokens {
  return CHAT_BUBBLE_PALETTES[themeMode][slot] ?? CHAT_BUBBLE_PALETTES[themeMode][1];
}

export function resolveChatBubbleColorSlot(params: {
  explicitSlot?: ParticipantColorSlot;
  senderAccountId: string;
  session: ApprovedSessionSummary | null | undefined;
}): ParticipantColorSlot {
  if (
    params.explicitSlot !== undefined &&
    params.explicitSlot >= 0 &&
    params.explicitSlot <= 4
  ) {
    return params.explicitSlot;
  }
  return getParticipantColorSlot(params.session, params.senderAccountId);
}
