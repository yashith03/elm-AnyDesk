import {
  DEFAULT_RECOVERY_CONFIG,
  type NetworkRecoveryConfig,
  type TransportHealthState,
  type VideoQualityTier,
} from '@elm/protocol';

export interface VideoTierParameters {
  readonly tier: VideoQualityTier;
  readonly label: string;
  readonly maxBitrateSingleViewer: number;
  readonly maxBitrateMultiViewer: number;
  readonly maxFramerate: number;
  readonly scaleResolutionDownBy: number;
  readonly degradationPreference: 'maintain-resolution' | 'balanced' | 'maintain-framerate';
}

export const VIDEO_QUALITY_TIERS: Readonly<Record<VideoQualityTier, VideoTierParameters>> =
  Object.freeze({
    3: Object.freeze({
      tier: 3,
      label: 'Crisp',
      maxBitrateSingleViewer: 2_500_000,
      maxBitrateMultiViewer: 1_500_000,
      maxFramerate: 30,
      scaleResolutionDownBy: 1.0,
      degradationPreference: 'maintain-resolution',
    }),
    2: Object.freeze({
      tier: 2,
      label: 'Balanced',
      maxBitrateSingleViewer: 1_000_000,
      maxBitrateMultiViewer: 1_000_000,
      maxFramerate: 15,
      scaleResolutionDownBy: 1.0,
      degradationPreference: 'maintain-resolution',
    }),
    1: Object.freeze({
      tier: 1,
      label: 'Low Bandwidth',
      maxBitrateSingleViewer: 450_000,
      maxBitrateMultiViewer: 450_000,
      maxFramerate: 8,
      scaleResolutionDownBy: 1.5,
      degradationPreference: 'balanced',
    }),
    0: Object.freeze({
      tier: 0,
      label: 'Low Bandwidth',
      maxBitrateSingleViewer: 180_000,
      maxBitrateMultiViewer: 180_000,
      maxFramerate: 3,
      scaleResolutionDownBy: 2.0,
      degradationPreference: 'maintain-framerate',
    }),
  });

export interface NetworkStatsSample {
  readonly rttMs: number | null;
  readonly packetLossPercent: number | null;
  readonly qualityLimitationReason?: string | null;
  readonly freezeDelta?: number;
}

export function classifySampleQualityTier(
  sample: NetworkStatsSample
): VideoQualityTier {
  const rtt = sample.rttMs ?? 0;
  const loss = sample.packetLossPercent ?? 0;
  const freezes = sample.freezeDelta ?? 0;
  const limit = (sample.qualityLimitationReason ?? 'none').toLowerCase();

  if (rtt > 500 || loss > 10) {
    return 0;
  }
  if (rtt > 250 || loss > 5 || freezes >= 2) {
    return 1;
  }
  if (rtt > 120 || loss > 2 || limit === 'bandwidth') {
    return 2;
  }
  return 3;
}

export function getVideoTierBitrate(
  tier: VideoQualityTier,
  viewerCount: number
): number {
  const spec = VIDEO_QUALITY_TIERS[tier];
  return viewerCount > 1
    ? spec.maxBitrateMultiViewer
    : spec.maxBitrateSingleViewer;
}

/**
 * Per-viewer adaptive video quality controller with fast step-down (2 consecutive
 * degraded samples) and conservative step-up (5 consecutive healthy samples)
 * to prevent oscillation while prioritizing audio and Chat.
 */
export class AdaptiveVideoController {
  private currentTier: VideoQualityTier = 3;
  private worseStreak = 0;
  private betterStreak = 0;
  private readonly stepDownThreshold: number;
  private readonly stepUpThreshold: number;

  constructor(options?: {
    readonly initialTier?: VideoQualityTier;
    readonly stepDownThreshold?: number;
    readonly stepUpThreshold?: number;
  }) {
    this.currentTier = options?.initialTier ?? 3;
    this.stepDownThreshold = options?.stepDownThreshold ?? 2;
    this.stepUpThreshold = options?.stepUpThreshold ?? 5;
  }

  public getTier(): VideoQualityTier {
    return this.currentTier;
  }

  public isDegraded(): boolean {
    return this.currentTier < 3;
  }

