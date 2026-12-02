import type { VideoQualityTier } from '@elm/protocol';
import type { WasapiAudioChunkPayload } from './bridge';

export const DEVICE_AUDIO_CONFIG = Object.freeze({
  sampleRate: 48_000,
  channels: 2,
  targetBitrateBps: 128_000,
  balancedBitrateBps: 96_000,
  lowBandwidthBitrateBps: 64_000,
  targetBufferMs: 50,
  maxBufferMs: 120,
  ringCapacityMs: 480,
} as const);

export interface WorkletRingStats {
  readonly bufferMs: number;
  readonly bufferedFrames: number;
  readonly underruns: number;
  readonly overruns: number;
  readonly droppedDriftFrames: number;
}

/**
 * Bounded stereo ring buffer used to absorb IPC/OS jitter without crackling
 * and clamp WASAPI-vs-AudioContext clock drift to `maxBufferMs`.
 */
export class StereoRingBuffer {
  private readonly sampleRate: number;
  private readonly capacityFrames: number;
  private readonly targetFrames: number;
  private readonly maxFrames: number;
  private readonly left: Float32Array;
  private readonly right: Float32Array;
  private readIdx = 0;
  private writeIdx = 0;
  private availableFrames = 0;
  private primed = false;
  private underruns = 0;
  private overruns = 0;
  private droppedDriftFrames = 0;
  private lastOutL = 0;
  private lastOutR = 0;

  constructor(options?: {
    readonly sampleRate?: number;
    readonly targetBufferMs?: number;
    readonly maxBufferMs?: number;
    readonly capacityMs?: number;
  }) {
    this.sampleRate = options?.sampleRate ?? DEVICE_AUDIO_CONFIG.sampleRate;
    const targetMs = options?.targetBufferMs ?? DEVICE_AUDIO_CONFIG.targetBufferMs;
    const maxMs = options?.maxBufferMs ?? DEVICE_AUDIO_CONFIG.maxBufferMs;
    const capMs = Math.max(
      maxMs * 2,
      options?.capacityMs ?? DEVICE_AUDIO_CONFIG.ringCapacityMs
    );
    this.capacityFrames = Math.max(512, Math.floor((this.sampleRate * capMs) / 1000));
    this.targetFrames = Math.max(128, Math.floor((this.sampleRate * targetMs) / 1000));
    this.maxFrames = Math.max(
      this.targetFrames + 256,
      Math.floor((this.sampleRate * maxMs) / 1000)
    );
    this.left = new Float32Array(this.capacityFrames);
    this.right = new Float32Array(this.capacityFrames);
  }

  public pushInterleaved(samples: Float32Array, channels = 2): void {
    const ch = channels >= 2 ? 2 : 1;
    const frameCount = Math.floor(samples.length / ch);
    if (frameCount <= 0) return;

    // If incoming chunk would exceed capacity, drop oldest frames first
    if (this.availableFrames + frameCount > this.capacityFrames) {
      const overflow = this.availableFrames + frameCount - this.capacityFrames;
      this.readIdx = (this.readIdx + overflow) % this.capacityFrames;
      this.availableFrames = Math.max(0, this.availableFrames - overflow);
      this.overruns += 1;
    }

    for (let i = 0; i < frameCount; i++) {
      const l = ch === 2 ? samples[i * 2] : samples[i];
      const r = ch === 2 ? samples[i * 2 + 1] : samples[i];
      this.left[this.writeIdx] = l;
      this.right[this.writeIdx] = r;
      this.writeIdx = (this.writeIdx + 1) % this.capacityFrames;
    }
    this.availableFrames += frameCount;

    // Clock-drift clamp: trim oldest excess frames down to targetFrames if buffer exceeds maxFrames
    if (this.availableFrames > this.maxFrames) {
      const excess = this.availableFrames - this.targetFrames;
      this.readIdx = (this.readIdx + excess) % this.capacityFrames;
      this.availableFrames -= excess;
      this.droppedDriftFrames += excess;
    }

    if (!this.primed && this.availableFrames >= this.targetFrames) {
      this.primed = true;
    }
  }

  public pullStereo(outLeft: Float32Array, outRight: Float32Array): void {
    const frames = Math.min(outLeft.length, outRight.length);
    if (!this.primed || this.availableFrames < frames) {
      if (this.primed && this.availableFrames < frames) {
        this.underruns += 1;
        this.primed = false;
      }
      // Smooth exponential fade-out from last sample to 0 to eliminate harsh clicks
      let l = this.lastOutL;
      let r = this.lastOutR;
      for (let i = 0; i < frames; i++) {
        l *= 0.92;
        r *= 0.92;
        outLeft[i] = Math.abs(l) < 1e-6 ? 0 : l;
        outRight[i] = Math.abs(r) < 1e-6 ? 0 : r;
      }
      this.lastOutL = outLeft[frames - 1] ?? 0;
      this.lastOutR = outRight[frames - 1] ?? 0;
      return;
    }

    for (let i = 0; i < frames; i++) {
      outLeft[i] = this.left[this.readIdx];
      outRight[i] = this.right[this.readIdx];
      this.readIdx = (this.readIdx + 1) % this.capacityFrames;
    }
    this.availableFrames -= frames;
    this.lastOutL = outLeft[frames - 1] ?? 0;
    this.lastOutR = outRight[frames - 1] ?? 0;
  }

  public getStats(): WorkletRingStats {
    return {
      bufferMs: Math.round((this.availableFrames / this.sampleRate) * 10000) / 10,
      bufferedFrames: this.availableFrames,
      underruns: this.underruns,
      overruns: this.overruns,
      droppedDriftFrames: this.droppedDriftFrames,
    };
  }
}

