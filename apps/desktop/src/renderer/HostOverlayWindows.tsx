import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { getSessionViewers, MAX_SESSION_VIEWERS } from '@elm/protocol';
import {
  extractClipboardImageFromPaste,
  MAX_CHAT_IMAGE_BYTES,
  SUPPORTED_CHAT_IMAGE_MIME_TYPES,
  validateChatImageAttachment,
} from '../shared/chat-attachments';
import {
  getChatBubbleColors,
  resolveChatBubbleColorSlot,
} from '../shared/chat-colors';
import type {
  HostOverlayUiState,
  VolatileSessionUiState,
} from '../shared/bridge';
import {
  buildBackgroundRgba,
  sanitizeFloatingPanelAppearance,
  type FloatingPanelAppearance,
} from '../shared/floating-panel';
import { getChatStatusDisplay } from '../shared/session-ui-status';
import {
  computeChatTextareaHeightPx,
  prepareChatMessageForSend,
  shouldSubmitChatComposerKeyDown,
} from '../shared/chat-multiline';
import type { ThemeStateSnapshot } from '../shared/theme';
import { computeHostToolbarMediaControls } from '../shared/toolbar-media';

function OverlayThemeToggleButton(props: {
  themeState: ThemeStateSnapshot;
  onToggle: () => void;
}): React.ReactElement {
  const isDark = props.themeState.mode === 'dark';
  return (
    <button
      type="button"
      data-testid="theme-toggle-button"
      className="theme-toggle-btn no-drag"
      aria-label={`Switch to ${isDark ? 'Light' : 'Dark'} theme`}
      aria-pressed={isDark}
      onClick={props.onToggle}
    >
      <span>{isDark ? 'Dark' : 'Light'}</span>
    </button>
  );
}

const HOST_TOOLTIP_DELAY_MS = 400;

interface ActiveHostTooltip {
  readonly id: string;
  readonly label: string;
  readonly anchorCenterX: number;
}

