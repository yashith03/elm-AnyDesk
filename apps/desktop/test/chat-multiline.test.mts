import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ApprovedSessionSummary } from '@elm/protocol';
import {
  CHAT_TEXTAREA_MAX_HEIGHT_PX,
  CHAT_TEXTAREA_MIN_HEIGHT_PX,
  computeChatTextareaHeightPx,
  normalizeChatMessageText,
  prepareChatMessageForSend,
  shouldSubmitChatComposerKeyDown,
} from '../src/shared/chat-multiline.ts';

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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');

test('Enter sends message while Shift+Enter, IME composition, and modified Enter do not submit', () => {
  assert.equal(
    shouldSubmitChatComposerKeyDown({ key: 'Enter', shiftKey: false }),
    true
  );
  assert.equal(
    shouldSubmitChatComposerKeyDown({ key: 'Enter', shiftKey: true }),
    false
  );
  assert.equal(
    shouldSubmitChatComposerKeyDown({
      key: 'Enter',
      shiftKey: false,
      isComposing: true,
    }),
    false
  );
  assert.equal(
    shouldSubmitChatComposerKeyDown({
      key: 'Enter',
      shiftKey: false,
      ctrlKey: true,
    }),
    false
  );
  assert.equal(
    shouldSubmitChatComposerKeyDown({
      key: 'Enter',
      shiftKey: false,
      altKey: true,
    }),
    false
  );
  assert.equal(
    shouldSubmitChatComposerKeyDown({
      key: 'Enter',
      shiftKey: false,
      metaKey: true,
    }),
    false
  );
  assert.equal(
    shouldSubmitChatComposerKeyDown({ key: 'a', shiftKey: false }),
    false
  );
});

test('Multiline paste preserves line breaks, paragraphs, tabs, indentation, and normalizes CRLF -> LF', () => {
  const pastedWindows =
    '  Leading space line\r\n\tIndented with tab\r\n\r\nSecond paragraph\rThird line   ';
  const expected =
    '  Leading space line\n\tIndented with tab\n\nSecond paragraph\nThird line   ';

  assert.equal(normalizeChatMessageText(pastedWindows), expected);
  assert.equal(prepareChatMessageForSend(pastedWindows), expected);

  // Whitespace-only messages are rejected
  assert.equal(prepareChatMessageForSend(''), null);
  assert.equal(prepareChatMessageForSend('   \n\t\r\n  '), null);
});

test('Chat textarea auto-resize clamps between min and max height and enables scrolling when capped', () => {
  assert.deepEqual(computeChatTextareaHeightPx(20), {
    heightPx: CHAT_TEXTAREA_MIN_HEIGHT_PX,
    overflowY: 'hidden',
  });
  assert.deepEqual(computeChatTextareaHeightPx(84), {
    heightPx: 84,
    overflowY: 'hidden',
  });
  assert.deepEqual(computeChatTextareaHeightPx(240), {
    heightPx: CHAT_TEXTAREA_MAX_HEIGHT_PX,
    overflowY: 'auto',
  });
});

test('Host and Viewer chat interfaces use multiline <textarea> and render with white-space: pre-wrap', () => {
  const appTsx = fs.readFileSync(
    path.join(desktopDir, 'src/renderer/App.tsx'),
    'utf8'
  );
  const overlayTsx = fs.readFileSync(
    path.join(desktopDir, 'src/renderer/HostOverlayWindows.tsx'),
    'utf8'
  );
  const stylesCss = fs.readFileSync(
    path.join(desktopDir, 'src/renderer/styles.css'),
    'utf8'
  );

  for (const [label, src] of [
    ['App.tsx', appTsx],
    ['HostOverlayWindows.tsx', overlayTsx],
  ] as const) {
    assert.ok(
      src.includes('<textarea') && src.includes('chat-text-input'),
      `${label} must render a multiline <textarea> for chat input`
    );
    assert.ok(
      !src.includes('type="text"\n                          className="code-input chat-text-input"') &&
        !src.includes('type="text"\n              className="code-input chat-text-input"'),
      `${label} must not use single-line <input type="text"> for chat input`
    );
    assert.ok(
      src.includes('shouldSubmitChatComposerKeyDown'),
      `${label} must handle Enter vs Shift+Enter via shouldSubmitChatComposerKeyDown`
    );
    assert.ok(
      src.includes('prepareChatMessageForSend'),
      `${label} must prepare outgoing chat messages without stripping newlines or indentation`
    );
  }

  assert.match(
    stylesCss,
    /\.chat-text\s*\{[^}]*white-space:\s*pre-wrap;[^}]*tab-size:\s*4;/s
  );
  assert.match(
    stylesCss,
    /\.chat-text-input\s*\{[^}]*max-height:\s*140px;[^}]*resize:\s*none;/s
  );
});

