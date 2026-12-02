import fs from 'node:fs';
import path from 'node:path';
import {
  createDefaultScriptsCollectionState,
  sanitizeScriptsCollectionState,
  type ScriptsCollectionState,
} from '../shared/scripts';

/**
 * Local-only JSON file store for presentation scripts under Electron `userData`.
 * Strictly local per device — never transmitted over WebRTC or to any backend.
 */
export class LocalScriptStore {
  private readonly filePath: string;
  private state: ScriptsCollectionState;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.state = this.loadFromDisk();
  }

  private loadFromDisk(): ScriptsCollectionState {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = JSON.parse(
          fs.readFileSync(this.filePath, 'utf8')
        ) as Partial<ScriptsCollectionState>;
        return sanitizeScriptsCollectionState(raw);
      }
    } catch {
      // Corrupt or unreadable file: fall back to safe default script
    }
    return createDefaultScriptsCollectionState();
  }

  public getState(): ScriptsCollectionState {
    return this.state;
  }

  public saveState(next: Partial<ScriptsCollectionState>): ScriptsCollectionState {
    const sanitized = sanitizeScriptsCollectionState(next);
    this.state = sanitized;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(sanitized, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.filePath);
    } catch {
      // Non-fatal: keep in-memory state if disk write fails
    }
    return this.state;
  }
}