/**
 * Decodes either binary `pcmFloat32` (preferred, zero-Base64) or legacy `pcmFloat32Base64`
 * into an interleaved Float32Array with explicit channel count.
 */
export function decodeWasapiChunkToFloat32(chunk: WasapiAudioChunkPayload): {
  readonly samples: Float32Array;
  readonly channels: number;
} | null {
  const channels = Math.max(1, chunk.channels ?? 1);
  if (chunk.pcmFloat32 instanceof Float32Array && chunk.pcmFloat32.length > 0) {
    return { samples: chunk.pcmFloat32, channels };
  }
  if (chunk.pcmFloat32Base64) {
    const binary = atob(chunk.pcmFloat32Base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const samples = new Float32Array(bytes.buffer);
    if (samples.length > 0) {
      return { samples, channels };
    }
  }
  return null;
}

/**
 * Selects adaptive Opus stereo bitrate for Device Sound while prioritizing audio
 * stability over screen-video quality:
 * - Video Tiers 3 & 2: full 128 kbps stereo
 * - Video Tier 1 (or 5–8% loss): 96 kbps stereo
 * - Video Tier 0 with severe loss (>8%) or RTT (>400 ms): 64 kbps stereo floor
 */
export function selectAdaptiveDeviceAudioBitrate(params: {
  readonly videoTier: VideoQualityTier;
  readonly packetLossPercent: number | null;
  readonly rttMs: number | null;
}): number {
  const loss = params.packetLossPercent ?? 0;
  const rtt = params.rttMs ?? 0;
  if (params.videoTier === 0 && (loss > 8 || rtt > 400)) {
    return DEVICE_AUDIO_CONFIG.lowBandwidthBitrateBps;
  }
  if (params.videoTier <= 1 || loss > 5 || rtt > 280) {
    return DEVICE_AUDIO_CONFIG.balancedBitrateBps;
  }
  return DEVICE_AUDIO_CONFIG.targetBitrateBps;
}

/**
 * Scoped SDP Opus stereo tuning for `deviceAudio` m-lines ONLY.
 * Matches only audio m-sections whose `a=msid:` or `a=mid:` belongs to the
 * Device Sound stream, leaving Microphone and Peer Group Audio m-lines untouched.
 */
export function configureOpusStereoForDeviceAudioSdp(
  sdp: string,
  options: {
    readonly deviceAudioStreamIds?: readonly string[];
    readonly deviceAudioMids?: readonly string[];
    readonly maxAverageBitrate?: number;
  }
): string {
  if (!sdp) return sdp;
  const streamIds = new Set(
    (options.deviceAudioStreamIds ?? []).filter((id) => Boolean(id))
  );
  const mids = new Set(
    (options.deviceAudioMids ?? []).filter((m) => Boolean(m))
  );
  if (streamIds.size === 0 && mids.size === 0) {
    return sdp;
  }

  const targetBitrate = Math.max(
    64_000,
    Math.min(256_000, Math.round(options.maxAverageBitrate ?? DEVICE_AUDIO_CONFIG.targetBitrateBps))
  );
  const lineEnding = sdp.includes('\r\n') ? '\r\n' : '\n';
  const sections = sdp.split(/(?=^m=)/m);

  const updated = sections.map((section) => {
    if (!section.startsWith('m=audio ')) {
      return section;
    }

    const lines = section.split(/\r?\n/);
    let matchesDeviceAudio = false;
    let opusPayloadType: string | null = null;

    for (const line of lines) {
      if (line.startsWith('a=mid:')) {
        const mid = line.slice(6).trim();
        if (mids.has(mid)) matchesDeviceAudio = true;
      } else if (line.startsWith('a=msid:')) {
        const msidParts = line.slice(7).trim().split(/\s+/);
        for (const part of msidParts) {
          if (streamIds.has(part)) {
            matchesDeviceAudio = true;
          }
        }
      } else if (line.startsWith('a=rtpmap:')) {
        const m = /^a=rtpmap:(\d+)\s+opus\/48000\/2/i.exec(line);
        if (m) opusPayloadType = m[1];
      }
    }

    if (!matchesDeviceAudio || !opusPayloadType) {
      return section;
    }

    const fmtpPrefix = `a=fmtp:${opusPayloadType} `;
    let foundFmtp = false;
    const nextLines = lines.map((line) => {
      if (!line.startsWith(fmtpPrefix)) return line;
      foundFmtp = true;
      const paramStr = line.slice(fmtpPrefix.length).trim();
      const kv = new Map<string, string>();
      if (paramStr.length > 0) {
        for (const part of paramStr.split(';')) {
          const trimmed = part.trim();
          if (!trimmed) continue;
          const eqIdx = trimmed.indexOf('=');
          if (eqIdx > 0) {
            kv.set(trimmed.slice(0, eqIdx).trim(), trimmed.slice(eqIdx + 1).trim());
          }
        }
      }
      kv.set('stereo', '1');
      kv.set('sprop-stereo', '1');
      kv.set('maxaveragebitrate', String(targetBitrate));
      kv.set('useinbandfec', '1');
      kv.set('usedtx', '0');

      const serialized = Array.from(kv.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join(';');
      return `${fmtpPrefix}${serialized}`;
    });

    if (!foundFmtp) {
      const rtpmapIdx = nextLines.findIndex((l) =>
        l.startsWith(`a=rtpmap:${opusPayloadType} `)
      );
      const inserted = `${fmtpPrefix}minptime=10;stereo=1;sprop-stereo=1;maxaveragebitrate=${targetBitrate};useinbandfec=1;usedtx=0`;
      if (rtpmapIdx >= 0) {
        nextLines.splice(rtpmapIdx + 1, 0, inserted);
      } else {
        nextLines.push(inserted);
      }
    }

    return nextLines.join(lineEnding);
  });

  return updated.join('');
}