test('WebRTC DataChannel preserves exact newlines, paragraphs, tabs, and spacing for text and image captions', async () => {
  const hostSentFrames: string[] = [];
  const guestSentFrames: string[] = [];

  class MockDataChannel {
    readonly label: string;
    readyState: RTCDataChannelState = 'open';
    ordered = true;
    maxPacketLifeTime = null;
    maxRetransmits = null;
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    private readonly sink: string[];
    constructor(label: string, sink: string[]) {
      this.label = label;
      this.sink = sink;
    }
    send(data: string) {
      this.sink.push(data);
    }
    close() {
      this.readyState = 'closed';
    }
  }

  class MockPeerConnection {
    signalingState: RTCSignalingState = 'stable';
    connectionState: RTCPeerConnectionState = 'connected';
    iceConnectionState: RTCIceConnectionState = 'connected';
    remoteDescription: RTCSessionDescription | null = null;
    localDescription: RTCSessionDescription | null = null;
    ondatachannel: ((ev: { channel: MockDataChannel }) => void) | null = null;
    createDataChannel(label: string) {
      return new MockDataChannel(label, hostSentFrames);
    }
    getSenders() {
      return [];
    }
    getTransceivers() {
      return [];
    }
    async createOffer() {
      return { type: 'offer' as const, sdp: 'v=0' };
    }
    async setLocalDescription(d: RTCSessionDescriptionInit) {
      this.localDescription = d as RTCSessionDescription;
    }
    async setRemoteDescription(d: RTCSessionDescriptionInit) {
      this.remoteDescription = d as RTCSessionDescription;
    }
    async addIceCandidate() {}
    async getStats() {
      return new Map();
    }
    close() {
      this.connectionState = 'closed';
      this.signalingState = 'closed';
    }
  }

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: {} },
  });
  Object.defineProperty(globalThis, 'RTCPeerConnection', {
    configurable: true,
    value: MockPeerConnection,
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      elmDesktop: {
        sendSessionSignal: async () => ({ ok: true, status: 200, data: {} }),
        pollSessionSignals: async () => ({
          ok: true,
          status: 200,
          data: { signals: [] },
        }),
        recordSessionHeartbeat: async () => ({
          ok: true,
          status: 200,
          data: { ok: true },
        }),
        checkSessionLiveness: async () => ({
          ok: true,
          status: 200,
          data: { alive: true },
        }),
        disconnectActiveSession: async () => ({
          ok: true,
          status: 200,
          data: { disconnected: true },
        }),
        stopWasapiLoopback: async () => ({ ok: true }),
      },
    },
  });

  const { ApprovedWebRtcSessionController } = await import(
    '../src/renderer/webrtc-session.ts'
  );

  const session: ApprovedSessionSummary = {
    sessionId: 'sess-multiline-1',
    inviteId: 'inv-multiline-1',
    hostAccountId: 'acct-host',
    hostFriendCode: 'ELM-HOST-1111',
    hostDisplayName: 'Host User',
    guestAccountId: 'acct-viewer',
    guestFriendCode: 'ELM-VIEW-2222',
    guestDisplayName: 'Viewer User',
    viewers: [
      {
        accountId: 'acct-viewer',
        friendCode: 'ELM-VIEW-2222',
        displayName: 'Viewer User',
        colorSlot: 1,
        joinedAt: new Date().toISOString(),
      },
    ],
    maxViewers: 4,
    hostMediaSelection: {
      screenVideo: false,
      microphoneAudio: false,
      deviceAudio: false,
    },
    createdAt: new Date().toISOString(),
  };

  const hostCtrl = new ApprovedWebRtcSessionController(session, () => {}, {
    mode: 'remote',
    localRole: 'host',
    localAccountId: 'acct-host',
    enableBackgroundLivenessTimer: false,
  });
  const guestCtrl = new ApprovedWebRtcSessionController(session, () => {}, {
    mode: 'remote',
    localRole: 'guest',
    localAccountId: 'acct-viewer',
    enableBackgroundLivenessTimer: false,
  });

  const hostDc = new MockDataChannel('elm-private-chat', hostSentFrames);
  const guestDc = new MockDataChannel('elm-private-chat', guestSentFrames);
  (hostCtrl as unknown as { hostDataChannel: MockDataChannel }).hostDataChannel =
    hostDc;
  (
    hostCtrl as unknown as {
      attachDataChannelHandlers: (ch: MockDataChannel, side: 'host' | 'guest') => void;
    }
  ).attachDataChannelHandlers(hostDc, 'host');
  (
    guestCtrl as unknown as {
      pcGuest: { ondatachannel: (ev: { channel: MockDataChannel }) => void };
    }
  ).pcGuest.ondatachannel({ channel: guestDc });

  // 1. Host -> Viewer multiline text with CRLF, tabs, blank lines, and indentation
  const hostPasted =
    'Line 1\r\n\tLine 2 indented\r\n\r\n  Line 4 after paragraph break';
  const expectedHostText =
    'Line 1\n\tLine 2 indented\n\n  Line 4 after paragraph break';

  const sentFromHost = await hostCtrl.sendChatMessageOverDataChannel({
    sender: 'host',
    text: hostPasted,
    senderDisplayName: 'Host User',
  });
  assert.equal(sentFromHost.text, expectedHostText);
  assert.equal(hostSentFrames.length, 1);

  guestDc.onmessage?.({ data: hostSentFrames[0] });
  const guestSnap = guestCtrl.getSnapshot();
  assert.equal(guestSnap.messages.length, 1);
  assert.equal(guestSnap.messages[0].text, expectedHostText);

  // 2. Viewer -> Host multiline text
  const viewerText = 'Viewer line A\n\n\tViewer line B\n  Viewer line C';
  const sentFromViewer = await guestCtrl.sendChatMessageOverDataChannel({
    sender: 'guest',
    text: viewerText,
    senderDisplayName: 'Viewer User',
  });
  assert.equal(sentFromViewer.text, viewerText);

  // Deliver the chat message frame (skipping chat-delivered ACK frame if earlier)
  const viewerChatFrame = guestSentFrames.find((f) =>
    f.includes(sentFromViewer.messageId)
  );
  assert.ok(viewerChatFrame, 'Expected viewer chat frame on DataChannel');
  hostDc.onmessage?.({ data: viewerChatFrame });
  const hostSnap = hostCtrl.getSnapshot();
  const receivedByHost = hostSnap.messages.find(
    (m) => m.messageId === sentFromViewer.messageId
  );
  assert.ok(receivedByHost);
  assert.equal(receivedByHost.text, viewerText);

  // 3. Multiline image caption preservation
  const captionPasted = 'Screenshot notes:\r\n- Item 1\r\n\t- Subitem 1a';
  const expectedCaption = 'Screenshot notes:\n- Item 1\n\t- Subitem 1a';
  const tinyPngDataUrl =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const startLen = hostSentFrames.length;
  const imgRes = hostCtrl.sendChatImageOverDataChannel({
    sender: 'host',
    senderAccountId: 'acct-host',
    senderDisplayName: 'Host User',
    text: captionPasted,
    mimeType: 'image/png',
    byteLength: 68,
    dataUrl: tinyPngDataUrl,
  });
  assert.equal(imgRes.ok, true);
  if (imgRes.ok) {
    assert.equal(imgRes.message.text, expectedCaption);
  }
  for (let i = startLen; i < hostSentFrames.length; i += 1) {
    guestDc.onmessage?.({ data: hostSentFrames[i] });
  }
  const guestAfterImg = guestCtrl.getSnapshot();
  const receivedImgMsg = guestAfterImg.messages.find(
    (m) => imgRes.ok && m.messageId === imgRes.message.messageId
  );
  assert.ok(receivedImgMsg);
  assert.equal(receivedImgMsg.text, expectedCaption);

  hostCtrl.destroyLocalOnly('user_top_bar_disconnect', 'test_cleanup', {
    silent: true,
  });
  guestCtrl.destroyLocalOnly('user_top_bar_disconnect', 'test_cleanup', {
    silent: true,
  });
});
