import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_RECOVERY_CONFIG,
  PRESENCE_SESSION_GRACE_TIMEOUT_MS,
} from '@elm/protocol';
import {
  AdaptiveVideoController,
  LinkRecoveryTracker,
  SESSION_HTTP_HEARTBEAT_INTERVAL_MS,
  SIGNAL_POLL_FAST_MS,
  SIGNAL_POLL_STEADY_MS,
  SIGNAL_POLL_WS_CONNECTING_MS,
  SIGNAL_POLL_WS_SAFETY_MS,
  VIDEO_QUALITY_TIERS,
  classifySampleQualityTier,
  computeAdaptiveSignalPollIntervalMs,
  formatNetDiagnosticLog,
  getVideoTierBitrate,
} from '../src/shared/network-resilience.ts';
import { getTransportStatusDisplay } from '../src/shared/session-ui-status.ts';

test('Network Resilience: 2s and 5s brief interruptions stay connected with zero ICE restarts', () => {
  const tracker = new LinkRecoveryTracker(0);
  tracker.arm(0);
  assert.equal(tracker.getState(), 'connected');

  // 2s silence -> stays connected
  const t2 = tracker.evaluateTick({
    nowPerf: 2000,
    iceState: 'connected',
    pcState: 'connected',
    dcOpen: true,
    isDegraded: false,
  });
  assert.equal(t2.state, 'connected');
  assert.equal(t2.enteredReconnecting, false);
  assert.equal(t2.shouldTriggerIceRestart, false);
  assert.equal(t2.graceExpired, false);

  // 5s silence -> still below 6s reconnecting threshold -> stays connected
  const t5 = tracker.evaluateTick({
    nowPerf: 5000,
    iceState: 'connected',
    pcState: 'connected',
    dcOpen: true,
    isDegraded: false,
  });
  assert.equal(t5.state, 'connected');
  assert.equal(t5.enteredReconnecting, false);
  assert.equal(t5.shouldTriggerIceRestart, false);
  assert.equal(t5.graceExpired, false);
  assert.equal(tracker.getIceRestartsAttempted(), 0);
});

test('Network Resilience: 10s and 30s outages trigger controlled ICE restarts and recover on same session', () => {
  // 10s outage scenario
  const t10 = new LinkRecoveryTracker(0);
  t10.arm(0);

  // At 6s silence -> enters reconnecting
  const enter = t10.evaluateTick({
    nowPerf: 6000,
    iceState: 'disconnected',
    pcState: 'disconnected',
    dcOpen: false,
    isDegraded: false,
  });
  assert.equal(enter.state, 'reconnecting');
  assert.equal(enter.enteredReconnecting, true);
  assert.equal(enter.graceExpired, false);
  assert.equal(enter.remainingGraceMs, DEFAULT_RECOVERY_CONFIG.recoveryGracePeriodMs);

  // At +1s into reconnecting (7000ms) -> 1st ICE restart
  const r1 = t10.evaluateTick({
    nowPerf: 7000,
    iceState: 'disconnected',
    pcState: 'disconnected',
    dcOpen: false,
    isDegraded: false,
  });
  assert.equal(r1.shouldTriggerIceRestart, true);
  assert.equal(r1.restartAttemptNumber, 1);

  // At 10s (4s into reconnecting) -> network returns, heartbeat arrives, ICE connected
  t10.recordHeartbeat(10_000);
  const rec10 = t10.evaluateTick({
    nowPerf: 10_000,
    iceState: 'connected',
    pcState: 'connected',
    dcOpen: true,
    isDegraded: false,
  });
  assert.equal(rec10.state, 'connected');
  assert.equal(rec10.recovered, true);
  assert.equal(rec10.graceExpired, false);

  // 30s outage scenario -> multiple backoff ICE restarts [1s, 6s, 15s, 28s], then recovers at 30s
  const t30 = new LinkRecoveryTracker(0);
  t30.arm(0);
  t30.evaluateTick({
    nowPerf: 6000,
    iceState: 'failed',
    pcState: 'failed',
    dcOpen: false,
    isDegraded: false,
  });
  assert.equal(t30.getState(), 'reconnecting');

  const restartTimes: number[] = [];
  for (let ms = 7000; ms <= 35_000; ms += 1000) {
    const tick = t30.evaluateTick({
      nowPerf: ms,
      iceState: 'disconnected',
      pcState: 'disconnected',
      dcOpen: false,
      isDegraded: false,
    });
    assert.equal(tick.graceExpired, false, `must not expire at ${ms}ms`);
    if (tick.shouldTriggerIceRestart) {
      restartTimes.push(ms - 6000);
    }
  }
  assert.deepEqual(restartTimes, [1000, 6000, 15_000, 28_000]);
  assert.equal(t30.getIceRestartsAttempted(), 4);

  // Network returns at 36_000ms (30s into reconnecting, well within 45s grace)
  t30.recordHeartbeat(36_000);
  const rec30 = t30.evaluateTick({
    nowPerf: 36_000,
    iceState: 'connected',
    pcState: 'connected',
    dcOpen: true,
    isDegraded: false,
  });
  assert.equal(rec30.recovered, true);
  assert.equal(rec30.state, 'connected');
  assert.equal(rec30.graceExpired, false);
});

