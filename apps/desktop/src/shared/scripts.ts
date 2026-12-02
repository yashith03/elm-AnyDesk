export const MAX_SCRIPT_CONTENT_CHARS = 500_000 as const;
export const MAX_SCRIPT_TITLE_CHARS = 120 as const;
export const MAX_SCRIPTS_COUNT = 50 as const;

export interface ScriptDocument {
  readonly id: string;
  readonly title: string;
  readonly content: string;
  readonly updatedAt: string;
}

export interface ScriptsCollectionState {
  readonly scripts: readonly ScriptDocument[];
  readonly activeScriptId: string;
}

export const DEFAULT_SCRIPT_CONTENT = [
  'Slide 1: Welcome',
  'Paste or edit your presentation script here.',
  'Use standalone headings like "Slide 1: Intro" or "## Slide 2 - Demo" to create clickable slide jump segments.',
  '',
  'Slide 2: Key Points',
  'Your scripts are saved locally on this device only and are never sent over WebRTC or to the server.',
  'The Script popup stays capture-protected so it remains private while sharing your screen.',
].join('\n');

export function createDefaultScriptsCollectionState(
  nowIso: string = new Date().toISOString()
): ScriptsCollectionState {
  return {
    scripts: [
      {
        id: 'script-default-1',
        title: 'Script 1',
        content: DEFAULT_SCRIPT_CONTENT,
        updatedAt: nowIso,
      },
    ],
    activeScriptId: 'script-default-1',
  };
}

export function sanitizeScriptTitle(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_SCRIPT_TITLE_CHARS);
  return cleaned || fallback;
}

export function sanitizeScriptContent(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\r\n?/g, '\n').slice(0, MAX_SCRIPT_CONTENT_CHARS);
}

export function sanitizeScriptsCollectionState(
  raw?: Partial<ScriptsCollectionState> | null,
  nowIso: string = new Date().toISOString()
): ScriptsCollectionState {
  const inputList = Array.isArray(raw?.scripts) ? raw.scripts : [];
  const seenIds = new Set<string>();
  const sanitized: ScriptDocument[] = [];

  for (let i = 0; i < inputList.length && sanitized.length < MAX_SCRIPTS_COUNT; i++) {
    const item = inputList[i];
    if (!item || typeof item !== 'object') continue;
    const rawId =
      typeof item.id === 'string' && item.id.trim().length > 0
        ? item.id.trim().slice(0, 80)
        : `script-${sanitized.length + 1}`;
    const id = seenIds.has(rawId) ? `${rawId}-${sanitized.length + 1}` : rawId;
    seenIds.add(id);

    const title = sanitizeScriptTitle(item.title, `Script ${sanitized.length + 1}`);
    const content = sanitizeScriptContent(item.content);
    const updatedAt =
      typeof item.updatedAt === 'string' && item.updatedAt.trim().length > 0
        ? item.updatedAt
        : nowIso;

    sanitized.push({ id, title, content, updatedAt });
  }

  if (sanitized.length === 0) {
    return createDefaultScriptsCollectionState(nowIso);
  }

  const activeScriptId =
    typeof raw?.activeScriptId === 'string' &&
    sanitized.some((s) => s.id === raw.activeScriptId)
      ? raw.activeScriptId
      : sanitized[0].id;

  return {
    scripts: sanitized,
    activeScriptId,
  };
}
