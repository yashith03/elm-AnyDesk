using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace ElmAnyDesk.Native
{
    internal enum EDataFlow
    {
        eRender = 0,
        eCapture = 1,
        eAll = 2
    }

    internal enum ERole
    {
        eConsole = 0,
        eMultimedia = 1,
        eCommunications = 2
    }

    [ComImport]
    [Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    internal class MMDeviceEnumeratorComObject
    {
    }

    [ComImport]
    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDeviceEnumerator
    {
        [PreserveSig]
        int EnumAudioEndpoints(EDataFlow dataFlow, uint dwStateMask, out IntPtr ppDevices);

        [PreserveSig]
        int GetDefaultAudioEndpoint(EDataFlow dataFlow, ERole role, out IMMDevice ppEndpoint);

        [PreserveSig]
        int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string pwstrId, out IMMDevice ppDevice);

        [PreserveSig]
        int RegisterEndpointNotificationCallback(IntPtr pClient);

        [PreserveSig]
        int UnregisterEndpointNotificationCallback(IntPtr pClient);
    }

    [ComImport]
    [Guid("D666063F-1587-4E43-81F1-B948E807363F")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDevice
    {
        [PreserveSig]
        int Activate(ref Guid iid, uint dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);

        [PreserveSig]
        int OpenPropertyStore(uint stgmAccess, out IntPtr ppProperties);

        [PreserveSig]
        int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);

        [PreserveSig]
        int GetState(out uint pdwState);
    }

    [ComImport]
    [Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioClient
    {
        [PreserveSig]
        int Initialize(int ShareMode, uint StreamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, IntPtr AudioSessionGuid);

        [PreserveSig]
        int GetBufferSize(out uint pNumBufferFrames);

        [PreserveSig]
        int GetStreamLatency(out long phnsLatency);

        [PreserveSig]
        int GetCurrentPadding(out uint pNumPaddingFrames);

        [PreserveSig]
        int IsFormatSupported(int ShareMode, IntPtr pFormat, out IntPtr ppClosestMatch);

        [PreserveSig]
        int GetMixFormat(out IntPtr ppDeviceFormat);

        [PreserveSig]
        int GetDevicePeriod(out long phnsDefaultDevicePeriod, out long phnsMinimumDevicePeriod);

        [PreserveSig]
        int Start();

        [PreserveSig]
        int Stop();

        [PreserveSig]
        int Reset();

        [PreserveSig]
        int SetEventHandle(IntPtr eventHandle);

        [PreserveSig]
        int GetService(ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
    }

    [ComImport]
    [Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioCaptureClient
    {
        [PreserveSig]
        int GetBuffer(out IntPtr ppData, out uint pNumFramesToRead, out uint pdwFlags, out ulong pu64DevicePosition, out ulong pu64QPCPosition);

        [PreserveSig]
        int ReleaseBuffer(uint NumFramesRead);

        [PreserveSig]
        int GetNextPacketSize(out uint pNumFramesInNextPacket);
    }

    [ComImport]
    [Guid("F294ACFC-3146-4483-A7BF-ADDCA7C260E2")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioRenderClient
    {
        [PreserveSig]
        int GetBuffer(uint NumFramesRequested, out IntPtr ppData);

        [PreserveSig]
        int ReleaseBuffer(uint NumFramesWritten, uint dwFlags);
    }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    internal struct WAVEFORMATEX
    {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    internal static class Program
    {
        private const int AUDCLNT_SHAREMODE_SHARED = 0;
        private const uint AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000;
        private const uint AUDCLNT_BUFFERFLAGS_SILENT = 0x2;
        private const uint CLSCTX_ALL = 23;
        private const ushort WAVE_FORMAT_PCM = 1;
        private const ushort WAVE_FORMAT_IEEE_FLOAT = 3;
        private const ushort WAVE_FORMAT_EXTENSIBLE = 0xFFFE;
        private static readonly Guid KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = new Guid("00000003-0000-0010-8000-00aa00389b71");

        private static Guid IID_IAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
        private static Guid IID_IAudioCaptureClient = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");
        private static Guid IID_IAudioRenderClient = new Guid("F294ACFC-3146-4483-A7BF-ADDCA7C260E2");

        // Transparent soft-knee limiter: bit-exact up to 0.92, smoothly asymptotes below 0.98
        private static float SoftLimit(float x)
        {
            float abs = Math.Abs(x);
            if (abs <= 0.92f) return x;
            float excess = abs - 0.92f;
            float limited = 0.92f + 0.06f * (float)Math.Tanh(excess / 0.06f);
            return x < 0.0f ? -limited : limited;
        }

        private static bool IsFloatFormat(IntPtr mixFormatPtr, WAVEFORMATEX fmt)
        {
            if (fmt.wFormatTag == WAVE_FORMAT_IEEE_FLOAT) return true;
            if (fmt.wFormatTag == WAVE_FORMAT_EXTENSIBLE && fmt.cbSize >= 22)
            {
                byte[] guidBytes = new byte[16];
                // WAVEFORMATEXTENSIBLE: SubFormat starts at offset 24 (18 bytes WAVEFORMATEX + 2 wValidBitsPerSample + 4 dwChannelMask)
                Marshal.Copy(new IntPtr(mixFormatPtr.ToInt64() + 24), guidBytes, 0, 16);
                Guid subFormat = new Guid(guidBytes);
                return subFormat == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
            }
            return false;
        }

        [STAThread]
        public static int Main(string[] args)
        {
            Console.OutputEncoding = Encoding.UTF8;
            bool probeOnly = false;
            bool playTestTone = false;
            bool binaryChunks = false;
            int durationMs = 0;

            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--probe") probeOnly = true;
                else if (args[i] == "--play-test-tone") playTestTone = true;
                else if (args[i] == "--binary-chunks") binaryChunks = true;
                else if (args[i] == "--duration-ms" && i + 1 < args.Length)
                {
                    int.TryParse(args[++i], out durationMs);
                }
            }

            try
            {
                var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
                IMMDevice device;
                int hr = enumerator.GetDefaultAudioEndpoint(EDataFlow.eRender, ERole.eConsole, out device);
                if (hr != 0 || device == null)
                {
                    Console.WriteLine("{\"type\":\"error\",\"stage\":\"GetDefaultAudioEndpoint\",\"hresult\":" + hr + "}");
                    return 1;
                }

                string endpointId;
                device.GetId(out endpointId);

                object audioClientObj;
                hr = device.Activate(ref IID_IAudioClient, CLSCTX_ALL, IntPtr.Zero, out audioClientObj);
                if (hr != 0 || audioClientObj == null)
                {
                    Console.WriteLine("{\"type\":\"error\",\"stage\":\"Activate_IAudioClient\",\"hresult\":" + hr + "}");
                    return 1;
                }

                var audioClient = (IAudioClient)audioClientObj;
                IntPtr mixFormatPtr;
                hr = audioClient.GetMixFormat(out mixFormatPtr);
                if (hr != 0 || mixFormatPtr == IntPtr.Zero)
                {
                    Console.WriteLine("{\"type\":\"error\",\"stage\":\"GetMixFormat\",\"hresult\":" + hr + "}");
                    return 1;
                }

                WAVEFORMATEX fmt = (WAVEFORMATEX)Marshal.PtrToStructure(mixFormatPtr, typeof(WAVEFORMATEX));

                if (probeOnly)
                {
                    Console.WriteLine(
                        "{\"type\":\"probe\",\"ok\":true,\"endpointId\":\"" + EscapeJson(endpointId ?? "") +
                        "\",\"sampleRate\":" + fmt.nSamplesPerSec +
                        ",\"channels\":" + fmt.nChannels +
                        ",\"bitsPerSample\":" + fmt.wBitsPerSample +
                        ",\"blockAlign\":" + fmt.nBlockAlign + "}"
                    );
                    Marshal.FreeCoTaskMem(mixFormatPtr);
                    return 0;
                }

                // Initialize WASAPI Loopback Capture Client (50ms buffer = 500,000 hns for lower latency)
                hr = audioClient.Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_LOOPBACK,
                    500000,
                    0,
                    mixFormatPtr,
                    IntPtr.Zero
                );
                if (hr != 0)
                {
                    Console.WriteLine("{\"type\":\"error\",\"stage\":\"Initialize_Loopback\",\"hresult\":" + hr + "}");
                    Marshal.FreeCoTaskMem(mixFormatPtr);
                    return 1;
                }

                object captureObj;
                hr = audioClient.GetService(ref IID_IAudioCaptureClient, out captureObj);
                if (hr != 0 || captureObj == null)
                {
                    Console.WriteLine("{\"type\":\"error\",\"stage\":\"GetService_IAudioCaptureClient\",\"hresult\":" + hr + "}");
                    Marshal.FreeCoTaskMem(mixFormatPtr);
                    return 1;
                }
                var captureClient = (IAudioCaptureClient)captureObj;

                // Optional companion WASAPI Render Client on the same endpoint
                // Plays a gentle non-sensitive 440Hz test tone (or zero-amplitude keepalive)
                // so Windows WASAPI loopback always delivers active packets even if no other app is playing sound.
                IAudioClient renderAudioClient = null;
                IAudioRenderClient renderClient = null;
                uint renderBufferFrames = 0;
                double tonePhase = 0.0;

                object renderAudioObj;
                if (device.Activate(ref IID_IAudioClient, CLSCTX_ALL, IntPtr.Zero, out renderAudioObj) == 0 && renderAudioObj != null)
                {
                    renderAudioClient = (IAudioClient)renderAudioObj;
                    if (renderAudioClient.Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 1000000, 0, mixFormatPtr, IntPtr.Zero) == 0)
                    {
                        renderAudioClient.GetBufferSize(out renderBufferFrames);
                        object renderServiceObj;
                        if (renderAudioClient.GetService(ref IID_IAudioRenderClient, out renderServiceObj) == 0 && renderServiceObj != null)
                        {
                            renderClient = (IAudioRenderClient)renderServiceObj;
                            renderAudioClient.Start();
                        }
                    }
                }

                hr = audioClient.Start();
                if (hr != 0)
                {
                    Console.WriteLine("{\"type\":\"error\",\"stage\":\"Start_Loopback\",\"hresult\":" + hr + "}");
                    Marshal.FreeCoTaskMem(mixFormatPtr);
                    return 1;
                }

                int channels = Math.Max(1, (int)fmt.nChannels);
                int bytesPerSample = Math.Max(2, fmt.wBitsPerSample / 8);
                int sampleRate = (int)fmt.nSamplesPerSec;
                bool isFloat = IsFloatFormat(mixFormatPtr, fmt);
                const int outputChannels = 2;

                Console.WriteLine(
                    "{\"type\":\"started\",\"endpointId\":\"" + EscapeJson(endpointId ?? "") +
                    "\",\"sampleRate\":" + fmt.nSamplesPerSec +
                    ",\"channels\":" + outputChannels +
                    ",\"sourceChannels\":" + channels +
                    ",\"bitsPerSample\":" + fmt.wBitsPerSample +
                    ",\"isFloat\":" + (isFloat ? "true" : "false") +
                    ",\"binaryChunks\":" + (binaryChunks ? "true" : "false") +
                    ",\"playTestTone\":" + (playTestTone ? "true" : "false") + "}"
                );
                Console.Out.Flush();

                Stream rawStdout = Console.OpenStandardOutput();

                // Stereo interleaved float32 chunk accumulator (20ms at endpoint sampleRate, e.g. 960 frames @ 48kHz)
                int targetChunkFrames = Math.Max(128, (sampleRate * 20) / 1000);
                float[] stereoChunk = new float[targetChunkFrames * outputChannels];
                byte[] binaryFrame = new byte[24 + (targetChunkFrames * outputChannels * 4)];
                // Magic header: 'ELMA'
                binaryFrame[0] = (byte)'E';
                binaryFrame[1] = (byte)'L';
                binaryFrame[2] = (byte)'M';
                binaryFrame[3] = (byte)'A';

                int chunkFrameIndex = 0;
                double sumSquaresL = 0.0;
                double sumSquaresR = 0.0;
                float peak = 0.0f;
                double tonePhaseRight = 0.0;

                DateTime startTime = DateTime.UtcNow;

                while (true)
                {
                    if (durationMs > 0 && (DateTime.UtcNow - startTime).TotalMilliseconds >= durationMs)
                    {
                        break;
                    }

                    // Feed render client (stereo 440Hz Left / 660Hz Right chime when playTestTone is true, or silent keepalive)
                    if (renderAudioClient != null && renderClient != null && isFloat && bytesPerSample == 4)
                    {
                        uint padding;
                        if (renderAudioClient.GetCurrentPadding(out padding) == 0)
                        {
                            uint avail = renderBufferFrames > padding ? renderBufferFrames - padding : 0;
                            uint toWrite = Math.Min(avail, (uint)(sampleRate / 25));
                            if (toWrite > 0)
                            {
                                IntPtr renderBuf;
                                if (renderClient.GetBuffer(toWrite, out renderBuf) == 0 && renderBuf != IntPtr.Zero)
                                {
                                    float[] tempRender = new float[toWrite * channels];
                                    double phaseIncL = 2.0 * Math.PI * 440.0 / sampleRate;
                                    double phaseIncR = 2.0 * Math.PI * 660.0 / sampleRate;
                                    for (int f = 0; f < toWrite; f++)
                                    {
                                        float sampleL = playTestTone ? (float)(Math.Sin(tonePhase) * 0.18) : 0.0f;
                                        float sampleR = playTestTone ? (float)(Math.Sin(tonePhaseRight) * 0.18) : 0.0f;
                                        tonePhase += phaseIncL;
                                        tonePhaseRight += phaseIncR;
                                        if (tonePhase > 2.0 * Math.PI) tonePhase -= 2.0 * Math.PI;
                                        if (tonePhaseRight > 2.0 * Math.PI) tonePhaseRight -= 2.0 * Math.PI;
                                        for (int c = 0; c < channels; c++)
                                        {
                                            tempRender[f * channels + c] = (c == 0) ? sampleL : (c == 1 ? sampleR : 0.0f);
                                        }
                                    }
                                    Marshal.Copy(tempRender, 0, renderBuf, tempRender.Length);
                                    renderClient.ReleaseBuffer(toWrite, playTestTone ? 0u : AUDCLNT_BUFFERFLAGS_SILENT);
                                }
                            }
                        }
                    }

                    uint packetSize = 0;
                    hr = captureClient.GetNextPacketSize(out packetSize);
                    if (hr != 0) break;

                    while (packetSize > 0)
                    {
                        IntPtr dataPtr;
                        uint numFrames;
                        uint flags;
                        ulong devPos;
                        ulong qpcPos;

                        hr = captureClient.GetBuffer(out dataPtr, out numFrames, out flags, out devPos, out qpcPos);
                        if (hr != 0) break;

                        bool isSilent = (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0;
                        int totalSamples = (int)numFrames * channels;

                        if (numFrames > 0)
                        {
                            float[] packetFloats = new float[totalSamples];
                            if (!isSilent && dataPtr != IntPtr.Zero)
                            {
                                if (isFloat && bytesPerSample == 4)
                                {
                                    Marshal.Copy(dataPtr, packetFloats, 0, totalSamples);
                                }
                                else if (bytesPerSample == 2)
                                {
                                    short[] pcm16 = new short[totalSamples];
                                    Marshal.Copy(dataPtr, pcm16, 0, totalSamples);
                                    for (int i = 0; i < totalSamples; i++)
                                    {
                                        packetFloats[i] = pcm16[i] / 32768.0f;
                                    }
                                }
                                else if (bytesPerSample == 3)
                                {
                                    byte[] pcm24 = new byte[totalSamples * 3];
                                    Marshal.Copy(dataPtr, pcm24, 0, pcm24.Length);
                                    for (int i = 0; i < totalSamples; i++)
                                    {
                                        int b0 = pcm24[i * 3];
                                        int b1 = pcm24[i * 3 + 1];
                                        int b2 = (sbyte)pcm24[i * 3 + 2];
                                        int val = (b2 << 16) | (b1 << 8) | b0;
                                        packetFloats[i] = val / 8388608.0f;
                                    }
                                }
                                else if (!isFloat && bytesPerSample == 4)
                                {
                                    int[] pcm32 = new int[totalSamples];
                                    Marshal.Copy(dataPtr, pcm32, 0, totalSamples);
                                    for (int i = 0; i < totalSamples; i++)
                                    {
                                        packetFloats[i] = (float)(pcm32[i] / 2147483648.0);
                                    }
                                }
                            }

                            for (int f = 0; f < numFrames; f++)
                            {
                                float left = 0.0f;
                                float right = 0.0f;
                                if (!isSilent)
                                {
                                    int baseIdx = f * channels;
                                    if (channels == 1)
                                    {
                                        left = packetFloats[baseIdx];
                                        right = left;
                                    }
                                    else if (channels == 2)
                                    {
                                        left = packetFloats[baseIdx];
                                        right = packetFloats[baseIdx + 1];
                                    }
                                    else
                                    {
                                        // ITU-R BS.775 stereo folddown for 5.1/7.1 endpoints (FL, FR, FC, LFE, BL, BR, [SL, SR])
                                        float fl = packetFloats[baseIdx];
                                        float fr = packetFloats[baseIdx + 1];
                                        float fc = channels > 2 ? packetFloats[baseIdx + 2] : 0.0f;
                                        float bl = channels > 4 ? packetFloats[baseIdx + 4] : 0.0f;
                                        float br = channels > 5 ? packetFloats[baseIdx + 5] : 0.0f;
                                        float sl = channels > 6 ? packetFloats[baseIdx + 6] : 0.0f;
                                        float sr = channels > 7 ? packetFloats[baseIdx + 7] : 0.0f;
                                        left = fl + 0.70710678f * fc + 0.70710678f * (bl + sl);
                                        right = fr + 0.70710678f * fc + 0.70710678f * (br + sr);
                                    }
                                }

                                left = SoftLimit(left);
                                right = SoftLimit(right);

                                float absL = Math.Abs(left);
                                float absR = Math.Abs(right);
                                if (absL > peak) peak = absL;
                                if (absR > peak) peak = absR;
                                sumSquaresL += (double)left * left;
                                sumSquaresR += (double)right * right;

                                int outIdx = chunkFrameIndex * outputChannels;
                                stereoChunk[outIdx] = left;
                                stereoChunk[outIdx + 1] = right;
                                chunkFrameIndex++;

                                if (chunkFrameIndex >= targetChunkFrames)
                                {
                                    float rmsL = (float)Math.Sqrt(sumSquaresL / targetChunkFrames);
                                    float rmsR = (float)Math.Sqrt(sumSquaresR / targetChunkFrames);
                                    float rms = (float)Math.Sqrt((sumSquaresL + sumSquaresR) / (targetChunkFrames * 2));

                                    if (binaryChunks)
                                    {
                                        Buffer.BlockCopy(BitConverter.GetBytes((uint)sampleRate), 0, binaryFrame, 4, 4);
                                        Buffer.BlockCopy(BitConverter.GetBytes((ushort)outputChannels), 0, binaryFrame, 8, 2);
                                        Buffer.BlockCopy(BitConverter.GetBytes((ushort)targetChunkFrames), 0, binaryFrame, 10, 2);
                                        Buffer.BlockCopy(BitConverter.GetBytes(rmsL), 0, binaryFrame, 12, 4);
                                        Buffer.BlockCopy(BitConverter.GetBytes(rmsR), 0, binaryFrame, 16, 4);
                                        Buffer.BlockCopy(BitConverter.GetBytes(peak), 0, binaryFrame, 20, 4);
                                        Buffer.BlockCopy(stereoChunk, 0, binaryFrame, 24, targetChunkFrames * outputChannels * 4);
                                        rawStdout.Write(binaryFrame, 0, binaryFrame.Length);
                                        rawStdout.Flush();
                                    }
                                    else
                                    {
                                        byte[] rawBytes = new byte[targetChunkFrames * outputChannels * 4];
                                        Buffer.BlockCopy(stereoChunk, 0, rawBytes, 0, rawBytes.Length);
                                        string b64 = Convert.ToBase64String(rawBytes);

                                        Console.WriteLine(
                                            "{\"type\":\"chunk\",\"sampleRate\":" + sampleRate +
                                            ",\"channels\":" + outputChannels +
                                            ",\"frames\":" + targetChunkFrames +
                                            ",\"rms\":" + rms.ToString("F6", System.Globalization.CultureInfo.InvariantCulture) +
                                            ",\"rmsLeft\":" + rmsL.ToString("F6", System.Globalization.CultureInfo.InvariantCulture) +
                                            ",\"rmsRight\":" + rmsR.ToString("F6", System.Globalization.CultureInfo.InvariantCulture) +
                                            ",\"peak\":" + peak.ToString("F6", System.Globalization.CultureInfo.InvariantCulture) +
                                            ",\"pcmFloat32Base64\":\"" + b64 + "\"}"
                                        );
                                        Console.Out.Flush();
                                    }

                                    chunkFrameIndex = 0;
                                    sumSquaresL = 0.0;
                                    sumSquaresR = 0.0;
                                    peak = 0.0f;
                                }
                            }
                        }

                        captureClient.ReleaseBuffer(numFrames);
                        hr = captureClient.GetNextPacketSize(out packetSize);
                        if (hr != 0) break;
                    }

                    Thread.Sleep(5);
                }

                audioClient.Stop();
                if (renderAudioClient != null) renderAudioClient.Stop();
                Marshal.FreeCoTaskMem(mixFormatPtr);
                return 0;
            }
            catch (Exception ex)
            {
                Console.WriteLine("{\"type\":\"error\",\"stage\":\"exception\",\"message\":\"" + EscapeJson(ex.Message) + "\"}");
                return 1;
            }
        }

        private static string EscapeJson(string s)
        {
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "").Replace("\n", " ");
        }
    }
}
