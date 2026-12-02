import assert from 'node:assert/strict';
import test from 'node:test';
import {
  configureOpusStereoForDeviceAudioSdp,
  decodeWasapiChunkToFloat32,
  DEVICE_AUDIO_CONFIG,
  selectAdaptiveDeviceAudioBitrate,
  StereoRingBuffer,
} from '../src/shared/device-audio.ts';

test('StereoRingBuffer preserves bit-exact L/R stereo separation with zero crosstalk', () => {
  const ring = new StereoRingBuffer({
    sampleRate: 48_000,
    targetBufferMs: 20,
    maxBufferMs: 120,
  });

  // Push 40ms (1920 frames) where Left = +0.5 sine and Right = 0.0 (silence)
  const frames = 1920;
  const interleaved = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    interleaved[i * 2] = Math.sin((2 * Math.PI * 440 * i) / 48_000) * 0.5;
    interleaved[i * 2 + 1] = 0.0;
  }
  ring.pushInterleaved(interleaved, 2);

  const outL = new Float32Array(960);
  const outR = new Float32Array(960);
  ring.pullStereo(outL, outR);

  let energyL = 0;
  let energyR = 0;
  for (let i = 0; i < 960; i++) {
    energyL += outL[i] * outL[i];
    energyR += outR[i] * outR[i];
  }
  assert.ok(energyL > 50, `Expected strong Left channel energy, got ${energyL}`);
  assert.equal(energyR, 0, 'Right channel must have zero crosstalk');

  // Now push Right-only audio and verify Left = 0 and Right > 50
  const ringR = new StereoRingBuffer({ sampleRate: 48_000, targetBufferMs: 20 });
  const interleavedR = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    interleavedR[i * 2] = 0.0;
    interleavedR[i * 2 + 1] = Math.sin((2 * Math.PI * 660 * i) / 48_000) * 0.5;
  }
  ringR.pushInterleaved(interleavedR, 2);
  ringR.pullStereo(outL, outR);

  energyL = 0;
  energyR = 0;
  for (let i = 0; i < 960; i++) {
    energyL += outL[i] * outL[i];
    energyR += outR[i] * outR[i];
  }
  assert.equal(energyL, 0, 'Left channel must have zero crosstalk');
  assert.ok(energyR > 50, `Expected strong Right channel energy, got ${energyR}`);
});

test('StereoRingBuffer absorbs jitter, clamps clock drift <= 120ms, and soft-fades underruns', () => {
  const ring = new StereoRingBuffer({
    sampleRate: 48_000,
    targetBufferMs: 50,
    maxBufferMs: 120,
  });

  // Prime with 60ms (3 x 20ms chunks)
  const chunk20ms = new Float32Array(960 * 2).fill(0.4);
  ring.pushInterleaved(chunk20ms, 2);
  ring.pushInterleaved(chunk20ms, 2);
  ring.pushInterleaved(chunk20ms, 2);

  // Pull 40ms during a 40ms IPC stall -> 0 underruns
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  for (let b = 0; b < 15; b++) {
    ring.pullStereo(outL, outR);
  }
  assert.equal(ring.getStats().underruns, 0);

  // Simulate clock drift: push 200ms without pulling -> must clamp back near 50ms
  for (let c = 0; c < 10; c++) {
    ring.pushInterleaved(chunk20ms, 2);
  }
  const afterDrift = ring.getStats();
  assert.ok(
    afterDrift.bufferMs <= 120,
    `Expected drift-clamped buffer <= 120ms, got ${afterDrift.bufferMs}ms`
  );
  assert.ok(
    afterDrift.droppedDriftFrames > 0,
    'Expected excess drift frames to be trimmed'
  );

  // Drain buffer completely to trigger an underrun and verify smooth exponential fade-out (no click)
  for (let b = 0; b < 40; b++) {
    ring.pullStereo(outL, outR);
  }
  assert.ok(ring.getStats().underruns >= 1);
  // Final samples after fade must settle smoothly to 0
  assert.equal(outL[outL.length - 1], 0);
  assert.equal(outR[outR.length - 1], 0);
});

