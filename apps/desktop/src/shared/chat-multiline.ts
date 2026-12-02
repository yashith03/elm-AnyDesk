export const CHAT_TEXTAREA_MIN_HEIGHT_PX = 36 as const;
export const CHAT_TEXTAREA_MAX_HEIGHT_PX = 140 as const;

/**
 * Normalizes line endings (`\r\n` and `\r` -> `\n`) while preserving all
 * line breaks, blank paragraph lines, tabs, and leading/trailing spacing.
 */
export function normalizeChatMessageText(raw: string): string {
  return raw.replace(/\r\n?/g, '\n');
}

/**
 * Validates and prepares outgoing chat text without stripping newlines,
 * indentation, tabs, or spacing. Returns `null` if the message contains
 * only whitespace.
 */
export function prepareChatMessageForSend(raw: string): string | null {
  const normalized = normalizeChatMessageText(raw);
  if (normalized.trim().length === 0) {
    return null;
  }
  return normalized;
}

/**
 * Returns true when pressing Enter in the multiline chat composer should
 * submit the message, and false for Shift+Enter (insert newline), IME
 * composition, or modified Enter presses.
 */
export function shouldSubmitChatComposerKeyDown(event: {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly isComposing?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
}): boolean {
  if (event.key !== 'Enter') return false;
  if (event.shiftKey) return false;
  if (event.isComposing) return false;
  if (event.ctrlKey || event.altKey || event.metaKey) return false;
  return true;
}

/**
 * Computes clamped auto-resize height and overflow mode for the chat textarea.
 */
export function computeChatTextareaHeightPx(
  scrollHeight: number,
  minHeightPx: number = CHAT_TEXTAREA_MIN_HEIGHT_PX,
  maxHeightPx: number = CHAT_TEXTAREA_MAX_HEIGHT_PX
): { readonly heightPx: number; readonly overflowY: 'hidden' | 'auto' } {
  const safeScroll = Number.isFinite(scrollHeight) ? scrollHeight : minHeightPx;
  if (safeScroll > maxHeightPx) {
    return { heightPx: maxHeightPx, overflowY: 'auto' };
  }
  return {
    heightPx: Math.max(minHeightPx, Math.ceil(safeScroll)),
    overflowY: 'hidden',
  };
}
