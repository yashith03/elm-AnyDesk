import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CHAT_IMAGE_CHUNK_CHARS,
  ChatImageReassemblyBuffer,
  MAX_CHAT_IMAGE_BYTES,
  SUPPORTED_CHAT_IMAGE_MIME_TYPES,
  chunkChatImagePayload,
  extractClipboardImageFromPaste,
  resolvePastedImageFilename,
  validateChatImageAttachment,
} from '../src/shared/chat-attachments.ts';

test('validateChatImageAttachment accepts supported MIME types within 2 MiB limit', () => {
  for (const mimeType of SUPPORTED_CHAT_IMAGE_MIME_TYPES) {
    const res = validateChatImageAttachment({
      mimeType,
      byteLength: 1024,
      dataUrl: `data:${mimeType};base64,AAAA`,
    });
    assert.equal(res.ok, true, `expected ${mimeType} to be accepted`);
  }
});

test('validateChatImageAttachment rejects unsupported MIME types and oversized images with clear errors', () => {
  const badMime = validateChatImageAttachment({
    mimeType: 'image/svg+xml',
    byteLength: 512,
    dataUrl: 'data:image/svg+xml;base64,AAAA',
  });
  assert.equal(badMime.ok, false);
  assert.match(badMime.error, /Unsupported image type/i);

  const empty = validateChatImageAttachment({
    mimeType: 'image/png',
    byteLength: 0,
    dataUrl: 'data:image/png;base64,',
  });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /empty/i);

  const oversized = validateChatImageAttachment({
    mimeType: 'image/png',
    byteLength: MAX_CHAT_IMAGE_BYTES + 1,
    dataUrl: 'data:image/png;base64,AAAA',
  });
  assert.equal(oversized.ok, false);
  assert.match(oversized.error, /2 MB/i);
});

test('chunkChatImagePayload and ChatImageReassemblyBuffer reassemble multi-chunk P2P image and reject mismatched sessions', () => {
  const payloadBody = 'A'.repeat(CHAT_IMAGE_CHUNK_CHARS * 2 + 123);
  const dataUrl = `data:image/png;base64,${payloadBody}`;
  const frames = chunkChatImagePayload({
    messageId: 'msg-1',
    sessionId: 'sess-1',
    senderAccountId: 'acct-a',
    senderDisplayName: 'Alice',
    sentAt: '2026-11-15T00:00:00.000Z',
    text: 'Look at this',
    mimeType: 'image/png',
    dataUrl,
  });

  assert.equal(frames.length, 3);
  const buffer = new ChatImageReassemblyBuffer();

  // Wrong session ID is ignored
  assert.equal(buffer.acceptChunk(frames[0], 'sess-other'), null);
  assert.equal(buffer.pendingCount, 0);

  // Out-of-order reassembly completes on final chunk
  assert.equal(buffer.acceptChunk(frames[2], 'sess-1'), null);
  assert.equal(buffer.pendingCount, 1);
  assert.equal(buffer.acceptChunk(frames[0], 'sess-1'), null);
  const completed = buffer.acceptChunk(frames[1], 'sess-1');

  assert.ok(completed);
  assert.equal(buffer.pendingCount, 0);
  assert.equal(completed.dataUrl, dataUrl);
  assert.equal(completed.message.text, 'Look at this');
  assert.equal(completed.message.senderAccountId, 'acct-a');
});

test('ChatImageReassemblyBuffer.clear discards partial buffers on session end', () => {
  const dataUrl = `data:image/jpeg;base64,${'B'.repeat(CHAT_IMAGE_CHUNK_CHARS + 50)}`;
  const frames = chunkChatImagePayload({
    messageId: 'msg-2',
    sessionId: 'sess-2',
    senderAccountId: 'acct-b',
    senderDisplayName: 'Bob',
    sentAt: '2026-11-15T00:00:00.000Z',
    text: '',
    mimeType: 'image/jpeg',
    dataUrl,
  });

  const buffer = new ChatImageReassemblyBuffer();
  assert.equal(buffer.acceptChunk(frames[0], 'sess-2'), null);
  assert.equal(buffer.pendingCount, 1);
  buffer.clear();
  assert.equal(buffer.pendingCount, 0);
});


test('extractClipboardImageFromPaste handles screenshots, copied files, unsupported types, and preserves multiline text', () => {
  // 1. Raw screenshot from clipboardData.items (no plain text)
  const screenshotFile = { name: 'image.png', type: 'image/png', size: 1024 };
  const res1 = extractClipboardImageFromPaste({
    items: [{ kind: 'file', type: 'image/png', getAsFile: () => screenshotFile }],
    files: [],
    getData: () => '',
  });
  assert.equal(res1.kind, 'image');
  if (res1.kind === 'image') {
    assert.equal(res1.file, screenshotFile);
    assert.equal(res1.suggestedName, 'pasted-image.png');
  }

  // 2. Copied JPEG file from File Explorer (clipboardData.files)
  const copiedJpg = { name: 'diagram.jpg', type: 'image/jpeg', size: 4096 };
  const res2 = extractClipboardImageFromPaste({
    items: [],
    files: [copiedJpg],
    getData: () => '',
  });
  assert.equal(res2.kind, 'image');
  if (res2.kind === 'image') {
    assert.equal(res2.file, copiedJpg);
    assert.equal(res2.suggestedName, 'diagram.jpg');
  }

  // 3. Mixed rich-text + image item from office/browser apps preserves multiline text paste
  const res3 = extractClipboardImageFromPaste({
    items: [
      { kind: 'string', type: 'text/plain' },
      { kind: 'file', type: 'image/png', getAsFile: () => screenshotFile },
    ],
    files: [],
    getData: (fmt) => (fmt === 'text/plain' ? 'Line 1\nLine 2' : ''),
  });
  assert.equal(res3.kind, 'none');

  // 4. Unsupported image format (e.g., image/bmp) surfaces clear unsupported_image result
  const res4 = extractClipboardImageFromPaste({
    items: [{ kind: 'file', type: 'image/bmp', getAsFile: () => ({ name: '', type: 'image/bmp', size: 512 }) }],
    files: [],
    getData: () => '',
  });
  assert.deepEqual(res4, { kind: 'unsupported_image', mimeType: 'image/bmp' });

  // 5. Filename fallback helper
  assert.equal(resolvePastedImageFilename('', 'image/jpeg'), 'pasted-image.jpg');
  assert.equal(resolvePastedImageFilename('photo.webp', 'image/webp'), 'photo.webp');
});