test('Network Resilience: >45s permanent outage expires cleanly and ended tracker never resumes', () => {
  const tracker = new LinkRecoveryTracker(0);
  tracker.arm(0);

  // Enter reconnecting at 6s
  tracker.evaluateTick({
    nowPerf: 6000,
    iceState: 'disconnected',
    pcState: 'disconnected',
    dcOpen: false,
    isDegraded: false,
  });

  // At 50_000ms (44s into grace) -> still reconnecting
  const at44s = tracker.evaluateTick({
    nowPerf: 50_000,
    iceState: 'failed',
    pcState: 'failed',
    dcOpen: false,
    isDegraded: false,
  });
  assert.equal(at44s.graceExpired, false);
  assert.equal(at44s.state, 'reconnecting');
  assert.equal(at44s.remainingGraceMs, 1000);

  // At 51_000ms (45s into grace) -> grace expired -> ended
  const at45s = tracker.evaluateTick({
    nowPerf: 51_000,
    iceState: 'failed',
    pcState: 'failed',
    dcOpen: false,
    isDegraded: false,
  });
  assert.equal(at45s.graceExpired, true);
  assert.equal(at45s.state, 'ended');

  // Even if heartbeats/ICE return after ended, must NEVER resume
  tracker.recordHeartbeat(55_000);
  const afterEnd = tracker.evaluateTick({
    nowPerf: 55_000,
    iceState: 'connected',
    pcState: 'connected',
    dcOpen: true,
    isDegraded: false,
  });
  assert.equal(afterEnd.state, 'ended');
  assert.equal(afterEnd.recovered, false);
});

test('Network Resilience: explicit disconnect during reconnecting terminates immediately', () => {
  const tracker = new LinkRecoveryTracker(0);
  tracker.arm(0);
  tracker.evaluateTick({
    nowPerf: 6000,
    iceState: 'disconnected',
    pcState: 'disconnected',
    dcOpen: false,
    isDegraded: false,
  });
  assert.equal(tracker.getState(), 'reconnecting');

  tracker.markEnded();
  assert.equal(tracker.getState(), 'ended');
  assert.equal(tracker.getRemainingGraceMs(8000), 0);
});

test('Network Resilience: 3-client viewer isolation keeps Viewer 1 connected when Viewer 2 exceeds 45s outage', () => {
  const viewer1 = new LinkRecoveryTracker(0);
  const viewer2 = new LinkRecoveryTracker(0);
  viewer1.arm(0);
  viewer2.arm(0);

  // Viewer 1 stays healthy while Viewer 2 drops at 6s and stays offline past 51s
  for (let ms = 2000; ms <= 52_000; ms += 2000) {
    viewer1.recordHeartbeat(ms);
    const v1 = viewer1.evaluateTick({
      nowPerf: ms,
      iceState: 'connected',
      pcState: 'connected',
      dcOpen: true,
      isDegraded: false,
    });
    assert.equal(v1.state, 'connected');
    assert.equal(v1.graceExpired, false);

    const v2 = viewer2.evaluateTick({
      nowPerf: ms,
      iceState: ms >= 6000 ? 'failed' : 'connected',
      pcState: ms >= 6000 ? 'failed' : 'connected',
      dcOpen: ms < 6000,
      isDegraded: false,
    });
    if (ms >= 52_000) {
      assert.equal(v2.state, 'ended');
    }
  }
  assert.equal(viewer1.getState(), 'connected');
  assert.equal(viewer2.getState(), 'ended');
});

