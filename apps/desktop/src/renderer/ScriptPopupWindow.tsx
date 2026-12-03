import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import {
  buildBackgroundRgba,
  resolveNearestScriptFontSizeOption,
  SCRIPT_FONT_SIZE_OPTIONS,
  type FloatingPanelAppearance,
} from '../shared/floating-panel';
import {
  createDefaultScriptsCollectionState,
  sanitizeScriptContent,
  sanitizeScriptTitle,
  type ScriptDocument,
  type ScriptsCollectionState,
} from '../shared/scripts';
import {
  computeSlideProgress,
  parseSlides,
  type SlideProgressState,
} from '../shared/slides';
import type { ThemeStateSnapshot } from '../shared/theme';

export function ScriptPopupWindow(props: {
  appearance: FloatingPanelAppearance;
  themeState: ThemeStateSnapshot;
}): React.ReactElement {
  const { appearance, themeState } = props;

  const [collection, setCollection] = useState<ScriptsCollectionState>(() =>
    createDefaultScriptsCollectionState()
  );
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftContent, setDraftContent] = useState('');
  const [saveFeedback, setSaveFeedback] = useState<string | null>(null);
  const [scriptFontSizePx, setScriptFontSizePx] = useState<number>(
    appearance.scriptTextSizePx
  );

  useEffect(() => {
    setScriptFontSizePx(appearance.scriptTextSizePx);
  }, [appearance.scriptTextSizePx]);

  const handleFontSizeChange = (nextPx: number) => {
    setScriptFontSizePx(nextPx);
    void window.elmDesktop.setFloatingAppearance({
      scriptTextSizePx: nextPx,
    });
  };

  const [progress, setProgress] = useState<SlideProgressState>({
    activeIndex: -1,
    fills: [],
  });
  const [scrubbing, setScrubbing] = useState(false);

  const readerRef = useRef<HTMLDivElement | null>(null);
  const slideBarRef = useRef<HTMLDivElement | null>(null);
  const slideTrackRef = useRef<HTMLDivElement | null>(null);
  const sectionRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const anchorsRef = useRef<number[]>([]);
  const maxScrollRef = useRef<number>(0);
  const scrubRef = useRef<{
    pointerId: number;
    downX: number;
    dragged: boolean;
    startedOnLabelIndex: number | null;
  } | null>(null);
  const handledPointerUpRef = useRef(false);
  const feedbackTimerRef = useRef<number | null>(null);

  const showFeedback = useCallback((msg: string) => {
    setSaveFeedback(msg);
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = window.setTimeout(() => {
      setSaveFeedback(null);
      feedbackTimerRef.current = null;
    }, 1800);
  }, []);

  useEffect(() => {
    let active = true;
    void window.elmDesktop.getScriptsState().then((initial) => {
      if (!active) return;
      setCollection(initial);
      setLoaded(true);
    });
    const unsub = window.elmDesktop.onScriptsUpdated((next) => {
      if (!active) return;
      setCollection(next);
    });
    return () => {
      active = false;
      unsub();
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  const activeScript: ScriptDocument = useMemo(() => {
    return (
      collection.scripts.find((s) => s.id === collection.activeScriptId) ??
      collection.scripts[0]
    );
  }, [collection]);

  const parsedSlides = useMemo(
    () => parseSlides(editing ? draftContent : activeScript?.content ?? ''),
    [editing, draftContent, activeScript?.content]
  );

  const persistCollection = useCallback(
    async (next: ScriptsCollectionState, feedback?: string) => {
      setCollection(next);
      const saved = await window.elmDesktop.saveScriptsState(next);
      setCollection(saved);
      if (feedback) {
        showFeedback(feedback);
      }
    },
    [showFeedback]
  );

  const commitProgress = useCallback((next: SlideProgressState) => {
    setProgress((prev) => {
      if (
        prev.activeIndex === next.activeIndex &&
        prev.fills.length === next.fills.length &&
        prev.fills.every((v, i) => Math.abs(v - next.fills[i]) < 0.001)
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const syncProgressOnly = useCallback(
    (scrollPos?: number) => {
      const el = readerRef.current;
      if (!el || anchorsRef.current.length === 0) return;
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      maxScrollRef.current = maxScroll;
      const pos = scrollPos ?? el.scrollTop;
      commitProgress(computeSlideProgress(anchorsRef.current, pos, maxScroll));
    },
    [commitProgress]
  );

  const measureAndSyncProgress = useCallback(() => {
    const el = readerRef.current;
    const count = parsedSlides.sections.length;
    if (!el) {
      anchorsRef.current = [];
      maxScrollRef.current = 0;
      commitProgress({ activeIndex: -1, fills: [] });
      return;
    }
    if (el.clientHeight === 0) return;

    const cs = getComputedStyle(el);
    const padTop = Number.parseFloat(cs.paddingTop) || 0;
    const lineHeight =
      Number.parseFloat(cs.lineHeight) ||
      (Number.parseFloat(cs.fontSize) || 24) * 1.45;
    const maxSafePadBottom = Math.max(
      16,
      Math.floor(el.clientHeight - lineHeight - 2)
    );

    if (count === 0) {
      const emptyPad = `${Math.min(24, maxSafePadBottom)}px`;
      if (el.style.paddingBottom !== emptyPad) {
        el.style.paddingBottom = emptyPad;
      }
      anchorsRef.current = [];
      maxScrollRef.current = Math.max(0, el.scrollHeight - el.clientHeight);
      commitProgress({ activeIndex: -1, fills: [] });
      return;
    }

    const lastSec = sectionRefs.current[count - 1];
    const lastHeight = lastSec ? lastSec.offsetHeight : lineHeight;
    const desiredForSlides = Math.max(
      16,
      Math.ceil(
        el.clientHeight -
          padTop -
          lastHeight +
          Math.min(84, Math.floor(el.clientHeight * 0.5))
      )
    );
    const neededBottom = Math.max(
      16,
      Math.min(desiredForSlides, maxSafePadBottom)
    );
    const nextPad = `${neededBottom}px`;
    if (el.style.paddingBottom !== nextPad) {
      el.style.paddingBottom = nextPad;
    }

    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    maxScrollRef.current = maxScroll;

    const anchors: number[] = [];
    for (let i = 0; i < count; i++) {
      const secEl = sectionRefs.current[i];
      const prev = i > 0 ? anchors[i - 1] : 0;
      const raw = secEl ? Math.max(0, secEl.offsetTop - padTop) : prev;
      anchors.push(Math.min(maxScroll, Math.max(prev, raw)));
    }
    anchorsRef.current = anchors;
    commitProgress(computeSlideProgress(anchors, el.scrollTop, maxScroll));
  }, [parsedSlides.sections.length, commitProgress]);

  useLayoutEffect(() => {
    if (editing || !loaded) return;
    measureAndSyncProgress();
  }, [
    loaded,
    editing,
    activeScript?.id,
    activeScript?.content,
    scriptFontSizePx,
    parsedSlides.sections.length,
    measureAndSyncProgress,
  ]);

  useEffect(() => {
    if (editing) return;
    const el = readerRef.current;
    if (!el) return;
    // measureAndSyncProgress mutates padding on the observed element; run it
    // outside the ResizeObserver delivery pass (coalesced) so Chromium does not
    // report "ResizeObserver loop completed with undelivered notifications".
    let roTimer: ReturnType<typeof setTimeout> | null = null;
    const onResize = () => measureAndSyncProgress();
    const onObservedResize = () => {
      if (roTimer !== null) return;
      roTimer = setTimeout(() => {
        roTimer = null;
        measureAndSyncProgress();
      }, 0);
    };
    window.addEventListener('resize', onResize);
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(onObservedResize)
        : null;
    ro?.observe(el);
    return () => {
      if (roTimer !== null) clearTimeout(roTimer);
      window.removeEventListener('resize', onResize);
      ro?.disconnect();
    };
  }, [editing, measureAndSyncProgress]);

  const jumpToSlide = useCallback(
    (index: number) => {
      const el = readerRef.current;
      const anchors = anchorsRef.current;
      if (!el || index < 0 || index >= anchors.length) return;
      const target = anchors[index];
      el.scrollTop = target;
      syncProgressOnly(target);
    },
    [syncProgressOnly]
  );

  const resetScrollToTop = useCallback(() => {
    const el = readerRef.current;
    if (el) {
      el.scrollTop = 0;
      syncProgressOnly(0);
    }
  }, [syncProgressOnly]);

  const seekToClientX = useCallback(
    (clientX: number) => {
      const el = readerRef.current;
      const track = slideTrackRef.current;
      const anchors = anchorsRef.current;
      if (!el || !track || anchors.length === 0) return;
      const rect = track.getBoundingClientRect();
      if (rect.width <= 0) return;
      const frac = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const count = anchors.length;
      const scaled = frac * count;
      const segIdx = Math.min(count - 1, Math.floor(scaled));
      const segFrac = scaled - segIdx;
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      const start = anchors[segIdx];
      const end = segIdx + 1 < count ? anchors[segIdx + 1] : maxScroll;
      const target = start + segFrac * Math.max(0, end - start);
      el.scrollTop = target;
      syncProgressOnly(target);
    },
    [syncProgressOnly]
  );

  const onTrackPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      const labelEl = target?.closest<HTMLElement>('[data-slide-label-index]');
      const startedOnLabelIndex = labelEl
        ? Number.parseInt(labelEl.dataset.slideLabelIndex ?? '', 10)
        : null;
      scrubRef.current = {
        pointerId: e.pointerId,
        downX: e.clientX,
        dragged: false,
        startedOnLabelIndex: Number.isFinite(startedOnLabelIndex)
          ? startedOnLabelIndex
          : null,
      };
      setScrubbing(true);
      try {
        slideTrackRef.current?.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if capture unsupported
      }
      if (startedOnLabelIndex === null) {
        seekToClientX(e.clientX);
      }
    },
    [seekToClientX]
  );

  useEffect(() => {
    const onMove = (e: globalThis.PointerEvent) => {
      const st = scrubRef.current;
      if (!st || st.pointerId !== e.pointerId) return;
      if (Math.abs(e.clientX - st.downX) >= 3) st.dragged = true;
      if (st.dragged || st.startedOnLabelIndex === null) {
        seekToClientX(e.clientX);
      }
    };
    const finish = (e: globalThis.PointerEvent) => {
      const st = scrubRef.current;
      if (!st || st.pointerId !== e.pointerId) return;
      scrubRef.current = null;
      try {
        slideTrackRef.current?.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
      handledPointerUpRef.current = true;
      queueMicrotask(() => {
        handledPointerUpRef.current = false;
      });
      if (!st.dragged && st.startedOnLabelIndex !== null) {
        jumpToSlide(st.startedOnLabelIndex);
      }
      setScrubbing(false);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
    };
  }, [seekToClientX, jumpToSlide]);

  const onSlideBarWheel = useCallback((e: ReactWheelEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const bar = slideBarRef.current;
    if (!bar) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.preventDefault();
      bar.scrollLeft += e.deltaY;
    }
  }, []);

  const handleSelectScript = (nextId: string) => {
    if (editing) {
      setEditing(false);
    }
    if (nextId === collection.activeScriptId) return;
    void persistCollection({
      ...collection,
      activeScriptId: nextId,
    });
    if (readerRef.current) {
      readerRef.current.scrollTop = 0;
    }
  };

  const handleAddScript = () => {
    const newId = `script-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const nextNum = collection.scripts.length + 1;
    const newDoc: ScriptDocument = {
      id: newId,
      title: `Script ${nextNum}`,
      content: '',
      updatedAt: new Date().toISOString(),
    };
    const nextCollection: ScriptsCollectionState = {
      scripts: [...collection.scripts, newDoc],
      activeScriptId: newId,
    };
    void persistCollection(nextCollection);
    setDraftTitle(newDoc.title);
    setDraftContent(newDoc.content);
    setEditing(true);
  };

  const handleStartEdit = () => {
    setDraftTitle(activeScript?.title ?? 'Script 1');
    setDraftContent(activeScript?.content ?? '');
    setEditing(true);
  };

  const handleSaveEdit = () => {
    if (!activeScript) return;
    const nowIso = new Date().toISOString();
    const updatedTitle = sanitizeScriptTitle(draftTitle, activeScript.title);
    const updatedContent = sanitizeScriptContent(draftContent);
    const nextScripts = collection.scripts.map((s) =>
      s.id === activeScript.id
        ? { ...s, title: updatedTitle, content: updatedContent, updatedAt: nowIso }
        : s
    );
    setEditing(false);
    void persistCollection(
      {
        scripts: nextScripts,
        activeScriptId: activeScript.id,
      },
      'Saved'
    );
  };

  const handleDeleteActiveScript = () => {
    if (!activeScript) return;
    const remaining = collection.scripts.filter((s) => s.id !== activeScript.id);
    setEditing(false);
    if (remaining.length === 0) {
      const fresh: ScriptsCollectionState = {
        scripts: [
          {
            id: `script-${Date.now()}`,
            title: 'Script 1',
            content: '',
            updatedAt: new Date().toISOString(),
          },
        ],
        activeScriptId: '',
      };
      void persistCollection(
        {
          scripts: fresh.scripts,
          activeScriptId: fresh.scripts[0].id,
        },
        'Cleared'
      );
      return;
    }
    void persistCollection(
      {
        scripts: remaining,
        activeScriptId: remaining[0].id,
      },
      'Deleted'
    );
    if (readerRef.current) {
      readerRef.current.scrollTop = 0;
    }
  };

  const playheadPct = useMemo(() => {
    const count = parsedSlides.sections.length;
    if (count === 0 || progress.activeIndex < 0) return 0;
    const idx = Math.min(count - 1, Math.max(0, progress.activeIndex));
    const fill = progress.fills[idx] ?? 0;
    return Math.min(100, Math.max(0, ((idx + fill) / count) * 100));
  }, [parsedSlides.sections.length, progress]);

  return (
    <main
      className="script-popup-shell host-ui-scope"
      data-testid="script-popup-window"
      style={{
        backgroundColor: buildBackgroundRgba(
          themeState.mode,
          appearance.scriptBgOpacity
        ),
      }}
    >
      <header className="script-popup-header host-os-drag-handle">
        <div className="script-header-left no-drag">
          <select
            className="script-select"
            data-testid="script-selector"
            aria-label="Select script"
            value={activeScript?.id ?? ''}
            onChange={(e) => handleSelectScript(e.target.value)}
          >
            {collection.scripts.map((doc) => (
              <option key={doc.id} value={doc.id}>
                {doc.title}
              </option>
            ))}
          </select>
          <button
            type="button"
            data-testid="script-add-btn"
            className="small-secondary-btn"
            aria-label="Add new script"
            onClick={handleAddScript}
          >
            + Add
          </button>
        </div>

        <div className="script-header-actions no-drag">
          {saveFeedback && (
            <span className="script-feedback-pill" data-testid="script-feedback">
              {saveFeedback}
            </span>
          )}
          {!editing ? (
            <>
              <select
                className="script-font-size-select"
                data-testid="script-font-size-select"
                aria-label="Script font size"
                value={resolveNearestScriptFontSizeOption(scriptFontSizePx)}
                onChange={(e) => handleFontSizeChange(Number(e.target.value))}
              >
                {SCRIPT_FONT_SIZE_OPTIONS.map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
              <button
                type="button"
                data-testid="script-reset-btn"
                className="small-secondary-btn"
                aria-label="Reset scroll to beginning"
                onClick={resetScrollToTop}
              >
                Reset
              </button>
              <button
                type="button"
                data-testid="script-edit-btn"
                className="small-secondary-btn"
                aria-label="Edit script"
                onClick={handleStartEdit}
              >
                Edit
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                data-testid="script-save-btn"
                className="primary-btn script-compact-btn"
                aria-label="Save script"
                onClick={handleSaveEdit}
              >
                Save
              </button>
              <button
                type="button"
                data-testid="script-cancel-btn"
                className="small-secondary-btn"
                aria-label="Cancel editing"
                onClick={() => setEditing(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="script-delete-btn"
                className="danger-btn script-compact-btn"
                aria-label="Delete script"
                onClick={handleDeleteActiveScript}
              >
                Delete
              </button>
            </>
          )}
          <button
            type="button"
            data-testid="script-close-btn"
            className="small-secondary-btn"
            aria-label="Close script popup"
            onClick={() => void window.elmDesktop.closeScriptWindow()}
          >
            ×
          </button>
        </div>
      </header>

      {!editing && (
        <div className="script-slide-bar-wrap" data-testid="script-slide-bar-wrap">
          {parsedSlides.sections.length > 0 ? (
            <div
              ref={slideBarRef}
              className="script-slide-bar"
              data-testid="script-slide-bar"
              role="region"
              aria-label="Slide navigation"
              onWheel={onSlideBarWheel}
            >
              <div
                ref={slideTrackRef}
                className={`script-slide-track ${scrubbing ? 'scrubbing' : ''}`}
                data-testid="script-slide-track"
                style={
                  {
                    '--slide-count': parsedSlides.sections.length,
                  } as CSSProperties
                }
                onPointerDown={onTrackPointerDown}
              >
                {parsedSlides.sections.map((sec) => {
                  const fill = progress.fills[sec.index] ?? 0;
                  const pct = Math.round(fill * 100);
                  const isActive = progress.activeIndex === sec.index;
                  const stateClass = isActive
                    ? 'active'
                    : fill >= 0.999
                    ? 'done'
                    : 'upcoming';
                  const segLabel = `Slide ${sec.label}${sec.title ? `: ${sec.title}` : ''} (${pct}%)`;
                  return (
                    <button
                      key={sec.index}
                      type="button"
                      data-testid={`script-slide-seg-${sec.index}`}
                      data-slide-seg-index={sec.index}
                      data-slide-number={sec.slideNumber}
                      data-active={isActive ? 'true' : 'false'}
                      aria-current={isActive ? 'step' : undefined}
                      aria-label={segLabel}
                      className={`script-slide-seg ${stateClass}`}
                      onClick={() => {
                        if (handledPointerUpRef.current) return;
                        jumpToSlide(sec.index);
                      }}
                    >
                      <span
                        className="script-slide-seg-fill"
                        style={{ width: `${(fill * 100).toFixed(1)}%` }}
                      />
                      <span
                        className="script-slide-seg-label"
                        data-slide-label-index={sec.index}
                      >
                        {sec.label}
                      </span>
                    </button>
                  );
                })}
                <div
                  className="script-slide-playhead"
                  style={{ left: `${playheadPct.toFixed(2)}%` }}
                  aria-hidden="true"
                />
              </div>
            </div>
          ) : (
            <div className="script-slide-hint" data-testid="script-slide-empty-hint">
              Add headings like &quot;Slide 1: Intro&quot; for numbered slide navigation
            </div>
          )}
        </div>
      )}

      <div className="script-popup-body">
        {editing ? (
          <div className="script-editor-wrap">
            <input
              type="text"
              data-testid="script-title-input"
              className="code-input script-title-input"
              aria-label="Script name"
              placeholder="Script name..."
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
            />
            <textarea
              data-testid="script-editor-textarea"
              className="code-input script-editor-textarea"
              aria-label="Script content"
              placeholder="Paste or type your script here... Use lines like 'Slide 1: Intro' for slide navigation."
              style={{ fontSize: `${Math.min(scriptFontSizePx, 24)}px` }}
              value={draftContent}
              onChange={(e) => setDraftContent(e.target.value)}
              autoFocus
            />
            <div
              className="script-editor-preview"
              data-testid="script-editor-slides-preview"
            >
              {parsedSlides.sections.length > 0 ? (
                <span>
                  Detected {parsedSlides.sections.length} slide
                  {parsedSlides.sections.length === 1 ? '' : 's'}:{' '}
                  {parsedSlides.sections
                    .map((sec) => `Slide ${sec.label}${sec.title ? ` (${sec.title})` : ''}`)
                    .join(', ')}
                </span>
              ) : (
                <span>
                  No slide headings detected yet (continuous scroll). Example:{' '}
                  <code>Slide 1: Intro</code>
                </span>
              )}
              {parsedSlides.warnings.length > 0 && (
                <div className="script-editor-warning" role="alert">
                  {parsedSlides.warnings.join(' | ')}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div
            ref={readerRef}
            data-testid="script-reader"
            className="script-reader"
            style={{ fontSize: `${scriptFontSizePx}px` }}
            onScroll={() => syncProgressOnly()}
          >
            {parsedSlides.sections.length > 0 ? (
              <>
                {parsedSlides.preamble}
                {parsedSlides.sections.map((sec) => (
                  <span
                    key={sec.index}
                    ref={(el) => {
                      sectionRefs.current[sec.index] = el;
                    }}
                    data-testid={`script-slide-section-${sec.index}`}
                    className="script-slide-section"
                  >
                    {sec.text}
                  </span>
                ))}
              </>
            ) : (
              activeScript?.content ||
              'No script text yet. Click Edit to add or paste your script.'
            )}
          </div>
        )}
      </div>
    </main>
  );
}