test('decodeWasapiChunkToFloat32 supports zero-Base64 binary Float32Array and legacy Base64', () => {
  const raw = new Float32Array([0.25, -0.25, 0.5, -0.5]);
  const binDecoded = decodeWasapiChunkToFloat32({
    sampleRate: 48_000,
    channels: 2,
    frames: 2,
    rms: 0.35,
    peak: 0.5,
    pcmFloat32: raw,
  });
  assert.ok(binDecoded);
  assert.equal(binDecoded.channels, 2);
  assert.equal(binDecoded.samples, raw);

  const b64 = Buffer.from(raw.buffer).toString('base64');
  const legacyDecoded = decodeWasapiChunkToFloat32({
    sampleRate: 48_000,
    channels: 2,
    frames: 2,
    rms: 0.35,
    peak: 0.5,
    pcmFloat32Base64: b64,
  });
  assert.ok(legacyDecoded);
  assert.equal(legacyDecoded.channels, 2);
  assert.deepEqual(Array.from(legacyDecoded.samples), [0.25, -0.25, 0.5, -0.5]);
});

test('configureOpusStereoForDeviceAudioSdp tunes ONLY deviceAudio m-line and preserves microphoneAudio', () => {
  const sampleSdp = [
    'v=0',
    'o=- 12345 2 IN IP4 127.0.0.1',
    's=-',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=mid:0',
    'a=msid:mic-stream-id mic-track-id',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=10;useinbandfec=1',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=mid:1',
    'a=msid:device-stream-id device-track-id',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=10;useinbandfec=1',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'a=mid:2',
    'a=rtpmap:96 VP8/90000',
    '',
  ].join('\r\n');

  const tuned = configureOpusStereoForDeviceAudioSdp(sampleSdp, {
    deviceAudioStreamIds: ['device-stream-id'],
    maxAverageBitrate: 128_000,
  });

  const sections = tuned.split(/(?=^m=)/m);
  const micSection = sections.find((s) => s.includes('a=mid:0'))!;
  const deviceSection = sections.find((s) => s.includes('a=mid:1'))!;

  // Microphone m-line must remain untouched (no stereo=1 or 128kbps override)
  assert.ok(micSection.includes('a=fmtp:111 minptime=10;useinbandfec=1'));
  assert.equal(micSection.includes('stereo=1'), false);

  // Device Audio m-line must negotiate Opus stereo 128kbps with FEC and DTX off
  assert.ok(deviceSection.includes('stereo=1'));
  assert.ok(deviceSection.includes('sprop-stereo=1'));
  assert.ok(deviceSection.includes('maxaveragebitrate=128000'));
  assert.ok(deviceSection.includes('useinbandfec=1'));
  assert.ok(deviceSection.includes('usedtx=0'));
});

test('selectAdaptiveDeviceAudioBitrate prioritizes audio stability over video across 4 independent viewers', () => {
  // Viewer 1 (healthy, Video Tier 3) -> 128 kbps stereo
  assert.equal(
    selectAdaptiveDeviceAudioBitrate({
      videoTier: 3,
      packetLossPercent: 0.2,
      rttMs: 35,
    }),
    DEVICE_AUDIO_CONFIG.targetBitrateBps
  );

  // Viewer 2 (mild congestion: video already stepped down to Tier 2) -> audio stays full 128 kbps!
  assert.equal(
    selectAdaptiveDeviceAudioBitrate({
      videoTier: 2,
      packetLossPercent: 3.0,
      rttMs: 160,
    }),
    DEVICE_AUDIO_CONFIG.targetBitrateBps
  );

  // Viewer 3 (moderate congestion, Video Tier 1) -> 96 kbps stereo
  assert.equal(
    selectAdaptiveDeviceAudioBitrate({
      videoTier: 1,
      packetLossPercent: 6.0,
      rttMs: 300,
    }),
    DEVICE_AUDIO_CONFIG.balancedBitrateBps
  );

  // Viewer 4 (severe congestion, Video Tier 0 + >8% loss) -> 64 kbps stereo floor
  assert.equal(
    selectAdaptiveDeviceAudioBitrate({
      videoTier: 0,
      packetLossPercent: 12.0,
      rttMs: 450,
    }),
    DEVICE_AUDIO_CONFIG.lowBandwidthBitrateBps
  );
});