test('Network Resilience: AdaptiveVideoController steps down rapidly under loss/RTT and steps up conservatively', () => {
  assert.equal(classifySampleQualityTier({ rttMs: 40, packetLossPercent: 0 }), 3);
  assert.equal(classifySampleQualityTier({ rttMs: 150, packetLossPercent: 3 }), 2);
  assert.equal(classifySampleQualityTier({ rttMs: 280, packetLossPercent: 8 }), 1);
  assert.equal(classifySampleQualityTier({ rttMs: 600, packetLossPercent: 15 }), 0);

  const ctrl = new AdaptiveVideoController();
  assert.equal(ctrl.getTier(), 3);

  // Single degraded sample does not cause jittery drop
  const s1 = ctrl.recordSample({ rttMs: 300, packetLossPercent: 8 });
  assert.equal(s1.changed, false);
  assert.equal(ctrl.getTier(), 3);

  // 2nd consecutive degraded sample steps down immediately to Tier 1
  const s2 = ctrl.recordSample({ rttMs: 300, packetLossPercent: 8 });
  assert.equal(s2.changed, true);
  assert.equal(s2.toTier, 1);
  assert.equal(ctrl.isDegraded(), true);

  // Severe 15% packet loss -> 2 samples drop to Tier 0 (Survival)
  ctrl.recordSample({ rttMs: 600, packetLossPercent: 15 });
  const s4 = ctrl.recordSample({ rttMs: 600, packetLossPercent: 15 });
  assert.equal(s4.changed, true);
  assert.equal(s4.toTier, 0);

  // Conservative step-up requires 5 consecutive healthy samples per tier
  for (let i = 0; i < 4; i++) {
    const up = ctrl.recordSample({ rttMs: 35, packetLossPercent: 0 });
    assert.equal(up.changed, false);
  }
  const up1 = ctrl.recordSample({ rttMs: 35, packetLossPercent: 0 });
  assert.equal(up1.changed, true);
  assert.equal(up1.toTier, 1);

  // Post-recovery drop to survival tier
  const drop = ctrl.dropToSurvivalOnRecovery();
  assert.equal(drop.toTier, 0);
  assert.equal(ctrl.getTier(), 0);

  // Multi-viewer bitrate cap vs single-viewer
  assert.equal(getVideoTierBitrate(3, 1), VIDEO_QUALITY_TIERS[3].maxBitrateSingleViewer);
  assert.equal(getVideoTierBitrate(3, 3), VIDEO_QUALITY_TIERS[3].maxBitrateMultiViewer);
  assert.ok(getVideoTierBitrate(3, 3) < getVideoTierBitrate(3, 1));
});

test('Network Resilience: UI transport status displays Reconnecting countdown and Low Bandwidth badge', () => {
  const reconnectingUi = getTransportStatusDisplay({
    connectionState: 'disconnected',
    iceConnectionState: 'disconnected',
    transportHealthState: 'reconnecting',
    reconnectingRemainingMs: 32_400,
    videoQualityTier: 1,
    teardownReceipt: null,
  });
  assert.equal(reconnectingUi.label, 'Reconnecting');
  assert.equal(reconnectingUi.tone, 'pending');
  assert.equal(reconnectingUi.reconnectingCountdownSec, 33);

  const lowBwUi = getTransportStatusDisplay({
    connectionState: 'connected',
    iceConnectionState: 'connected',
    transportHealthState: 'degraded',
    reconnectingRemainingMs: 0,
    videoQualityTier: 1,
    teardownReceipt: null,
  });
  assert.equal(lowBwUi.label, 'Connected');
  assert.equal(lowBwUi.isLowBandwidth, true);

  assert.equal(PRESENCE_SESSION_GRACE_TIMEOUT_MS, 60_000);
});

