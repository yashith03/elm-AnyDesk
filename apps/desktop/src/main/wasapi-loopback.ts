import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import type { WebContents } from 'electron';
import type {
  WasapiAudioChunkPayload,
  WasapiEndpointProbeResult,
} from '../shared/bridge';

const ELMA_MAGIC = Buffer.from('ELMA', 'ascii');
const BINARY_HEADER_BYTES = 24;

export class WasapiLoopbackManager {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private readonly binaryPath: string;

  constructor(binaryPath?: string) {
    this.binaryPath =
      binaryPath || path.join(__dirname, '../native/wasapi-loopback.exe');
  }

  public async probeEndpoint(): Promise<WasapiEndpointProbeResult> {
    return new Promise((resolve) => {
      const child = spawn(this.binaryPath, ['--probe'], {
        windowsHide: true,
      });

      let stdoutData = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutData += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        resolve({
          ok: false,
          endpointId: '',
          sampleRate: 0,
          channels: 0,
          bitsPerSample: 0,
          error: err.message,
        });
      });

      child.on('close', () => {
        const line = stdoutData.trim().split(/\r?\n/)[0] || '';
        try {
          const parsed = JSON.parse(line) as {
            ok?: boolean;
            endpointId?: string;
            sampleRate?: number;
            channels?: number;
            bitsPerSample?: number;
            stage?: string;
            hresult?: number;
          };
          if (parsed.ok) {
            resolve({
              ok: true,
              endpointId: parsed.endpointId || 'default-render',
              sampleRate: parsed.sampleRate || 48000,
              channels: parsed.channels || 2,
              bitsPerSample: parsed.bitsPerSample || 32,
            });
          } else {
            resolve({
              ok: false,
              endpointId: '',
              sampleRate: 0,
              channels: 0,
              bitsPerSample: 0,
              error: `Stage=${parsed.stage ?? 'unknown'} HRESULT=${parsed.hresult ?? -1}`,
            });
          }
        } catch (err) {
          resolve({
            ok: false,
            endpointId: '',
            sampleRate: 0,
            channels: 0,
            bitsPerSample: 0,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    });
  }

  public async startCapture(
    targetWebContents: WebContents,
    options: { playTestTone: boolean }
  ): Promise<WasapiEndpointProbeResult> {
    this.stopCapture();

    const args: string[] = ['--binary-chunks'];
    if (options.playTestTone) {
      args.push('--play-test-tone');
    }

    return new Promise((resolve) => {
      let resolved = false;
      let binaryMode = false;
      let pendingBuf: Buffer = Buffer.alloc(0);

      const child = spawn(this.binaryPath, args, {
        windowsHide: true,
      });
      this.proc = child;

      const drainBinaryFrames = () => {
        while (pendingBuf.length >= BINARY_HEADER_BYTES) {
          const magicIdx = pendingBuf.indexOf(ELMA_MAGIC);
          if (magicIdx < 0) {
            // Retain trailing 3 bytes in case magic spans chunk boundary
            pendingBuf =
              pendingBuf.length > 3
                ? pendingBuf.subarray(pendingBuf.length - 3)
                : pendingBuf;
            return;
          }
          if (magicIdx > 0) {
            pendingBuf = pendingBuf.subarray(magicIdx);
            if (pendingBuf.length < BINARY_HEADER_BYTES) return;
          }

          const sampleRate = pendingBuf.readUInt32LE(4) || 48000;
          const channels = Math.max(1, pendingBuf.readUInt16LE(8) || 2);
          const frames = pendingBuf.readUInt16LE(10) || 960;
          const rmsLeft = pendingBuf.readFloatLE(12);
          const rmsRight = pendingBuf.readFloatLE(16);
          const peak = pendingBuf.readFloatLE(20);
          const pcmBytes = frames * channels * 4;
          const totalFrameBytes = BINARY_HEADER_BYTES + pcmBytes;

          if (pendingBuf.length < totalFrameBytes) {
            return;
          }

          // Copy into an aligned ArrayBuffer so Float32Array view is always 4-byte aligned
          const aligned = Buffer.allocUnsafe(pcmBytes);
          pendingBuf.copy(aligned, 0, BINARY_HEADER_BYTES, totalFrameBytes);
          pendingBuf = pendingBuf.subarray(totalFrameBytes);

          if (!targetWebContents.isDestroyed()) {
            const pcmFloat32 = new Float32Array(
              aligned.buffer,
              aligned.byteOffset,
              frames * channels
            );
            const rms = Math.sqrt(
              (rmsLeft * rmsLeft + rmsRight * rmsRight) / 2
            );
            const payload: WasapiAudioChunkPayload = {
              sampleRate,
              channels,
              frames,
              rms,
              rmsLeft,
              rmsRight,
              peak,
              pcmFloat32,
            };
            targetWebContents.send('elm:wasapi-loopback-chunk', payload);
          }
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        pendingBuf =
          pendingBuf.length === 0 ? chunk : Buffer.concat([pendingBuf, chunk]);

        if (!binaryMode) {
          const newlineIdx = pendingBuf.indexOf(0x0a); // '\n'
          if (newlineIdx < 0) return;
          const headerLine = pendingBuf
            .subarray(0, newlineIdx)
            .toString('utf8')
            .trim();
          pendingBuf = pendingBuf.subarray(newlineIdx + 1);

          try {
            const msg = JSON.parse(headerLine) as {
              type: string;
              endpointId?: string;
              sampleRate?: number;
              channels?: number;
              bitsPerSample?: number;
              binaryChunks?: boolean;
              stage?: string;
              hresult?: number;
              message?: string;
            };

            if (msg.type === 'started') {
              binaryMode = Boolean(msg.binaryChunks);
              if (!resolved) {
                resolved = true;
                resolve({
                  ok: true,
                  endpointId: msg.endpointId || 'default-render',
                  sampleRate: msg.sampleRate || 48000,
                  channels: msg.channels || 2,
                  bitsPerSample: msg.bitsPerSample || 32,
                });
              }
              if (binaryMode && pendingBuf.length > 0) {
                drainBinaryFrames();
              }
            } else if (msg.type === 'error' && !resolved) {
              resolved = true;
              resolve({
                ok: false,
                endpointId: '',
                sampleRate: 0,
                channels: 0,
                bitsPerSample: 0,
                error:
                  msg.message ||
                  `Stage=${msg.stage ?? 'unknown'} HRESULT=${msg.hresult ?? -1}`,
              });
            }
          } catch {
            // Ignore malformed header line
          }
        } else {
          drainBinaryFrames();
        }
      });

      child.on('error', (err) => {
        if (!resolved) {
          resolved = true;
          resolve({
            ok: false,
            endpointId: '',
            sampleRate: 0,
            channels: 0,
            bitsPerSample: 0,
            error: err.message,
          });
        }
      });

      child.on('close', () => {
        if (this.proc === child) {
          this.proc = null;
        }
        if (!resolved) {
          resolved = true;
          resolve({
            ok: false,
            endpointId: '',
            sampleRate: 0,
            channels: 0,
            bitsPerSample: 0,
            error: 'WASAPI helper process exited before starting.',
          });
        }
      });
    });
  }

  public stopCapture(): void {
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // Ignore kill error
      }
      this.proc = null;
    }
  }
}
