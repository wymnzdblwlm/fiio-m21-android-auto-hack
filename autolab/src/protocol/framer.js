'use strict';

/**
 * Android Auto Protocol (AAP / GAL) Binary Framer
 *
 * Frame header format:
 *   Byte 0:     channelId (uint8)
 *   Byte 1:     flags (uint8)
 *                 bit 0 (0x01): FIRST_FRAME
 *                 bit 1 (0x02): LAST_FRAME
 *                 bit 2 (0x04): CONTROL_MESSAGE (0 = Specific, 1 = Control)
 *                 bit 3 (0x08): ENCRYPTED
 *   Bytes 2-3:  payloadLength (uint16 big-endian)
 *   Bytes 4-7:  totalLength (uint32 big-endian) -- ONLY present when FIRST && !LAST
 *   Bytes 4/8+: payload
 */

const FRAME_FLAGS = {
  FIRST: 0x01,
  LAST: 0x02,
  BULK: 0x03, // FIRST | LAST (single-frame message)
  CONTROL: 0x04,
  ENCRYPTED: 0x08,
};

const MAX_FRAME_PAYLOAD = 0x4000; // 16384 bytes

const CHANNELS = {
  CONTROL: 0,
  INPUT: 1,
  SENSOR: 2,
  VIDEO: 3,
  MEDIA_AUDIO: 4,
  SPEECH_AUDIO: 5,
  SYSTEM_AUDIO: 6,
  AV_INPUT: 7,
  BLUETOOTH: 8,
};

const CHANNEL_NAMES = {
  0: 'Control',
  1: 'Input',
  2: 'Sensor',
  3: 'Video Sink',
  4: 'Media Audio',
  5: 'Speech Audio',
  6: 'System Audio',
  7: 'Mic Input',
  8: 'Bluetooth',
};

/**
 * Encode a logical message payload into one or more AAP wire frames.
 * @param {object} opts
 * @param {number} opts.channelId
 * @param {Buffer} opts.payload - Already includes 2-byte big-endian msgId (or encrypted blob)
 * @param {boolean} [opts.isControl=false]
 * @param {boolean} [opts.isEncrypted=false]
 * @returns {Buffer[]} Array of raw wire frames
 */
function encodeFrames({ channelId, payload, isControl = false, isEncrypted = false }) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const baseFlags =
    (isControl ? FRAME_FLAGS.CONTROL : 0) |
    (isEncrypted ? FRAME_FLAGS.ENCRYPTED : 0);

  if (buf.length <= MAX_FRAME_PAYLOAD) {
    const header = Buffer.allocUnsafe(4);
    header.writeUInt8(channelId & 0xff, 0);
    header.writeUInt8(baseFlags | FRAME_FLAGS.BULK, 1);
    header.writeUInt16BE(buf.length, 2);
    return [Buffer.concat([header, buf])];
  }

  const frames = [];
  let offset = 0;
  while (offset < buf.length) {
    const chunkLen = Math.min(MAX_FRAME_PAYLOAD, buf.length - offset);
    const isFirst = offset === 0;
    const isLast = offset + chunkLen >= buf.length;
    let flags = baseFlags;
    if (isFirst) flags |= FRAME_FLAGS.FIRST;
    if (isLast) flags |= FRAME_FLAGS.LAST;

    const headerLen = isFirst && !isLast ? 8 : 4;
    const header = Buffer.allocUnsafe(headerLen);
    header.writeUInt8(channelId & 0xff, 0);
    header.writeUInt8(flags, 1);
    header.writeUInt16BE(chunkLen, 2);
    if (headerLen === 8) {
      header.writeUInt32BE(buf.length, 4);
    }

    frames.push(Buffer.concat([header, buf.subarray(offset, offset + chunkLen)]));
    offset += chunkLen;
  }
  return frames;
}

/**
 * Stateful stream parser that reads TCP bytes and emits complete reassembled AAP messages.
 */
class AAPFrameParser {
  constructor(onMessage) {
    this.onMessage = onMessage;
    this.buffer = Buffer.alloc(0);
    this.fragments = new Map(); // channelId -> { chunks: Buffer[], totalLength, isControl, isEncrypted }
  }

  reset() {
    this.buffer = Buffer.alloc(0);
    this.fragments.clear();
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 4) {
      const channelId = this.buffer.readUInt8(0);
      const flags = this.buffer.readUInt8(1);
      const payloadLength = this.buffer.readUInt16BE(2);

      const isFirst = (flags & FRAME_FLAGS.FIRST) !== 0;
      const isLast = (flags & FRAME_FLAGS.LAST) !== 0;
      const isControl = (flags & FRAME_FLAGS.CONTROL) !== 0;
      const isEncrypted = (flags & FRAME_FLAGS.ENCRYPTED) !== 0;

      const hasTotalLength = isFirst && !isLast;
      const headerLen = hasTotalLength ? 8 : 4;

      if (this.buffer.length < headerLen + payloadLength) {
        break; // Wait for more bytes
      }

      const totalLength = hasTotalLength ? this.buffer.readUInt32BE(4) : payloadLength;
      const payload = Buffer.from(this.buffer.subarray(headerLen, headerLen + payloadLength));
      const rawFrame = Buffer.from(this.buffer.subarray(0, headerLen + payloadLength));
      this.buffer = this.buffer.subarray(headerLen + payloadLength);

      if (isFirst && isLast) {
        this.onMessage({
          channelId,
          flags,
          isControl,
          isEncrypted,
          payload,
          rawFrame,
          frameCount: 1,
        });
      } else if (isFirst) {
        this.fragments.set(channelId, {
          chunks: [payload],
          rawFrames: [rawFrame],
          totalLength,
          flags,
          isControl,
          isEncrypted,
        });
      } else {
        const entry = this.fragments.get(channelId);
        if (!entry) {
          // Orphan fragment; emit as-is for debugging visibility
          this.onMessage({
            channelId,
            flags,
            isControl,
            isEncrypted,
            payload,
            rawFrame,
            frameCount: 1,
            orphanFragment: true,
          });
          continue;
        }
        entry.chunks.push(payload);
        entry.rawFrames.push(rawFrame);
        if (isLast) {
          this.fragments.delete(channelId);
          this.onMessage({
            channelId,
            flags: entry.flags | FRAME_FLAGS.LAST,
            isControl: entry.isControl,
            isEncrypted: entry.isEncrypted,
            payload: Buffer.concat(entry.chunks),
            rawFrame: Buffer.concat(entry.rawFrames),
            frameCount: entry.chunks.length,
          });
        }
      }
    }
  }
}

module.exports = {
  FRAME_FLAGS,
  MAX_FRAME_PAYLOAD,
  CHANNELS,
  CHANNEL_NAMES,
  encodeFrames,
  AAPFrameParser,
};