  public dropToSurvivalOnRecovery(): {
    readonly changed: boolean;
    readonly fromTier: VideoQualityTier;
    readonly toTier: VideoQualityTier;
  } {
    const fromTier = this.currentTier;
    this.currentTier = 0;
    this.worseStreak = 0;
    this.betterStreak = 0;
    return { changed: fromTier !== 0, fromTier, toTier: 0 };
  }

  public recordSample(sample: NetworkStatsSample): {
    readonly changed: boolean;
    readonly fromTier: VideoQualityTier;
    readonly toTier: VideoQualityTier;
    readonly sampleTier: VideoQualityTier;
  } {
    const sampleTier = classifySampleQualityTier(sample);
    const fromTier = this.currentTier;

    if (sampleTier < this.currentTier) {
      this.worseStreak += 1;
      this.betterStreak = 0;
      if (this.worseStreak >= this.stepDownThreshold) {
        this.currentTier = sampleTier;
        this.worseStreak = 0;
        return {
          changed: this.currentTier !== fromTier,
          fromTier,
          toTier: this.currentTier,
          sampleTier,
        };
      }
    } else if (sampleTier > this.currentTier) {
      this.betterStreak += 1;
      this.worseStreak = 0;
      if (this.betterStreak >= this.stepUpThreshold) {
        this.currentTier = Math.min(3, this.currentTier + 1) as VideoQualityTier;
        this.betterStreak = 0;
        return {
          changed: this.currentTier !== fromTier,
          fromTier,
          toTier: this.currentTier,
          sampleTier,
        };
      }
    } else {
      this.worseStreak = 0;
      this.betterStreak = 0;
    }

    return {
      changed: false,
      fromTier,
      toTier: this.currentTier,
      sampleTier,
    };
  }
}

export interface LinkRecoveryTickInput {
  readonly nowPerf: number;
  readonly iceState: string;
  readonly pcState: string;
  readonly dcOpen: boolean;
  readonly isDegraded: boolean;
}

export interface LinkRecoveryTickResult {
  readonly state: TransportHealthState;
  readonly enteredReconnecting: boolean;
  readonly recovered: boolean;
  readonly recoveryDowntimeMs: number;
  readonly shouldTriggerIceRestart: boolean;
  readonly restartAttemptNumber: number;
  readonly graceExpired: boolean;
  readonly graceElapsedMs: number;
  readonly remainingGraceMs: number;
  readonly silenceMs: number;
}

/**
 * Non-destructive per-link recovery state machine:
 * connecting -> connected <-> degraded -> reconnecting (configurable 45s grace) -> ended.
 */
export class LinkRecoveryTracker {
  private readonly config: NetworkRecoveryConfig;
  private state: TransportHealthState = 'connecting';
  private livenessArmed = false;
  private lastHeartbeatPerfMs: number;
  private reconnectingStartedPerfMs: number | null = null;
  private iceRestartsAttempted = 0;
  private nextBackoffIndex = 0;

  constructor(
    nowPerf: number,
    config: Partial<NetworkRecoveryConfig> = {}
  ) {
    this.config = {
      heartbeatIntervalMs:
        config.heartbeatIntervalMs ?? DEFAULT_RECOVERY_CONFIG.heartbeatIntervalMs,
      reconnectingThresholdMs:
        config.reconnectingThresholdMs ??
        DEFAULT_RECOVERY_CONFIG.reconnectingThresholdMs,
      recoveryGracePeriodMs:
        config.recoveryGracePeriodMs ??
        DEFAULT_RECOVERY_CONFIG.recoveryGracePeriodMs,
      iceRestartBackoffMs:
        config.iceRestartBackoffMs ?? DEFAULT_RECOVERY_CONFIG.iceRestartBackoffMs,
    };
    this.lastHeartbeatPerfMs = nowPerf;
  }

  public getConfig(): NetworkRecoveryConfig {
    return this.config;
  }

  public getState(): TransportHealthState {
    return this.state;
  }

  public getIceRestartsAttempted(): number {
    return this.iceRestartsAttempted;
  }

  public isLivenessArmed(): boolean {
    return this.livenessArmed;
  }

  public arm(nowPerf: number): void {
    this.livenessArmed = true;
    this.lastHeartbeatPerfMs = nowPerf;
    if (this.state === 'connecting') {
      this.state = 'connected';
    }
  }

  public recordHeartbeat(nowPerf: number): void {
    this.lastHeartbeatPerfMs = nowPerf;
  }

  public markEnded(): void {
    this.state = 'ended';
    this.reconnectingStartedPerfMs = null;
  }