export function HostFloatingToolbarWindow(props: {
  overlay: HostOverlayUiState;
  themeState: ThemeStateSnapshot;
}): React.ReactElement {
  const { overlay, themeState } = props;
  const hostMedia = overlay.hostMediaState;
  const controls = hostMedia
    ? computeHostToolbarMediaControls({
        hostMediaState: hostMedia,
        hostMicMutedLocally: overlay.hostMicMutedLocally,
        isStartingShare: overlay.isStartingShare,
        isStartingMic: overlay.isStartingMic,
        isStartingDeviceSound: overlay.isStartingDeviceSound,
      })
    : null;

  const isScreenSharing = Boolean(hostMedia?.screenVideo.active);
  const isReconnecting = overlay.transportHealthState === 'reconnecting';
  const reconnectingCountdownSec =
    isReconnecting &&
    typeof overlay.reconnectingRemainingMs === 'number' &&
    overlay.reconnectingRemainingMs > 0
      ? Math.ceil(overlay.reconnectingRemainingMs / 1000)
      : null;
  const isLowBandwidth =
    !isReconnecting &&
    (overlay.transportHealthState === 'degraded' ||
      (typeof overlay.videoQualityTier === 'number' &&
        overlay.videoQualityTier <= 1));
  const statusLabel = isReconnecting
    ? reconnectingCountdownSec !== null
      ? `Reconnecting (${reconnectingCountdownSec}s)`
      : 'Reconnecting'
    : isScreenSharing
      ? isLowBandwidth
        ? 'Sharing · Low BW'
        : 'Sharing'
      : overlay.connectionState === 'connected'
        ? 'Not Sharing'
        : overlay.connectionState === 'failed'
          ? 'Failed'
          : 'Connecting';
  const statusTone = isReconnecting
    ? 'pending'
    : isScreenSharing
      ? isLowBandwidth
        ? 'pending'
        : 'online'
      : overlay.connectionState === 'connected'
        ? 'pending'
        : overlay.connectionState === 'failed'
          ? 'offline'
          : 'pending';

  const protection = overlay.captureProtection;

  const shellRef = useRef<HTMLElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const tooltipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [activeTooltip, setActiveTooltip] = useState<ActiveHostTooltip | null>(
    null
  );
  const [tooltipLeftPx, setTooltipLeftPx] = useState<number>(8);

  const hideTooltip = useCallback(() => {
    if (tooltipTimerRef.current !== null) {
      clearTimeout(tooltipTimerRef.current);
      tooltipTimerRef.current = null;
    }
    setActiveTooltip(null);
  }, []);

  const scheduleTooltip = useCallback(
    (id: string, label: string, targetEl: HTMLElement | null) => {
      if (tooltipTimerRef.current !== null) {
        clearTimeout(tooltipTimerRef.current);
        tooltipTimerRef.current = null;
      }
      if (!targetEl || !shellRef.current) {
        setActiveTooltip(null);
        return;
      }
      const shellRect = shellRef.current.getBoundingClientRect();
      const targetRect = targetEl.getBoundingClientRect();
      const anchorCenterX =
        targetRect.left - shellRect.left + targetRect.width / 2;
      tooltipTimerRef.current = setTimeout(() => {
        tooltipTimerRef.current = null;
        setActiveTooltip({ id, label, anchorCenterX });
      }, HOST_TOOLTIP_DELAY_MS);
    },
    []
  );

  // Hide tooltip on window blur, visibility change, or popup/state transitions
  useEffect(() => {
    const onWindowBlur = () => hideTooltip();
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') hideTooltip();
    };
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('visibilitychange', onVisibility);
      hideTooltip();
    };
  }, [hideTooltip]);

  useEffect(() => {
    hideTooltip();
  }, [
    isScreenSharing,
    overlay.sourcePickerOpen,
    overlay.settingsOpen,
    overlay.chatOpen,
    hideTooltip,
  ]);

  // Clamp tooltip horizontally inside the capture-protected toolbar window so it never clips
  useLayoutEffect(() => {
    if (!activeTooltip || !shellRef.current || !tooltipRef.current) return;
    const shellWidth = shellRef.current.clientWidth;
    const tipWidth = tooltipRef.current.offsetWidth;
    const edgePad = 8;
    const rawLeft = activeTooltip.anchorCenterX - tipWidth / 2;
    const clamped = Math.max(
      edgePad,
      Math.min(rawLeft, Math.max(edgePad, shellWidth - tipWidth - edgePad))
    );
    setTooltipLeftPx(Math.round(clamped));
  }, [activeTooltip]);

  const micTooltipLabel =
    controls?.myMic.state === 'active'
      ? 'Mute Mic'
      : controls?.myMic.state === 'muted'
        ? 'Unmute Mic'
        : controls?.myMic.state === 'starting'
          ? 'Starting Mic…'
          : controls?.myMic.state === 'denied'
            ? 'My Mic (Denied)'
            : controls?.myMic.state === 'unavailable'
              ? hostMedia?.microphoneAudio.approved
                ? 'My Mic (Unavailable)'
                : 'My Mic (Not Approved)'
              : 'My Mic (Ready)';

  const deviceSoundTooltipLabel =
    controls?.deviceSound.state === 'active'
      ? 'Stop Device Sound'
      : controls?.deviceSound.state === 'starting'
        ? 'Starting Device Sound…'
        : controls?.deviceSound.state === 'denied'
          ? 'Device Sound (Denied)'
          : controls?.deviceSound.state === 'unavailable'
            ? hostMedia?.deviceAudio.approved
              ? 'Device Sound (Unavailable)'
              : 'Device Sound (Not Approved)'
            : 'Device Sound (Ready)';

  const viewerCount = overlay.viewers?.length ?? (overlay.sessionActive ? 1 : 0);
  const pendingJoinCount = overlay.pendingIncomingInviteCount ?? 0;
  const speakingCount = overlay.activeSpeakingViewerIds?.length ?? 0;
  const peerMicGranted = Boolean(overlay.peerMicAccessGranted);

  const peerMicTooltipLabel = peerMicGranted
    ? speakingCount > 0
      ? `Revoke All Viewer Mics (${speakingCount} speaking)`
      : 'Revoke All Viewer Mics (Access Granted)'
    : 'Allow All Viewer Mics';

  const shareTooltipLabel =
    controls?.myScreen.state === 'sharing'
      ? 'Stop Sharing'
      : controls?.myScreen.state === 'starting'
        ? 'Starting Share…'
        : controls?.myScreen.state === 'denied'
          ? 'Screen Sharing (Denied)'
          : controls?.myScreen.state === 'unavailable'
            ? hostMedia?.screenVideo.approved
              ? 'Screen Sharing (Unavailable)'
              : 'Screen Sharing (Not Approved)'
            : 'Start Sharing (Ready)';

  return (
    <main
      ref={shellRef}
      className="overlay-toolbar-shell host-ui-scope"
      data-testid="floating-viewer-panel"
      style={{
        backgroundColor: 'transparent',
        fontSize: `${overlay.appearance.barTextSizePx}px`,
      }}
    >
      <div
        className="overlay-toolbar-bar"
        data-testid="floating-panel-bar"
        onPointerLeave={hideTooltip}
        style={{
          backgroundColor: buildBackgroundRgba(
            themeState.mode,
            overlay.appearance.barBgOpacity
          ),
        }}
      >
        {(() => {
          const vStatus = protection.verificationStatus ?? (protection.enabled ? 'verified_on' : 'verified_off');
          const pillClass =
            vStatus === 'verified_on'
              ? 'hidden-status-pill hidden-on no-drag'
              : vStatus === 'verified_off'
                ? 'hidden-status-pill hidden-off no-drag'
                : 'hidden-status-pill hidden-error no-drag';
          const pillText =
            vStatus === 'verified_on'
              ? 'Hidden: ON'
              : vStatus === 'verified_off'
                ? 'Hidden: OFF'
                : 'Hidden: Error';
          return (
            <span
              role="status"
              aria-live="polite"
              data-testid="host-hidden-status-indicator"
              data-verification-status={vStatus}
              className={pillClass}
              aria-label={
                vStatus === 'unverified'
                  ? protection.error || 'Capture protection status unverified'
                  : pillText
              }
            >
              {pillText}
            </span>
          );
        })()}

        <span
          className="viewer-count-pill no-drag"
          data-testid="host-viewer-count-pill"
          aria-label={`${viewerCount} of ${MAX_SESSION_VIEWERS} viewers connected`}
        >
          {viewerCount}/{MAX_SESSION_VIEWERS}
        </span>

        {pendingJoinCount > 0 && (
          <button
            type="button"
            className="pending-join-badge no-drag"
            data-testid="host-pending-join-badge"
            aria-label={`${pendingJoinCount} incoming viewer request(s) — click to review`}
            onClick={() =>
              void window.elmDesktop.dispatchHostToolbarAction({
                type: 'focus-main',
              })
            }
          >
            +{pendingJoinCount}
          </button>
        )}

        <div
          className="floating-drag-handle host-os-drag-handle"
          data-testid="floating-panel-drag-handle"
          aria-label="Drag floating toolbar"
        >
          ⋮⋮
        </div>

        <span
          className={`presence-pill ${statusTone}`}
          data-testid="floating-transport-status"
        >
          {statusLabel}
        </span>

        <span className="floating-toolbar-divider" aria-hidden="true" />

        {/* My Mic (icon-only) */}
        <span
          className="host-tooltip-trigger no-drag"
          onPointerEnter={(e) =>
            scheduleTooltip('mic', micTooltipLabel, e.currentTarget)
          }
          onPointerLeave={hideTooltip}
          onPointerDown={hideTooltip}
        >
          <button
            type="button"
            data-testid="toolbar-my-mic-btn"
            data-state={controls?.myMic.state ?? 'approved'}
            className={
              controls?.myMic.state === 'active'
                ? 'toolbar-icon-btn host-icon-only-btn no-drag active'
                : controls?.myMic.state === 'muted'
                  ? 'toolbar-icon-btn host-icon-only-btn no-drag muted-state'
                  : `toolbar-icon-btn host-icon-only-btn no-drag state-${controls?.myMic.state ?? 'approved'}`
            }
            disabled={!controls || controls.myMic.disabled}
            aria-pressed={controls?.myMic.pressed ?? false}
            aria-label={controls?.myMic.title ?? 'My Microphone'}
            onFocus={(e) =>
              scheduleTooltip('mic', micTooltipLabel, e.currentTarget)
            }
            onBlur={hideTooltip}
            onClick={() => {
              hideTooltip();
              void window.elmDesktop.dispatchHostToolbarAction({
                type: 'toggle-mic',
              });
            }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              {controls?.myMic.state === 'active' ? (
                <>
                  <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                  <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                  <line x1="12" y1="19" x2="12" y2="22" />
                </>
              ) : (
                <>
                  <line x1="2" y1="2" x2="22" y2="22" />
                  <path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2" />
                  <path d="M5 10v2a7 7 0 0 0 12 5" />
                  <path d="M15 9.34V5a3 3 0 0 0-5.68-1.33" />
                  <path d="M9 9v3a3 3 0 0 0 5.12 2.12" />
                  <line x1="12" y1="19" x2="12" y2="22" />
                </>
              )}
            </svg>
          </button>
        </span>

        {/* Device Sound (icon-only) */}
        <span
          className="host-tooltip-trigger no-drag"
          onPointerEnter={(e) =>
            scheduleTooltip(
              'device-sound',
              deviceSoundTooltipLabel,
              e.currentTarget
            )
          }
          onPointerLeave={hideTooltip}
          onPointerDown={hideTooltip}
        >
          <button
            type="button"
            data-testid="toolbar-device-sound-btn"
            data-state={controls?.deviceSound.state ?? 'approved'}
            className={
              controls?.deviceSound.state === 'active'
                ? 'toolbar-icon-btn host-icon-only-btn no-drag active'
                : `toolbar-icon-btn host-icon-only-btn no-drag state-${controls?.deviceSound.state ?? 'approved'}`
            }
            disabled={!controls || controls.deviceSound.disabled}
            aria-pressed={controls?.deviceSound.pressed ?? false}
            aria-label={controls?.deviceSound.title ?? 'Device Sound'}
            onFocus={(e) =>
              scheduleTooltip(
                'device-sound',
                deviceSoundTooltipLabel,
                e.currentTarget
              )
            }
            onBlur={hideTooltip}
            onClick={() => {
              hideTooltip();
              void window.elmDesktop.dispatchHostToolbarAction({
                type: 'toggle-device-sound',
              });
            }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              {controls?.deviceSound.state === 'active' ? (
                <>
                  <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                  <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                  <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
                </>
              ) : (
                <>
                  <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                  <line x1="22" y1="9" x2="16" y2="15" />
                  <line x1="16" y1="9" x2="22" y2="15" />
                </>
              )}
            </svg>
          </button>
        </span>

        {/* Peer / Viewer Mic (global Host toggle: grants access to ALL viewers / revokes from ALL viewers) */}
        <span
          className="host-tooltip-trigger no-drag"
          onPointerEnter={(e) =>
            scheduleTooltip('peer-mic', peerMicTooltipLabel, e.currentTarget)
          }
          onPointerLeave={hideTooltip}
          onPointerDown={hideTooltip}
        >
          <button
            type="button"
            data-testid="toolbar-peer-mic-btn"
            data-state={peerMicGranted ? 'active' : 'stopped'}
            className={
              peerMicGranted
                ? 'toolbar-icon-btn host-icon-only-btn no-drag active'
                : 'toolbar-icon-btn host-icon-only-btn no-drag'
            }
            disabled={!controls}
            aria-pressed={peerMicGranted}
            aria-label={peerMicTooltipLabel}
            onFocus={(e) =>
              scheduleTooltip('peer-mic', peerMicTooltipLabel, e.currentTarget)
            }
            onBlur={hideTooltip}
            onClick={() => {
              hideTooltip();
              void window.elmDesktop.dispatchHostToolbarAction({
                type: 'toggle-peer-mic',
              });
            }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              {peerMicGranted ? (
                <>
                  <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
                  <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                  <line x1="12" y1="19" x2="12" y2="23" />
                  <line x1="8" y1="23" x2="16" y2="23" />
                </>
              ) : (
                <>
                  <line x1="2" y1="2" x2="22" y2="22" />
                  <path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2" />
                  <path d="M5 10v2a7 7 0 0 0 12 5" />
                  <path d="M15 9.34V5a3 3 0 0 0-5.68-1.33" />
                  <path d="M9 9v3a3 3 0 0 0 5.12 2.12" />
                  <line x1="12" y1="19" x2="12" y2="22" />
                </>
              )}
            </svg>
          </button>
        </span>

        {/* My Screen — Start / Stop Sharing (icon-only, distinct icons) */}
        <span
          className="host-tooltip-trigger no-drag"
          onPointerEnter={(e) =>
            scheduleTooltip('share', shareTooltipLabel, e.currentTarget)
          }
          onPointerLeave={hideTooltip}
          onPointerDown={hideTooltip}
        >
          {controls?.myScreen.state === 'sharing' ? (
            <button
              type="button"
              data-testid="host-stop-sharing-button"
              className="toolbar-icon-btn host-icon-only-btn no-drag active"
              aria-label="Stop Sharing"
              aria-pressed={true}
              onFocus={(e) =>
                scheduleTooltip('share', shareTooltipLabel, e.currentTarget)
              }
              onBlur={hideTooltip}
              onClick={() => {
                hideTooltip();
                void window.elmDesktop.dispatchHostToolbarAction({
                  type: 'stop-screen',
                });
              }}
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="2" y="3" width="20" height="14" rx="2" />
                <rect x="9" y="7" width="6" height="6" fill="currentColor" />
                <line x1="8" y1="21" x2="16" y2="21" />
                <line x1="12" y1="17" x2="12" y2="21" />
              </svg>
            </button>
          ) : (
            <button
              type="button"
              data-testid="host-start-sharing-button"
              data-state={controls?.myScreen.state ?? 'approved'}
              className={`primary-btn host-icon-only-btn no-drag state-${controls?.myScreen.state ?? 'approved'}`}
              disabled={!controls || controls.myScreen.disabled}
              aria-label={
                controls?.myScreen.state === 'starting'
                  ? 'Starting screen share'
                  : 'Start Sharing'
              }
              aria-pressed={false}
              onFocus={(e) =>
                scheduleTooltip('share', shareTooltipLabel, e.currentTarget)
              }
              onBlur={hideTooltip}
              onClick={() => {
                hideTooltip();
                void window.elmDesktop.dispatchHostToolbarAction({
                  type: 'start-screen',
                });
              }}
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="2" y="3" width="20" height="14" rx="2" />
                <polygon points="10 7 16 10 10 13 10 7" fill="currentColor" />
                <line x1="8" y1="21" x2="16" y2="21" />
                <line x1="12" y1="17" x2="12" y2="21" />
              </svg>
            </button>
          )}
        </span>

        {/* Source Picker (icon-only) */}
        <span
          className="host-tooltip-trigger no-drag"
          onPointerEnter={(e) =>
            scheduleTooltip('source', 'Select Source', e.currentTarget)
          }
          onPointerLeave={hideTooltip}
          onPointerDown={hideTooltip}
        >
          <button
            type="button"
            data-testid="host-source-picker-toggle"
            className={
              overlay.sourcePickerOpen
                ? 'toolbar-icon-btn host-icon-only-btn no-drag active'
                : 'toolbar-icon-btn host-icon-only-btn no-drag'
            }
            disabled={!controls || controls.sourcePicker.disabled}
            aria-expanded={overlay.sourcePickerOpen}
            aria-label="Select window or display source"
            onFocus={(e) =>
              scheduleTooltip('source', 'Select Source', e.currentTarget)
            }
            onBlur={hideTooltip}
            onClick={() => {
              hideTooltip();
              void window.elmDesktop.toggleHostSourcePickerPopup();
            }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="3" y="4" width="14" height="11" rx="2" />
              <path d="M7 19h12a2 2 0 0 0 2-2V9" />
            </svg>
          </button>
        </span>

        {/* Chat Popup (icon-only) */}
        <span
          className="host-tooltip-trigger no-drag"
          onPointerEnter={(e) =>
            scheduleTooltip('chat', 'Private Chat', e.currentTarget)
          }
          onPointerLeave={hideTooltip}
          onPointerDown={hideTooltip}
        >
          <button
            type="button"
            data-testid="floating-chat-toggle"
            className={
              overlay.chatOpen
                ? 'toolbar-icon-btn host-icon-only-btn no-drag active'
                : 'toolbar-icon-btn host-icon-only-btn no-drag'
            }
            aria-pressed={overlay.chatOpen}
            aria-label="Toggle private Chat popup"
            onFocus={(e) =>
              scheduleTooltip('chat', 'Private Chat', e.currentTarget)
            }
            onBlur={hideTooltip}
            onClick={() => {
              hideTooltip();
              if (overlay.chatOpen) {
                void window.elmDesktop.closeSeparateChatWindow();
              } else {
                void window.elmDesktop.openSeparateChatWindow();
              }
            }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
            {overlay.hasUnreadChat && (
              <span
                className="chat-unread-dot"
                data-testid="chat-unread-dot"
                aria-hidden="true"
              />
            )}
          </button>
        </span>

        {/* Script Viewer Popup (icon-only) */}
        <span
          className="host-tooltip-trigger no-drag"
          onPointerEnter={(e) =>
            scheduleTooltip('script', 'Script Viewer', e.currentTarget)
          }
          onPointerLeave={hideTooltip}
          onPointerDown={hideTooltip}
        >
          <button
            type="button"
            data-testid="floating-script-toggle"
            className={
              overlay.scriptOpen
                ? 'toolbar-icon-btn host-icon-only-btn no-drag active'
                : 'toolbar-icon-btn host-icon-only-btn no-drag'
            }
            aria-expanded={Boolean(overlay.scriptOpen)}
            aria-label="Script viewer"
            onFocus={(e) =>
              scheduleTooltip('script', 'Script Viewer', e.currentTarget)
            }
            onBlur={hideTooltip}
            onClick={() => {
              hideTooltip();
              void window.elmDesktop.toggleScriptWindow();
            }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="16" y1="13" x2="8" y2="13" />
              <line x1="16" y1="17" x2="8" y2="17" />
              <line x1="10" y1="9" x2="8" y2="9" />
            </svg>
          </button>
        </span>

        {/* Settings Popup (icon-only) */}
        <span
          className="host-tooltip-trigger no-drag"
          onPointerEnter={(e) =>
            scheduleTooltip('settings', 'Appearance Settings', e.currentTarget)
          }
          onPointerLeave={hideTooltip}
          onPointerDown={hideTooltip}
        >
          <button
            type="button"
            data-testid="floating-settings-toggle"
            className={
              overlay.settingsOpen
                ? 'toolbar-icon-btn host-icon-only-btn no-drag active'
                : 'toolbar-icon-btn host-icon-only-btn no-drag'
            }
            aria-expanded={overlay.settingsOpen}
            aria-label="Appearance settings"
            onFocus={(e) =>
              scheduleTooltip(
                'settings',
                'Appearance Settings',
                e.currentTarget
              )
            }
            onBlur={hideTooltip}
            onClick={() => {
              hideTooltip();
              void window.elmDesktop.toggleHostSettingsPopup();
            }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </button>
        </span>

        <span className="floating-toolbar-divider" aria-hidden="true" />

        {/* Restore / Show Main Window (icon-only) */}
        <span
          className="host-tooltip-trigger no-drag"
          onPointerEnter={(e) =>
            scheduleTooltip('restore-main', 'Show Main Window', e.currentTarget)
          }
          onPointerLeave={hideTooltip}
          onPointerDown={hideTooltip}
        >
          <button
            type="button"
            data-testid="floating-restore-main-window"
            className="toolbar-icon-btn host-icon-only-btn no-drag"
            aria-label="Show main window"
            onFocus={(e) =>
              scheduleTooltip(
                'restore-main',
                'Show Main Window',
                e.currentTarget
              )
            }
            onBlur={hideTooltip}
            onClick={() => {
              hideTooltip();
              void window.elmDesktop.restoreAndFocusMainWindow();
            }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <line x1="3" y1="9" x2="21" y2="9" />
            </svg>
          </button>
        </span>

        {/* End Session (icon-only) */}
        <span
          className="host-tooltip-trigger no-drag"
          onPointerEnter={(e) =>
            scheduleTooltip('end-session', 'End Session', e.currentTarget)
          }
          onPointerLeave={hideTooltip}
          onPointerDown={hideTooltip}
        >
          <button
            type="button"
            data-testid="floating-end-session"
            className="danger-btn host-icon-only-btn no-drag"
            aria-label="End Session"
            onFocus={(e) =>
              scheduleTooltip('end-session', 'End Session', e.currentTarget)
            }
            onBlur={hideTooltip}
            onClick={() => {
              hideTooltip();
              void window.elmDesktop.dispatchHostToolbarAction({
                type: 'end-session',
              });
            }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </span>
      </div>

      {activeTooltip && (
        <div
          ref={tooltipRef}
          role="tooltip"
          data-testid="host-toolbar-tooltip"
          data-tooltip-id={activeTooltip.id}
          className="host-toolbar-tooltip"
          style={{ left: `${tooltipLeftPx}px` }}
        >
          {activeTooltip.label}
        </div>
      )}
    </main>
  );
}

export function HostSourcePickerPopup(props: {
  overlay: HostOverlayUiState;
  themeState: ThemeStateSnapshot;
}): React.ReactElement {
  const { overlay, themeState } = props;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        void window.elmDesktop.toggleHostSourcePickerPopup(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const displays = overlay.shareableSources.filter(
    (s) => s.surfaceType === 'display'
  );
  const windows = overlay.shareableSources.filter(
    (s) => s.surfaceType === 'window'
  );

  const renderGroup = (
    title: string,
    items: typeof overlay.shareableSources
  ) => {
    if (items.length === 0) return null;
    return (
      <div className="host-source-group">
        <div className="host-source-group-label muted">{title}</div>
        {items.map((src) => (
          <button
            key={src.id}
            type="button"
            data-source-id={src.id}
            className={
              src.id === overlay.selectedSourceId
                ? 'host-source-option active'
                : 'host-source-option'
            }
            onClick={() => {
              void window.elmDesktop.dispatchHostToolbarAction({
                type: 'select-source',
                sourceId: src.id,
              });
              void window.elmDesktop.toggleHostSourcePickerPopup(false);
            }}
          >
            <span className="host-source-badge">
              {src.surfaceType === 'display' ? 'DISPLAY' : 'WINDOW'}
            </span>
            <span className="host-source-name">{src.name}</span>
          </button>
        ))}
      </div>
    );
  };

  return (
    <main
      className="overlay-popup-shell host-ui-scope"
      data-testid="host-source-popover"
      role="dialog"
      aria-label="Select display or window to share"
      style={{
        backgroundColor: buildBackgroundRgba(
          themeState.mode,
          overlay.appearance.barBgOpacity
        ),
      }}
    >
      <div className="host-source-popover-header">
        <strong>Select Display / Window</strong>
        <button
          type="button"
          data-testid="host-refresh-sources-button"
          className="small-secondary-btn"
          onClick={() =>
            void window.elmDesktop.dispatchHostToolbarAction({
              type: 'refresh-sources',
            })
          }
        >
          Refresh
        </button>
      </div>
      <div className="host-source-popover-list">
        {overlay.shareableSources.length === 0 ? (
          <div className="muted" style={{ padding: '12px' }}>
            No screens or windows found. Click Refresh.
          </div>
        ) : (
          <>
            {renderGroup('Displays', displays)}
            {renderGroup('Windows', windows)}
          </>
        )}
      </div>
    </main>
  );
}

export function HostSettingsPopup(props: {
  overlay: HostOverlayUiState;
  themeState: ThemeStateSnapshot;
  onToggleTheme: () => void;
}): React.ReactElement {
  const { overlay, themeState, onToggleTheme } = props;
  const appearance = overlay.appearance;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        void window.elmDesktop.toggleHostSettingsPopup(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const updateAppearance = (patch: Partial<FloatingPanelAppearance>) => {
    const next = sanitizeFloatingPanelAppearance({ ...appearance, ...patch });
    void window.elmDesktop.setFloatingAppearance(next);
  };

  return (
    <main
      className="overlay-popup-shell floating-settings-sidebar host-ui-scope"
      data-testid="floating-settings-sidebar"
      role="dialog"
      aria-label="Host appearance settings"
      style={{
        backgroundColor: buildBackgroundRgba(
          themeState.mode,
          appearance.barBgOpacity
        ),
      }}
    >
      <div className="host-source-popover-header">
        <strong>Appearance Settings</strong>
        <button
          type="button"
          className="small-secondary-btn"
          aria-label="Close settings"
          onClick={() => void window.elmDesktop.toggleHostSettingsPopup(false)}
        >
          ×
        </button>
      </div>

      <div className="sidebar-section">
        <div className="sidebar-section-title">Visibility</div>
        <div className="sidebar-row">
          <span>Hide Elm-AnyDesk UI</span>
          <button
            type="button"
            data-testid="host-visibility-toggle"
            aria-pressed={overlay.captureProtection.enabled}
            aria-label={`Hide Elm-AnyDesk UI: ${
              overlay.captureProtection.enabled ? 'ON' : 'OFF'
            }`}
            className={`visibility-toggle-btn ${
              overlay.captureProtection.enabled ? 'is-on' : 'is-off'
            }`}
            onClick={() =>
              void window.elmDesktop.setCaptureProtectionTestEnabled(
                !overlay.captureProtection.enabled
              )
            }
          >
            {overlay.captureProtection.enabled ? 'ON' : 'OFF'}
          </button>
        </div>
        <p className="muted visibility-helper-note">
          Controls main window &amp; toolbar only. Private Chat stays hidden. Resets to ON on restart or new session.
        </p>
        {overlay.captureProtection.verificationStatus === 'unverified' && (
          <p className="visibility-error-note" role="alert" data-testid="host-visibility-error">
            {overlay.captureProtection.error || 'Could not verify capture protection status.'}
          </p>
        )}
      </div>

      <div className="sidebar-section">
        <div className="sidebar-row">
          <span>Theme</span>
          <OverlayThemeToggleButton
            themeState={themeState}
            onToggle={onToggleTheme}
          />
        </div>

        <label className="sidebar-slider">
          <span>Toolbar Opacity: {Math.round(appearance.barBgOpacity * 100)}%</span>
          <input
            type="range"
            data-testid="settings-toolbar-opacity-slider"
            min={0.35}
            max={1}
            step={0.05}
            value={appearance.barBgOpacity}
            onChange={(e) =>
              updateAppearance({ barBgOpacity: Number(e.target.value) })
            }
          />
        </label>

        <label className="sidebar-slider">
          <span>Chat Opacity: {Math.round(appearance.chatBgOpacity * 100)}%</span>
          <input
            type="range"
            data-testid="settings-chat-opacity-slider"
            min={0.35}
            max={1}
            step={0.05}
            value={appearance.chatBgOpacity}
            onChange={(e) =>
              updateAppearance({ chatBgOpacity: Number(e.target.value) })
            }
          />
        </label>

        <label className="sidebar-slider">
          <span>Script Opacity: {Math.round(appearance.scriptBgOpacity * 100)}%</span>
          <input
            type="range"
            data-testid="settings-script-opacity-slider"
            min={0.35}
            max={1}
            step={0.05}
            value={appearance.scriptBgOpacity}
            onChange={(e) =>
              updateAppearance({ scriptBgOpacity: Number(e.target.value) })
            }
          />
        </label>

        <label className="sidebar-slider">
          <span>Script Text Size: {appearance.scriptTextSizePx}px</span>
          <input
            type="range"
            data-testid="settings-script-text-size-slider"
            min={12}
            max={48}
            step={1}
            value={appearance.scriptTextSizePx}
            onChange={(e) =>
              updateAppearance({ scriptTextSizePx: Number(e.target.value) })
            }
          />
        </label>
      </div>

      <div className="sidebar-section">
        <button
          type="button"
          className="small-secondary-btn"
          onClick={() => void window.elmDesktop.restoreAndFocusMainWindow()}
        >
          Show Main Elm-AnyDesk Window
        </button>
      </div>
    </main>
  );
}

export function PrivateChatPopupWindow(props: {
  volatileState: VolatileSessionUiState | null;
  appearance: FloatingPanelAppearance;
  themeState: ThemeStateSnapshot;
  onToggleTheme: () => void;
}): React.ReactElement {
  const { volatileState, appearance, themeState, onToggleTheme } = props;
  const activeSession = volatileState?.session ?? null;
  const currentAccount = volatileState?.currentAccount ?? null;
  const messages = volatileState?.messages ?? [];
  const imageAttachments = volatileState?.imageAttachmentsByMessageId ?? {};
  const messageStatuses = volatileState?.messageStatusesById ?? {};

  const [chatInputText, setChatInputText] = useState('');
  const [chatAttachmentError, setChatAttachmentError] = useState<string | null>(
    null
  );
  const [pendingImageDataUrl, setPendingImageDataUrl] = useState<string | null>(
    null
  );
  const [pendingImageName, setPendingImageName] = useState<string | null>(null);
  const [pendingImageMimeType, setPendingImageMimeType] = useState<
    string | null
  >(null);
  const [pendingImageByteLength, setPendingImageByteLength] = useState(0);
  const [isPopupVisible, setIsPopupVisible] = useState<boolean>(
    () => typeof document === 'undefined' || document.visibilityState === 'visible'
  );
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const chatTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const messagesScrollRef = useRef<HTMLDivElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = chatTextareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const { heightPx, overflowY } = computeChatTextareaHeightPx(el.scrollHeight);
    el.style.height = `${heightPx}px`;
    el.style.overflowY = overflowY;
  }, [chatInputText]);

  useEffect(() => {
    const onVisChange = () => {
      setIsPopupVisible(document.visibilityState === 'visible');
    };
    document.addEventListener('visibilitychange', onVisChange);
    window.addEventListener('focus', onVisChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisChange);
      window.removeEventListener('focus', onVisChange);
    };
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  useEffect(() => {
    if (!activeSession || !isPopupVisible) return;
    const container = messagesScrollRef.current;
    if (!container) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const visibleIds: string[] = [];
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const id = (entry.target as HTMLElement).dataset.messageId;
            if (id) visibleIds.push(id);
          }
        }
        if (visibleIds.length > 0 && document.visibilityState === 'visible') {
          void window.elmDesktop.markChatMessagesSeen(visibleIds);
        }
      },
      { root: container, threshold: 0.25 }
    );

    const nodes = container.querySelectorAll('[data-message-id][data-incoming="true"]');
    nodes.forEach((n) => observer.observe(n));
    return () => observer.disconnect();
  }, [activeSession?.sessionId, isPopupVisible, messages.length]);

  const chatStatus = getChatStatusDisplay({
    dataChannelState: volatileState?.dataChannelState ?? 'closed',
  });

  const stageImageFile = (file: File, displayNameOverride?: string) => {
    setChatAttachmentError(null);
    const normalizedMime = file.type.trim().toLowerCase();
    if (
      !(SUPPORTED_CHAT_IMAGE_MIME_TYPES as readonly string[]).includes(
        normalizedMime
      )
    ) {
      setChatAttachmentError(
        `Unsupported image type "${file.type || 'unknown'}". Supported: PNG, JPEG, WEBP, GIF.`
      );
      return;
    }
    if (file.size <= 0 || file.size > MAX_CHAT_IMAGE_BYTES) {
      setChatAttachmentError(
        `Image must be between 1 byte and ${Math.round(
          MAX_CHAT_IMAGE_BYTES / (1024 * 1024)
        )} MB.`
      );
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') return;
      const validation = validateChatImageAttachment({
        mimeType: normalizedMime,
        byteLength: file.size,
        dataUrl: reader.result,
      });
      if (!validation.ok) {
        setChatAttachmentError(validation.error);
        return;
      }
      setPendingImageDataUrl(reader.result);
      setPendingImageName(displayNameOverride || file.name || 'pasted-image.png');
      setPendingImageMimeType(normalizedMime);
      setPendingImageByteLength(file.size);
    };
    reader.readAsDataURL(file);
  };

  const handleAttachImage = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    stageImageFile(file);
  };

  const handleChatPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const extracted = extractClipboardImageFromPaste<File>(e.clipboardData);
    if (extracted.kind === 'unsupported_image') {
      e.preventDefault();
      setChatAttachmentError(
        `Unsupported image type "${extracted.mimeType}". Supported: PNG, JPEG, WEBP, GIF.`
      );
      return;
    }
    if (extracted.kind === 'image') {
      e.preventDefault();
      stageImageFile(extracted.file, extracted.suggestedName);
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    setChatAttachmentError(null);
    const rawText = prepareChatMessageForSend(chatInputText);
    if (!rawText && !pendingImageDataUrl) return;
    const text =
      rawText ?? `[In-memory image: ${pendingImageName ?? 'image'}]`;

    await window.elmDesktop.sendChatFromChatWindow({
      text,
      imageDataUrl: pendingImageDataUrl ?? undefined,
      imageMimeType: pendingImageMimeType ?? undefined,
      imageName: pendingImageName ?? undefined,
      imageByteLength: pendingImageByteLength || undefined,
    });

    setChatInputText('');
    setPendingImageDataUrl(null);
    setPendingImageName(null);
    setPendingImageMimeType(null);
    setPendingImageByteLength(0);
  };

  return (
    <main
      className="chat-popup-shell host-ui-scope"
      data-testid="floating-panel-chat"
      style={{
        backgroundColor: buildBackgroundRgba(
          themeState.mode,
          appearance.chatBgOpacity
        ),
        fontSize: `${appearance.chatTextSizePx}px`,
      }}
    >
      <header className="chat-popup-header host-os-drag-handle">
        <div className="chat-popup-title">
          <strong>
            {activeSession && getSessionViewers(activeSession).length >= 2
              ? `Group Chat (${getSessionViewers(activeSession).length + 1})`
              : 'Private Chat'}
          </strong>
          <span
            className="muted"
            data-testid="floating-chat-status"
            style={{ fontSize: '0.75rem' }}
          >
            {chatStatus.label}
          </span>
        </div>
        {activeSession && (
          <div className="group-chat-legend no-drag" aria-label="Participants">
            <span
              className="group-chat-chip"
              aria-label={`Host: ${activeSession.hostDisplayName}`}
            >
              <span
                className="chat-sender-dot"
                style={{
                  backgroundColor: getChatBubbleColors(themeState.mode, 0).dot,
                }}
              />
            </span>
            {getSessionViewers(activeSession).map((v) => (
              <span
                key={v.accountId}
                className="group-chat-chip"
                aria-label={`Viewer: ${v.displayName}`}
              >
                <span
                  className="chat-sender-dot"
                  style={{
                    backgroundColor: getChatBubbleColors(
                      themeState.mode,
                      v.colorSlot
                    ).dot,
                  }}
                />
              </span>
            ))}
          </div>
        )}
        <div className="actions-row no-drag">
          <OverlayThemeToggleButton
            themeState={themeState}
            onToggle={onToggleTheme}
          />
          <button
            type="button"
            data-testid="chat-popup-close-button"
            className="small-secondary-btn no-drag"
            aria-label="Close Chat"
            onClick={() => void window.elmDesktop.closeSeparateChatWindow()}
          >
            ×
          </button>
        </div>
      </header>

      {!activeSession ? (
        <div className="chat-popup-empty muted">
          No active session. Temporary messages and images are cleared on
          disconnect.
        </div>
      ) : (
        <>
          <div
            className="floating-chat-messages chat-popup-messages"
            ref={messagesScrollRef}
          >
            {messages.length === 0 ? (
              <div className="muted">
                In-memory session chat over WebRTC DataChannel. Cleared when the
                session ends.
              </div>
            ) : (
              messages.map((m) => {
                const imgUrl = imageAttachments[m.messageId];
                const isMine = m.senderAccountId === currentAccount?.accountId;
                const status = isMine
                  ? messageStatuses[m.messageId] ?? 'sent'
                  : null;
                const colorSlot = resolveChatBubbleColorSlot({
                  explicitSlot: m.senderColorSlot,
                  senderAccountId: m.senderAccountId,
                  session: activeSession,
                });
                const bubbleColors = getChatBubbleColors(
                  themeState.mode,
                  colorSlot
                );
                const bubbleStyle = {
                  '--chat-bubble-bg': bubbleColors.bg,
                  '--chat-bubble-border': bubbleColors.border,
                  '--chat-bubble-text': bubbleColors.text,
                  '--chat-bubble-accent': bubbleColors.senderAccent,
                } as React.CSSProperties;
                return (
                  <div
                    key={m.messageId}
                    data-message-id={m.messageId}
                    data-incoming={isMine ? 'false' : 'true'}
                    data-sender-color={String(colorSlot)}
                    style={bubbleStyle}
                    className={`chat-bubble chat-color-coded ${
                      isMine ? 'chat-mine' : 'chat-theirs'
                    }`}
                  >
                    <div className="chat-meta">
                      <span
                        className="chat-sender-dot"
                        style={{ backgroundColor: bubbleColors.dot }}
                        aria-hidden="true"
                      />
                      <strong style={{ color: bubbleColors.senderAccent }}>
                        {isMine ? 'You' : m.senderDisplayName}
                      </strong>
                    </div>
                    {m.text && <div className="chat-text">{m.text}</div>}
                    {imgUrl && (
                      <img
                        src={imgUrl}
                        alt="In-memory shared attachment"
                        className="in-memory-image-preview"
                      />
                    )}
                    <div className="chat-bubble-footer">
                      <span className="chat-timestamp">
                        {new Date(m.sentAt).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                      {status && (
                        <span
                          className={`chat-status-ticks ${status}`}
                          data-testid={`chat-status-${m.messageId}`}
                          data-status={status}
                          aria-label={`Message status: ${status}`}
                        >
                          {status === 'sent' ? '✓' : '✓✓'}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })
            )}
            <div ref={messagesEndRef} />
          </div>

          {chatAttachmentError && (
            <div className="chat-error-banner" role="alert">
              {chatAttachmentError}
            </div>
          )}

          {pendingImageDataUrl && (
            <div className="pending-image-bar">
              <img
                src={pendingImageDataUrl}
                alt={pendingImageName ?? 'Pending attachment'}
                className="in-memory-image-thumb"
              />
              <span className="muted">
                {pendingImageName ?? 'Attached image'} (in memory)
              </span>
              <button
                type="button"
                className="small-secondary-btn"
                onClick={() => {
                  setPendingImageDataUrl(null);
                  setPendingImageName(null);
                  setPendingImageMimeType(null);
                  setPendingImageByteLength(0);
                  setChatAttachmentError(null);
                }}
              >
                Remove
              </button>
            </div>
          )}

          <form className="chat-input-row" onSubmit={handleSend}>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              style={{ display: 'none' }}
              onChange={handleAttachImage}
            />
            <button
              type="button"
              className="small-secondary-btn"
              aria-label="Attach image"
              onClick={() => fileInputRef.current?.click()}
            >
              Attach Image
            </button>
            <textarea
              ref={chatTextareaRef}
              rows={1}
              className="code-input chat-text-input"
              placeholder="Type a private message..."
              value={chatInputText}
              onChange={(e) => setChatInputText(e.target.value)}
              onPaste={handleChatPaste}
              onKeyDown={(e) => {
                if (
                  shouldSubmitChatComposerKeyDown({
                    key: e.key,
                    shiftKey: e.shiftKey,
                    isComposing: e.nativeEvent.isComposing,
                    ctrlKey: e.ctrlKey,
                    altKey: e.altKey,
                    metaKey: e.metaKey,
                  })
                ) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <button type="submit" className="primary-btn">
              Send
            </button>
          </form>
        </>
      )}
    </main>
  );
}
