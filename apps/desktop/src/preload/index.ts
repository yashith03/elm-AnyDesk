import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  CoordinatorServerEvent,
  HostMediaSelection,
  InviteIntent,
  MediaSourceKind,
  SessionTerminationReason,
  WebRtcSignalEnvelope,
  WebRtcSignalPayload,
} from '@elm/protocol';
import type {
  DesktopRuntimeMetadata,
  ElmDesktopBridge,
  HostOverlayUiState,
  HostToolbarActionPayload,
  PresenceRuntimeStatus,
  ShareableSourceDescriptor,
  TaskbarDwmTelemetry,
  VolatileSessionUiState,
  WasapiAudioChunkPayload,
  WasapiEndpointProbeResult,
} from '../shared/bridge';
import type { CaptureProtectionState } from '../shared/capture-protection';
import type { FloatingPanelAppearance } from '../shared/floating-panel';
import type { ScriptsCollectionState } from '../shared/scripts';
import type { ThemeMode, ThemeStateSnapshot } from '../shared/theme';

const bridge: ElmDesktopBridge = Object.freeze({
  getRuntimeMetadata: (): Promise<DesktopRuntimeMetadata> =>
    ipcRenderer.invoke('elm:get-runtime-metadata'),
  openSeparateChatWindow: () =>
    ipcRenderer.invoke('elm:open-separate-chat-window'),
  openPresentationView: () =>
    ipcRenderer.invoke('elm:open-presentation-view'),
  copyTextToClipboard: (text: string): Promise<{ copied: boolean }> =>
    ipcRenderer.invoke('elm:copy-text-to-clipboard', text),

  // Device Setup & Anonymous Registration (On-device profile, zero login)
  getDeviceSetupState: () => ipcRenderer.invoke('elm:device-get-setup-state'),
  saveLocalProfile: (input: {
    name: string;
    email?: string;
    phone?: string;
    shareEmailWithPeers?: boolean;
    sharePhoneWithPeers?: boolean;
  }) => ipcRenderer.invoke('elm:device-save-local-profile', input),
  retryDeviceRegistration: () =>
    ipcRenderer.invoke('elm:device-retry-registration'),

  // Phase 2: Authentication, Friend Codes, Presence & Invites
  getStoredAuthSession: () => ipcRenderer.invoke('elm:auth-get-stored-session'),
  updateLocalDisplayName: (displayName: string) =>
    ipcRenderer.invoke('elm:update-local-display-name', displayName),
  startBrowserOAuthSignIn: () =>
    ipcRenderer.invoke('elm:auth-start-browser-oauth'),
  signInWithTestDouble: (personaKey: string) =>
    ipcRenderer.invoke('elm:auth-signin-test-double', personaKey),
  switchActivePersona: (personaKey: string) =>
    ipcRenderer.invoke('elm:auth-switch-persona', personaKey),
  signOut: () => ipcRenderer.invoke('elm:auth-sign-out'),
  getPresenceSnapshot: () => ipcRenderer.invoke('elm:presence-get-snapshot'),
  getPresenceRuntimeStatus: (): Promise<PresenceRuntimeStatus> =>
    ipcRenderer.invoke('elm:presence-get-runtime-status'),
  triggerPresenceReconnect: (): Promise<PresenceRuntimeStatus> =>
    ipcRenderer.invoke('elm:presence-trigger-reconnect'),
  onPresenceStatusUpdated: (
    listener: (status: PresenceRuntimeStatus) => void
  ): (() => void) => {
    const wrapped = (
      _event: IpcRendererEvent,
      status: PresenceRuntimeStatus
    ) => {
      listener(status);
    };
    ipcRenderer.on('elm:presence-status-updated', wrapped);
    return () => {
      ipcRenderer.removeListener('elm:presence-status-updated', wrapped);
    };
  },
  setPresenceOnline: (
    online: boolean,
    options?: {
      personaKey?: string;
      reason?: SessionTerminationReason;
      subReason?: string;
    }
  ) => ipcRenderer.invoke('elm:presence-set-online', online, options),
  sendFriendCodeInvite: (
    input:
      | string
      | {
          friendCode: string;
          intent?: InviteIntent;
          hostMediaSelection?: HostMediaSelection;
        }
  ) => ipcRenderer.invoke('elm:invites-send', input),
  cancelOutgoingInvite: (inviteId: string) =>
    ipcRenderer.invoke('elm:invites-cancel', inviteId),
  lookupDevicePresence: (friendCodes: string[]) =>
    ipcRenderer.invoke('elm:presence-lookup', friendCodes),
  getRecentPeers: () => ipcRenderer.invoke('elm:recent-peers-get'),
  recordConnectedPeer: (params: {
    friendCode: string;
    defaultAlias?: string;
    connectedAt?: string;
  }) => ipcRenderer.invoke('elm:recent-peers-record', params),
  updateRecentPeerContact: (params: {
    friendCode: string;
    peerName?: string;
    email?: string;
    phone?: string;
    connectedAt?: string;
  }) => ipcRenderer.invoke('elm:recent-peers-update-contact', params),
  toggleFavoritePeer: (friendCode: string) =>
    ipcRenderer.invoke('elm:recent-peers-toggle-favorite', friendCode),
  renameRecentPeer: (params: { friendCode: string; alias: string }) =>
    ipcRenderer.invoke('elm:recent-peers-rename', params),
  removeRecentPeer: (friendCode: string) =>
    ipcRenderer.invoke('elm:recent-peers-remove', friendCode),
  respondToInvite: (params: {
    inviteId: string;
    action: 'accept' | 'decline';
    mediaSelection?: HostMediaSelection;
  }) => ipcRenderer.invoke('elm:invites-respond', params),
  disconnectActiveSession: (
    sessionIdOrOptions?:
      | string
      | {
          sessionId?: string;
          reason?: SessionTerminationReason;
          subReason?: string;
          callerAccountId?: string;
          detectionTimeMs?: number;
        }
  ) => ipcRenderer.invoke('elm:sessions-disconnect', sessionIdOrOptions),
  recordSessionHeartbeat: (params: {
    sessionId: string;
    callerAccountId?: string;
    timestampMs?: number;
  }) => ipcRenderer.invoke('elm:sessions-heartbeat', params),
  checkSessionLiveness: (params: {
    sessionId: string;
    callerAccountId?: string;
    nowMs?: number;
    livenessTimeoutMs?: number;
  }) => ipcRenderer.invoke('elm:sessions-check-liveness', params),

  // Phase 3: Approved Session WebRTC Signaling & Separate Chat Window Sync
  sendSessionSignal: (params: {
    sessionId: string;
    senderAccountId?: string;
    targetAccountId?: string;
    payload: WebRtcSignalPayload;
  }) => ipcRenderer.invoke('elm:sessions-send-signal', params),
  pollSessionSignals: (params: {
    sessionId: string;
    receiverAccountId?: string;
    afterSeq: number;
  }) => ipcRenderer.invoke('elm:sessions-poll-signals', params),
  onSessionSignalReceived: (
    listener: (envelope: WebRtcSignalEnvelope) => void
  ): (() => void) => {
    const wrapped = (
      _event: IpcRendererEvent,
      envelope: WebRtcSignalEnvelope
    ) => {
      listener(envelope);
    };
    ipcRenderer.on('elm:session-signal', wrapped);
    return () => {
      ipcRenderer.removeListener('elm:session-signal', wrapped);
    };
  },
  onSessionEventReceived: (
    listener: (event: CoordinatorServerEvent) => void
  ): (() => void) => {
    const wrapped = (
      _event: IpcRendererEvent,
      serverEvent: CoordinatorServerEvent
    ) => {
      listener(serverEvent);
    };
    ipcRenderer.on('elm:session-event', wrapped);
    return () => {
      ipcRenderer.removeListener('elm:session-event', wrapped);
    };
  },
  getVolatileSessionUiState: (): Promise<VolatileSessionUiState> =>
    ipcRenderer.invoke('elm:volatile-ui-get'),
  syncVolatileSessionUiState: (
    patch: Partial<VolatileSessionUiState>
  ): Promise<VolatileSessionUiState> =>
    ipcRenderer.invoke('elm:volatile-ui-sync', patch),
  sendChatFromChatWindow: (params: {
    text: string;
    senderOverride?: 'host' | 'guest';
    imageDataUrl?: string;
    imageMimeType?: string;
    imageName?: string;
    imageByteLength?: number;
  }): Promise<{ queued: boolean }> =>
    ipcRenderer.invoke('elm:chat-window-outbound-send', params),
  requestHostStopSharingFromChatWindow: (
    target: MediaSourceKind | 'all'
  ): Promise<{ requested: boolean }> =>
    ipcRenderer.invoke('elm:chat-window-stop-sharing', target),
  markChatMessagesSeen: (
    messageIds: readonly string[]
  ): Promise<{ marked: boolean }> =>
    ipcRenderer.invoke('elm:chat-mark-seen', messageIds),
  onChatMessagesSeenRequested: (
    listener: (messageIds: readonly string[]) => void
  ): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      messageIds: readonly string[]
    ) => {
      listener(Array.isArray(messageIds) ? messageIds : []);
    };
    ipcRenderer.on('elm:chat-mark-seen-request', handler);
    return () => ipcRenderer.removeListener('elm:chat-mark-seen-request', handler);
  },
  onVolatileSessionUiStateUpdated: (
    listener: (state: VolatileSessionUiState) => void
  ): (() => void) => {
    const wrapped = (
      _event: IpcRendererEvent,
      state: VolatileSessionUiState
    ) => {
      listener(state);
    };
    ipcRenderer.on('elm:volatile-ui-updated', wrapped);
    return () => {
      ipcRenderer.removeListener('elm:volatile-ui-updated', wrapped);
    };
  },
  onChatWindowOutboundSend: (
    listener: (params: {
      text: string;
      senderOverride?: 'host' | 'guest';
      imageDataUrl?: string;
      imageMimeType?: string;
      imageName?: string;
      imageByteLength?: number;
    }) => void
  ): (() => void) => {
    const wrapped = (
      _event: IpcRendererEvent,
      params: {
        text: string;
        senderOverride?: 'host' | 'guest';
        imageDataUrl?: string;
        imageMimeType?: string;
        imageName?: string;
        imageByteLength?: number;
      }
    ) => {
      listener(params);
    };
    ipcRenderer.on('elm:chat-window-outbound-event', wrapped);
    return () => {
      ipcRenderer.removeListener('elm:chat-window-outbound-event', wrapped);
    };
  },
  onHostStopSharingRequest: (
    listener: (target: MediaSourceKind | 'all') => void
  ): (() => void) => {
    const wrapped = (
      _event: IpcRendererEvent,
      target: MediaSourceKind | 'all'
    ) => {
      listener(target);
    };
    ipcRenderer.on('elm:host-stop-sharing-event', wrapped);
    return () => {
      ipcRenderer.removeListener('elm:host-stop-sharing-event', wrapped);
    };
  },

  // Independent Host Floating Toolbar, Popups, Appearance & Capture Protection
  getHostOverlayState: (): Promise<HostOverlayUiState> =>
    ipcRenderer.invoke('elm:host-overlay-get'),
  syncHostOverlayState: (
    patch: Partial<HostOverlayUiState>
  ): Promise<HostOverlayUiState> =>
    ipcRenderer.invoke('elm:host-overlay-sync', patch),
  onHostOverlayStateUpdated: (
    listener: (state: HostOverlayUiState) => void
  ): (() => void) => {
    const wrapped = (_event: IpcRendererEvent, state: HostOverlayUiState) => {
      listener(state);
    };
    ipcRenderer.on('elm:host-overlay-updated', wrapped);
    return () => {
      ipcRenderer.removeListener('elm:host-overlay-updated', wrapped);
    };
  },
  dispatchHostToolbarAction: (
    action: HostToolbarActionPayload
  ): Promise<{ dispatched: boolean }> =>
    ipcRenderer.invoke('elm:host-toolbar-action-dispatch', action),
  onHostToolbarAction: (
    listener: (action: HostToolbarActionPayload) => void
  ): (() => void) => {
    const wrapped = (
      _event: IpcRendererEvent,
      action: HostToolbarActionPayload
    ) => {
      listener(action);
    };
    ipcRenderer.on('elm:host-toolbar-action-event', wrapped);
    return () => {
      ipcRenderer.removeListener('elm:host-toolbar-action-event', wrapped);
    };
  },
  toggleHostToolbarWindow: (open: boolean): Promise<{ open: boolean }> =>
    ipcRenderer.invoke('elm:host-toolbar-window-toggle', open),
  toggleHostSourcePickerPopup: (open?: boolean): Promise<{ open: boolean }> =>
    ipcRenderer.invoke('elm:host-source-picker-toggle', open),
  toggleHostSettingsPopup: (open?: boolean): Promise<{ open: boolean }> =>
    ipcRenderer.invoke('elm:host-settings-toggle', open),
  closeSeparateChatWindow: (): Promise<{ closed: boolean }> =>
    ipcRenderer.invoke('elm:close-separate-chat-window'),
  toggleScriptWindow: (open?: boolean): Promise<{ open: boolean }> =>
    ipcRenderer.invoke('elm:script-window-toggle', open),
  closeScriptWindow: (): Promise<{ closed: boolean }> =>
    ipcRenderer.invoke('elm:script-window-close'),
  getScriptsState: (): Promise<ScriptsCollectionState> =>
    ipcRenderer.invoke('elm:scripts-get'),
  saveScriptsState: (
    nextState: ScriptsCollectionState
  ): Promise<ScriptsCollectionState> =>
    ipcRenderer.invoke('elm:scripts-save', nextState),
  onScriptsUpdated: (
    listener: (state: ScriptsCollectionState) => void
  ): (() => void) => {
    const wrapped = (
      _event: IpcRendererEvent,
      state: ScriptsCollectionState
    ) => {
      listener(state);
    };
    ipcRenderer.on('elm:scripts-updated', wrapped);
    return () => {
      ipcRenderer.removeListener('elm:scripts-updated', wrapped);
    };
  },
  restoreAndFocusMainWindow: (): Promise<void> =>
    ipcRenderer.invoke('elm:restore-and-focus-main-window'),
  getFloatingAppearance: (): Promise<FloatingPanelAppearance> =>
    ipcRenderer.invoke('elm:floating-appearance-get'),
  setFloatingAppearance: (
    patch: Partial<FloatingPanelAppearance>
  ): Promise<FloatingPanelAppearance> =>
    ipcRenderer.invoke('elm:floating-appearance-set', patch),
  onFloatingAppearanceUpdated: (
    listener: (appearance: FloatingPanelAppearance) => void
  ): (() => void) => {
    const wrapped = (
      _event: IpcRendererEvent,
      appearance: FloatingPanelAppearance
    ) => {
      listener(appearance);
    };
    ipcRenderer.on('elm:floating-appearance-updated', wrapped);
    return () => {
      ipcRenderer.removeListener('elm:floating-appearance-updated', wrapped);
    };
  },
  getCaptureProtectionState: (): Promise<CaptureProtectionState> =>
    ipcRenderer.invoke('elm:capture-protection-get'),
  setCaptureProtectionTestEnabled: (
    enabled: boolean
  ): Promise<CaptureProtectionState> =>
    ipcRenderer.invoke('elm:capture-protection-set', enabled),
  onCaptureProtectionUpdated: (
    listener: (state: CaptureProtectionState) => void
  ): (() => void) => {
    const wrapped = (
      _event: IpcRendererEvent,
      state: CaptureProtectionState
    ) => {
      listener(state);
    };
    ipcRenderer.on('elm:capture-protection-updated', wrapped);
    return () => {
      ipcRenderer.removeListener('elm:capture-protection-updated', wrapped);
    };
  },

  // Centralized Theme State
  getThemeState: (): Promise<ThemeStateSnapshot> =>
    ipcRenderer.invoke('elm:theme-get'),
  setThemeMode: (mode: ThemeMode): Promise<ThemeStateSnapshot> =>
    ipcRenderer.invoke('elm:theme-set', mode),
  resetThemeToSystemDefault: (): Promise<ThemeStateSnapshot> =>
    ipcRenderer.invoke('elm:theme-reset-system'),
  reloadThemeFromDisk: (): Promise<ThemeStateSnapshot> =>
    ipcRenderer.invoke('elm:theme-reload-disk'),
  onThemeUpdated: (
    listener: (themeState: ThemeStateSnapshot) => void
  ): (() => void) => {
    const wrapped = (
      _event: IpcRendererEvent,
      themeState: ThemeStateSnapshot
    ) => {
      listener(themeState);
    };
    ipcRenderer.on('elm:theme-updated', wrapped);
    return () => {
      ipcRenderer.removeListener('elm:theme-updated', wrapped);
    };
  },

  // Windows 11 Custom Titlebar Window Controls & DWM Preview Prototype
  minimizeWindow: (): Promise<void> =>
    ipcRenderer.invoke('elm:window-minimize'),
  toggleMaximizeWindow: (): Promise<{ maximized: boolean }> =>
    ipcRenderer.invoke('elm:window-toggle-maximize'),
  closeWindow: (): Promise<void> => ipcRenderer.invoke('elm:window-close'),
  isWindowMaximized: (): Promise<boolean> =>
    ipcRenderer.invoke('elm:window-is-maximized'),
  onWindowMaximizedChanged: (
    listener: (maximized: boolean) => void
  ): (() => void) => {
    const wrapped = (_event: IpcRendererEvent, maximized: boolean) => {
      listener(Boolean(maximized));
    };
    ipcRenderer.on('elm:window-maximized-changed', wrapped);
    return () => {
      ipcRenderer.removeListener('elm:window-maximized-changed', wrapped);
    };
  },
  getTaskbarDwmTelemetry: (): Promise<TaskbarDwmTelemetry> =>
    ipcRenderer.invoke('elm:get-taskbar-dwm-telemetry'),
  minimizeMainWindow: (): Promise<TaskbarDwmTelemetry> =>
    ipcRenderer.invoke('elm:minimize-main-window'),
  restoreMainWindow: (): Promise<TaskbarDwmTelemetry> =>
    ipcRenderer.invoke('elm:restore-main-window'),
  runTaskbarMinimizeRestoreCycle: (): Promise<TaskbarDwmTelemetry> =>
    ipcRenderer.invoke('elm:run-taskbar-minimize-restore-cycle'),
  verifyStaticThumbnailAndPeek: (): Promise<TaskbarDwmTelemetry> =>
    ipcRenderer.invoke('elm:verify-static-thumbnail-and-peek'),

  // Explicit Source Picker
  listShareableSources: (): Promise<ShareableSourceDescriptor[]> =>
    ipcRenderer.invoke('elm:list-shareable-sources'),
  selectShareableSource: (
    sourceId: string
  ): Promise<{ selectedSourceId: string; sourceName: string }> =>
    ipcRenderer.invoke('elm:select-shareable-source', sourceId),

  // WASAPI Loopback Prototype
  probeWasapiLoopback: (): Promise<WasapiEndpointProbeResult> =>
    ipcRenderer.invoke('elm:probe-wasapi-loopback'),
  startWasapiLoopback: (options: {
    playTestTone: boolean;
  }): Promise<WasapiEndpointProbeResult> =>
    ipcRenderer.invoke('elm:start-wasapi-loopback', options),
  stopWasapiLoopback: (): Promise<{ stopped: boolean }> =>
    ipcRenderer.invoke('elm:stop-wasapi-loopback'),
  onWasapiAudioChunk: (
    listener: (chunk: WasapiAudioChunkPayload) => void
  ): (() => void) => {
    const wrapped = (
      _event: IpcRendererEvent,
      payload: WasapiAudioChunkPayload
    ) => {
      listener(payload);
    };
    ipcRenderer.on('elm:wasapi-loopback-chunk', wrapped);
    return () => {
      ipcRenderer.removeListener('elm:wasapi-loopback-chunk', wrapped);
    };
  },
});

contextBridge.exposeInMainWorld('elmDesktop', bridge);