test('Network Resilience: [ELM-NET] diagnostic logs are sanitized and never leak bearer tokens', () => {
  const line = formatNetDiagnosticLog({
    event: 'ICE_RESTART_ATTEMPT',
    sessionId: 'abcdef12-3456-7890-abcd-ef1234567890',
    role: 'host',
    peerSlot: 1,
    state: 'reconnecting',
    hbGapMs: 7123.4,
    rttMs: 245.7,
    lossPct: 6.25,
    videoTier: 1,
    iceState: 'disconnected',
    pcState: 'disconnected',
    iceRestarts: 2,
    detail: 'Bearer super-secret-token\nnext-line',
  });
  assert.ok(line.startsWith('[ELM-NET] '));
  assert.ok(line.includes('sid=abcdef12'));
  assert.ok(line.includes('event=ICE_RESTART_ATTEMPT'));
  assert.ok(line.includes('Bearer [REDACTED]'));
  assert.ok(!line.includes('super-secret-token'));
  assert.ok(!line.includes('\n'));
});

test('Phase 1 Cost Optimization: adaptive signal polling switches between 350ms fast and 5000ms steady', () => {
  assert.equal(SESSION_HTTP_HEARTBEAT_INTERVAL_MS, 15_000);
  // Steady connected state -> 5000ms
  assert.equal(
    computeAdaptiveSignalPollIntervalMs({
      pumpAgainRequested: false,
      hasActiveNegotiation: false,
      iceRestartInProgress: false,
      primaryState: 'connected',
      primarySettled: true,
      allExtraLinksSettled: true,
    }),
    SIGNAL_POLL_STEADY_MS
  );
  // Extra viewer joining -> 350ms
  assert.equal(
    computeAdaptiveSignalPollIntervalMs({
      pumpAgainRequested: false,
      hasActiveNegotiation: false,
      iceRestartInProgress: false,
      primaryState: 'connected',
      primarySettled: true,
      allExtraLinksSettled: false,
    }),
    SIGNAL_POLL_FAST_MS
  );
  // Reconnecting / ICE restart / active negotiation -> 350ms
  assert.equal(
    computeAdaptiveSignalPollIntervalMs({
      pumpAgainRequested: false,
      hasActiveNegotiation: false,
      iceRestartInProgress: true,
      primaryState: 'reconnecting',
      primarySettled: false,
      allExtraLinksSettled: true,
    }),
    SIGNAL_POLL_FAST_MS
  );
});

test('Phase 3 WebSocket Optimization: backs off HTTP signal polling when WS is connected and restores 350ms fallback on drop', () => {
  assert.equal(SIGNAL_POLL_WS_CONNECTING_MS, 2000);
  assert.equal(SIGNAL_POLL_WS_SAFETY_MS, 30_000);
  // WS connected & settled -> 30s safety-net poll
  assert.equal(
    computeAdaptiveSignalPollIntervalMs({
      pumpAgainRequested: false,
      hasActiveNegotiation: false,
      iceRestartInProgress: false,
      primaryState: 'connected',
      primarySettled: true,
      allExtraLinksSettled: true,
      wsConnected: true,
    }),
    SIGNAL_POLL_WS_SAFETY_MS
  );
  // WS connected & connecting/renegotiating -> 2s safety-net poll
  assert.equal(
    computeAdaptiveSignalPollIntervalMs({
      pumpAgainRequested: false,
      hasActiveNegotiation: true,
      iceRestartInProgress: false,
      primaryState: 'connecting',
      primarySettled: false,
      allExtraLinksSettled: true,
      wsConnected: true,
    }),
    SIGNAL_POLL_WS_CONNECTING_MS
  );
  // WS dropped while connecting -> immediately reverts to 350ms HTTP fallback
  assert.equal(
    computeAdaptiveSignalPollIntervalMs({
      pumpAgainRequested: false,
      hasActiveNegotiation: true,
      iceRestartInProgress: false,
      primaryState: 'connecting',
      primarySettled: false,
      allExtraLinksSettled: true,
      wsConnected: false,
    }),
    SIGNAL_POLL_FAST_MS
  );
});