  public getRemainingGraceMs(nowPerf: number): number {
    if (this.state !== 'reconnecting' || this.reconnectingStartedPerfMs === null) {
      return 0;
    }
    const elapsed = Math.max(0, nowPerf - this.reconnectingStartedPerfMs);
    return Math.max(0, this.config.recoveryGracePeriodMs - elapsed);
  }

  public evaluateTick(input: LinkRecoveryTickInput): LinkRecoveryTickResult {
    const { nowPerf, iceState, pcState, dcOpen, isDegraded } = input;
    const silenceMs = Math.max(0, nowPerf - this.lastHeartbeatPerfMs);

    if (this.state === 'ended') {
      return {
        state: 'ended',
        enteredReconnecting: false,
        recovered: false,
        recoveryDowntimeMs: 0,
        shouldTriggerIceRestart: false,
        restartAttemptNumber: this.iceRestartsAttempted,
        graceExpired: false,
        graceElapsedMs: 0,
        remainingGraceMs: 0,
        silenceMs,
      };
    }

    if (!this.livenessArmed) {
      return {
        state: 'connecting',
        enteredReconnecting: false,
        recovered: false,
        recoveryDowntimeMs: 0,
        shouldTriggerIceRestart: false,
        restartAttemptNumber: this.iceRestartsAttempted,
        graceExpired: false,
        graceElapsedMs: 0,
        remainingGraceMs: 0,
        silenceMs,
      };
    }

    const iceDisrupted =
      iceState === 'disconnected' ||
      iceState === 'failed' ||
      pcState === 'failed' ||
      pcState === 'disconnected';
    const silenceExceeded = silenceMs >= this.config.reconnectingThresholdMs;
    const healthyTransport =
      !iceDisrupted &&
      dcOpen &&
      silenceMs < this.config.reconnectingThresholdMs;

    if (this.state === 'reconnecting') {
      const startedAt = this.reconnectingStartedPerfMs ?? nowPerf;
      const graceElapsedMs = Math.max(0, nowPerf - startedAt);
      const remainingGraceMs = Math.max(
        0,
        this.config.recoveryGracePeriodMs - graceElapsedMs
      );

      if (healthyTransport) {
        this.state = isDegraded ? 'degraded' : 'connected';
        this.reconnectingStartedPerfMs = null;
        this.nextBackoffIndex = 0;
        return {
          state: this.state,
          enteredReconnecting: false,
          recovered: true,
          recoveryDowntimeMs: graceElapsedMs,
          shouldTriggerIceRestart: false,
          restartAttemptNumber: this.iceRestartsAttempted,
          graceExpired: false,
          graceElapsedMs,
          remainingGraceMs: 0,
          silenceMs,
        };
      }

      if (graceElapsedMs >= this.config.recoveryGracePeriodMs) {
        this.state = 'ended';
        this.reconnectingStartedPerfMs = null;
        return {
          state: 'ended',
          enteredReconnecting: false,
          recovered: false,
          recoveryDowntimeMs: 0,
          shouldTriggerIceRestart: false,
          restartAttemptNumber: this.iceRestartsAttempted,
          graceExpired: true,
          graceElapsedMs,
          remainingGraceMs: 0,
          silenceMs,
        };
      }

      let shouldTriggerIceRestart = false;
      const schedule = this.config.iceRestartBackoffMs;
      if (
        this.nextBackoffIndex < schedule.length &&
        graceElapsedMs >= schedule[this.nextBackoffIndex]
      ) {
        shouldTriggerIceRestart = true;
        this.iceRestartsAttempted += 1;
        this.nextBackoffIndex += 1;
      }

      return {
        state: 'reconnecting',
        enteredReconnecting: false,
        recovered: false,
        recoveryDowntimeMs: 0,
        shouldTriggerIceRestart,
        restartAttemptNumber: this.iceRestartsAttempted,
        graceExpired: false,
        graceElapsedMs,
        remainingGraceMs,
        silenceMs,
      };
    }

    // Currently 'connected' or 'degraded'
    if (silenceExceeded || iceDisrupted) {
      this.state = 'reconnecting';
      this.reconnectingStartedPerfMs = nowPerf;
      this.nextBackoffIndex = 0;
      const schedule = this.config.iceRestartBackoffMs;
      let shouldTriggerIceRestart = false;
      if (schedule.length > 0 && schedule[0] <= 0) {
        shouldTriggerIceRestart = true;
        this.iceRestartsAttempted += 1;
        this.nextBackoffIndex = 1;
      }
      return {
        state: 'reconnecting',
        enteredReconnecting: true,
        recovered: false,
        recoveryDowntimeMs: 0,
        shouldTriggerIceRestart,
        restartAttemptNumber: this.iceRestartsAttempted,
        graceExpired: false,
        graceElapsedMs: 0,
        remainingGraceMs: this.config.recoveryGracePeriodMs,
        silenceMs,
      };
    }

    this.state = isDegraded ? 'degraded' : 'connected';
    return {
      state: this.state,
      enteredReconnecting: false,
      recovered: false,
      recoveryDowntimeMs: 0,
      shouldTriggerIceRestart: false,
      restartAttemptNumber: this.iceRestartsAttempted,
      graceExpired: false,
      graceElapsedMs: 0,
      remainingGraceMs: 0,
      silenceMs,
    };
  }
}

