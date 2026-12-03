import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith('file:')
    ) {
      const candidate = path.resolve(
        path.dirname(fileURLToPath(context.parentURL)),
        `${specifier}.ts`
      );
      if (fs.existsSync(candidate)) {
        return nextResolve(pathToFileURL(candidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

import { isAlwaysProtectedWindowKey } from '../src/shared/capture-protection.ts';
import {
  DEFAULT_FLOATING_PANEL_APPEARANCE,
  resolveNearestScriptFontSizeOption,
  sanitizeFloatingPanelAppearance,
  SCRIPT_FONT_SIZE_OPTIONS,
} from '../src/shared/floating-panel.ts';
import {
  createDefaultScriptsCollectionState,
  sanitizeScriptsCollectionState,
} from '../src/shared/scripts.ts';
import {
  computeSlideProgress,
  parseSlideHeadingLine,
  parseSlides,
} from '../src/shared/slides.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');

test('parseSlides detects Slide headings, preserves exact slices, and reports duplicate/skipped warnings', () => {
  assert.deepEqual(parseSlideHeadingLine('Slide 01: Introduction'), {
    slideNumber: 1,
    label: '1',
    title: 'Introduction',
    headingLine: 'Slide 01: Introduction',
  });
  assert.deepEqual(parseSlideHeadingLine('## Slide 2 - Research Gap'), {
    slideNumber: 2,
    label: '2',
    title: 'Research Gap',
    headingLine: '## Slide 2 - Research Gap',
  });
  assert.equal(
    parseSlideHeadingLine('We will mention Slide 2 in the middle of a sentence.'),
    null
  );

  const script = [
    'Opening note before slides.',
    'Slide 1: Intro',
    'Hello everyone.',
    '## Slide 3 - Architecture',
    'Skipped slide 2 on purpose.',
    'Slide 3: Duplicate',
    'Closing remarks.',
  ].join('\n');

  const parsed = parseSlides(script);
  assert.equal(parsed.preamble, 'Opening note before slides.\n');
  assert.equal(parsed.sections.length, 3);
  assert.deepEqual(
    parsed.sections.map((s) => s.slideNumber),
    [1, 3, 3]
  );
  assert.equal(
    parsed.preamble + parsed.sections.map((s) => s.text).join(''),
    script
  );
  assert.deepEqual(parsed.skippedNumbers, [2]);
  assert.deepEqual(parsed.duplicateNumbers, [3]);
  assert.equal(parsed.warnings.length, 2);

  // Proportional slide progress
  const p0 = computeSlideProgress([0, 200, 400], 0, 600);
  assert.equal(p0.activeIndex, 0);
  assert.deepEqual(p0.fills, [0, 0, 0]);

  const pMid = computeSlideProgress([0, 200, 400], 300, 600);
  assert.equal(pMid.activeIndex, 1);
  assert.deepEqual(pMid.fills, [1, 0.5, 0]);

  const pEnd = computeSlideProgress([0, 200, 400], 600, 600);
  assert.equal(pEnd.activeIndex, 2);
  assert.deepEqual(pEnd.fills, [1, 1, 1]);
});

test('LocalScriptStore persists multiple named scripts locally across restarts and handles corrupt files safely', async () => {
  const { LocalScriptStore } = await import('../src/main/script-store.ts');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elm-script-store-'));
  const filePath = path.join(tmpDir, 'elm-scripts.json');
  try {
    const store1 = new LocalScriptStore(filePath);
    const initial = store1.getState();
    assert.equal(initial.scripts.length, 1);
    assert.equal(initial.activeScriptId, initial.scripts[0].id);

    const saved = store1.saveState({
      scripts: [
        {
          id: 's-1',
          title: 'Keynote Deck',
          content: 'Slide 1: Hello\r\nLine 2\r\nSlide 2: Q&A',
          updatedAt: '2026-12-02T00:00:00.000Z',
        },
        {
          id: 's-2',
          title: 'Backup Notes',
          content: 'Fallback talking points',
          updatedAt: '2026-12-02T00:01:00.000Z',
        },
      ],
      activeScriptId: 's-2',
    });
    assert.equal(saved.scripts.length, 2);
    assert.equal(saved.scripts[0].content, 'Slide 1: Hello\nLine 2\nSlide 2: Q&A');
    assert.equal(saved.activeScriptId, 's-2');

    // Simulate app restart with new store instance pointing to same file
    const store2 = new LocalScriptStore(filePath);
    const reloaded = store2.getState();
    assert.equal(reloaded.scripts.length, 2);
    assert.equal(reloaded.activeScriptId, 's-2');
    assert.equal(reloaded.scripts[0].title, 'Keynote Deck');
    assert.equal(reloaded.scripts[1].content, 'Fallback talking points');

    // Corrupt file falls back cleanly to defaults
    fs.writeFileSync(filePath, '{corrupt json', 'utf8');
    const store3 = new LocalScriptStore(filePath);
    assert.equal(store3.getState().scripts.length, 1);

    // Empty sanitize falls back to default collection
    const sanitizedEmpty = sanitizeScriptsCollectionState({
      scripts: [],
      activeScriptId: 'missing',
    });
    assert.equal(
      sanitizedEmpty.scripts[0].title,
      createDefaultScriptsCollectionState().scripts[0].title
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Script Opacity, Script Text Size, and always-protected capture status are enforced', () => {
  assert.equal(isAlwaysProtectedWindowKey('script'), true);
  assert.equal(isAlwaysProtectedWindowKey('chat'), true);
  assert.equal(isAlwaysProtectedWindowKey('main'), false);
  assert.equal(isAlwaysProtectedWindowKey('hostToolbar'), false);

  const clampedLow = sanitizeFloatingPanelAppearance({
    scriptBgOpacity: 0.1,
    scriptTextSizePx: 8,
  });
  assert.equal(clampedLow.scriptBgOpacity, 0.35);
  assert.equal(clampedLow.scriptTextSizePx, 12);

  const clampedHigh = sanitizeFloatingPanelAppearance({
    scriptBgOpacity: 2.5,
    scriptTextSizePx: 99,
  });
  assert.equal(clampedHigh.scriptBgOpacity, 1.0);
  assert.equal(clampedHigh.scriptTextSizePx, 48);

  const defaults = sanitizeFloatingPanelAppearance({});
  assert.equal(
    defaults.scriptBgOpacity,
    DEFAULT_FLOATING_PANEL_APPEARANCE.scriptBgOpacity
  );
  assert.equal(defaults.scriptTextSizePx, 20);
  assert.equal(
    defaults.scriptTextSizePx,
    DEFAULT_FLOATING_PANEL_APPEARANCE.scriptTextSizePx
  );

  // Font size dropdown presets and nearest-option resolution
  assert.deepEqual(
    [...SCRIPT_FONT_SIZE_OPTIONS],
    [12, 14, 16, 18, 20, 24, 28, 32, 36, 40]
  );
  assert.equal(resolveNearestScriptFontSizeOption(20), 20);
  assert.equal(resolveNearestScriptFontSizeOption(12), 12);
  assert.equal(resolveNearestScriptFontSizeOption(40), 40);
  assert.equal(resolveNearestScriptFontSizeOption(22), 20);
  assert.equal(resolveNearestScriptFontSizeOption(23), 24);
  assert.equal(resolveNearestScriptFontSizeOption(48), 40);
});

test('ScriptPopupWindow places Font Size dropdown before Reset and persists selection locally', () => {
  const scriptUi = fs.readFileSync(
    path.join(desktopDir, 'src/renderer/ScriptPopupWindow.tsx'),
    'utf8'
  );
  const mainTs = fs.readFileSync(
    path.join(desktopDir, 'src/main/index.ts'),
    'utf8'
  );

  const fontSelectIdx = scriptUi.indexOf('data-testid="script-font-size-select"');
  const resetBtnIdx = scriptUi.indexOf('data-testid="script-reset-btn"');
  assert.ok(fontSelectIdx > 0, 'Font size dropdown must exist');
  assert.ok(resetBtnIdx > 0, 'Reset button must exist');
  assert.ok(
    fontSelectIdx < resetBtnIdx,
    'Font size dropdown must appear directly before Reset button'
  );
  assert.ok(
    scriptUi.includes('setFloatingAppearance'),
    'Font size dropdown must persist via setFloatingAppearance'
  );
  assert.ok(
    mainTs.includes('elm-floating-appearance.json'),
    'Main process must persist floating appearance locally in userData'
  );
});

test('ScriptPopupWindow excludes Start/timer/auto-scroll/AI Q&A and toolbars/settings expose Script controls', () => {
  const scriptUi = fs.readFileSync(
    path.join(desktopDir, 'src/renderer/ScriptPopupWindow.tsx'),
    'utf8'
  );
  const hostOverlay = fs.readFileSync(
    path.join(desktopDir, 'src/renderer/HostOverlayWindows.tsx'),
    'utf8'
  );
  const appTsx = fs.readFileSync(
    path.join(desktopDir, 'src/renderer/App.tsx'),
    'utf8'
  );

  assert.ok(!scriptUi.includes('requestAnimationFrame'), 'No auto-scroll loop');
  assert.ok(!scriptUi.includes('timerElapsed'), 'No presentation timer');
  assert.ok(!scriptUi.includes('QaPanel'), 'No AI Q&A panel');

  assert.ok(hostOverlay.includes('data-testid="floating-script-toggle"'));
  assert.ok(hostOverlay.includes('data-testid="settings-script-opacity-slider"'));
  assert.ok(hostOverlay.includes('data-testid="settings-script-text-size-slider"'));

  assert.ok(appTsx.includes('data-testid="floating-script-toggle"'));
  assert.ok(appTsx.includes('data-testid="settings-script-opacity-slider"'));
  assert.ok(appTsx.includes('data-testid="settings-script-text-size-slider"'));
});