export const SIGNAL_POLL_FAST_MS = 350;
export const SIGNAL_POLL_STEADY_MS = 5000;
export const SIGNAL_POLL_WS_CONNECTING_MS = 2000;
export const SIGNAL_POLL_WS_SAFETY_MS = 30_000;
export const SESSION_HTTP_HEARTBEAT_INTERVAL_MS = 15_000;

export function computeAdaptiveSignalPollIntervalMs(params: {
  readonly pumpAgainRequested: boolean;
  readonly hasActiveNegotiation: boolean;
  readonly iceRestartInProgress: boolean;
  readonly primaryState: TransportHealthState;
  readonly primarySettled: boolean;
  readonly allExtraLinksSettled: boolean;
  readonly wsConnected?: boolean;
}): number {
  const needsFastSignals =
    params.pumpAgainRequested ||
    params.hasActiveNegotiation ||
    params.iceRestartInProgress ||
    params.primaryState === 'connecting' ||
    params.primaryState === 'reconnecting' ||
    !params.primarySettled ||
    !params.allExtraLinksSettled;
  if (params.wsConnected) {
    return needsFastSignals
      ? SIGNAL_POLL_WS_CONNECTING_MS
      : SIGNAL_POLL_WS_SAFETY_MS;
  }
  if (needsFastSignals) {
    return SIGNAL_POLL_FAST_MS;
  }
  return SIGNAL_POLL_STEADY_MS;
}

export function formatNetDiagnosticLog(params: {
  readonly event: string;
  readonly sessionId: string;
  readonly role: 'host' | 'guest';
  readonly peerSlot?: number;
  readonly state: TransportHealthState;
  readonly hbGapMs?: number;
  readonly rttMs?: number | null;
  readonly lossPct?: number | null;
  readonly videoTier?: VideoQualityTier;
  readonly iceState?: string;
  readonly pcState?: string;
  readonly iceRestarts?: number;
  readonly detail?: string;
}): string {
  const sid = params.sessionId.slice(0, 8);
  const parts: string[] = [
    `[ELM-NET]`,
    `event=${params.event}`,
    `sid=${sid}`,
    `role=${params.role}`,
    `slot=${params.peerSlot ?? 0}`,
    `state=${params.state}`,
  ];
  if (typeof params.hbGapMs === 'number') {
    parts.push(`hbGapMs=${Math.round(params.hbGapMs)}`);
  }
  if (typeof params.rttMs === 'number') {
    parts.push(`rttMs=${Math.round(params.rttMs)}`);
  }
  if (typeof params.lossPct === 'number') {
    parts.push(`lossPct=${params.lossPct.toFixed(1)}`);
  }
  if (typeof params.videoTier === 'number') {
    parts.push(`tier=${params.videoTier}`);
  }
  if (params.iceState) {
    parts.push(`ice=${params.iceState}`);
  }
  if (params.pcState) {
    parts.push(`pc=${params.pcState}`);
  }
  if (typeof params.iceRestarts === 'number') {
    parts.push(`iceRestarts=${params.iceRestarts}`);
  }
  if (params.detail) {
    // Strip any accidental secret/token-like strings
    const safeDetail = params.detail
      .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
      .replace(/[\r\n]+/g, ' ')
      .slice(0, 120);
    parts.push(`detail="${safeDetail}"`);
  }
  return parts.join(' ');
}
