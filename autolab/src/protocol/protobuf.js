'use strict';

/**
 * Zero-dependency Protobuf wire encoder & generic decoder +
 * Android Auto Protocol (AAP / GAL) message definitions.
 */

const WIRE_VARINT = 0;
const WIRE_64BIT = 1;
const WIRE_LEN = 2;
const WIRE_32BIT = 5;

function encodeVarint(value) {
  let v = typeof value === 'bigint' ? value : BigInt(value >>> 0);
  if (typeof value === 'number' && value < 0) {
    v = BigInt.asUintN(64, BigInt(value));
  }
  const bytes = [];
  while (v > 0x7fn) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v & 0x7fn));
  return Buffer.from(bytes);
}

function encodeTag(fieldNumber, wireType) {
  return encodeVarint((fieldNumber << 3) | wireType);
}

function fieldVarint(fieldNumber, value) {
  if (value === undefined || value === null) return Buffer.alloc(0);
  return Buffer.concat([encodeTag(fieldNumber, WIRE_VARINT), encodeVarint(value)]);
}

function fieldBool(fieldNumber, value) {
  if (value === undefined || value === null) return Buffer.alloc(0);
  return fieldVarint(fieldNumber, value ? 1 : 0);
}

function fieldString(fieldNumber, str) {
  if (str === undefined || str === null) return Buffer.alloc(0);
  const data = Buffer.from(String(str), 'utf8');
  return Buffer.concat([encodeTag(fieldNumber, WIRE_LEN), encodeVarint(data.length), data]);
}

function fieldBytes(fieldNumber, buf) {
  if (!buf) return Buffer.alloc(0);
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return Buffer.concat([encodeTag(fieldNumber, WIRE_LEN), encodeVarint(data.length), data]);
}

function fieldMessage(fieldNumber, msgBuf) {
  if (!msgBuf) return Buffer.alloc(0);
  return fieldBytes(fieldNumber, msgBuf);
}

function fieldFixed32(fieldNumber, value) {
  if (value === undefined || value === null) return Buffer.alloc(0);
  const b = Buffer.allocUnsafe(4);
  b.writeInt32LE(value, 0);
  return Buffer.concat([encodeTag(fieldNumber, WIRE_32BIT), b]);
}

function fieldFixed64(fieldNumber, value) {
  if (value === undefined || value === null) return Buffer.alloc(0);
  const b = Buffer.allocUnsafe(8);
  b.writeBigUInt64LE(BigInt(value), 0);
  return Buffer.concat([encodeTag(fieldNumber, WIRE_64BIT), b]);
}

function readVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7n;
    if (shift > 64n) throw new Error('Varint too long');
  }
  throw new Error('Unexpected EOF reading varint');
}

function isLikelyPrintableUtf8(buf) {
  if (buf.length === 0) return false;
  let printable = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d) {
      printable++;
    } else if (b < 0x20 || b === 0x7f) {
      return false;
    }
  }
  return printable / buf.length >= 0.85;
}

/**
 * Generic protobuf wire-format decoder for the live Protocol Debugger.
 * Safely decodes any protobuf payload without needing .proto files.
 */
function decodeProtobufGeneric(buf, depth = 0) {
  const fields = [];
  if (!buf || buf.length === 0 || depth > 5) return fields;
  let offset = 0;
  try {
    while (offset < buf.length) {
      const tagRes = readVarint(buf, offset);
      offset = tagRes.nextOffset;
      const tag = Number(tagRes.value);
      const fieldNumber = tag >>> 3;
      const wireType = tag & 0x07;
      if (fieldNumber === 0 || fieldNumber > 536870911) {
        return null;
      }

      if (wireType === WIRE_VARINT) {
        const valRes = readVarint(buf, offset);
        offset = valRes.nextOffset;
        const num = valRes.value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(valRes.value) : valRes.value.toString();
        fields.push({ field: fieldNumber, type: 'varint', value: num });
      } else if (wireType === WIRE_64BIT) {
        if (offset + 8 > buf.length) return null;
        const v = buf.readBigUInt64LE(offset);
        offset += 8;
        fields.push({ field: fieldNumber, type: 'fixed64', value: v.toString() });
      } else if (wireType === WIRE_LEN) {
        const lenRes = readVarint(buf, offset);
        offset = lenRes.nextOffset;
        const len = Number(lenRes.value);
        if (len < 0 || offset + len > buf.length) return null;
        const slice = buf.subarray(offset, offset + len);
        offset += len;

        const entry = { field: fieldNumber, type: 'bytes', length: len };
        if (len > 0 && len <= 2048) {
          if (isLikelyPrintableUtf8(slice)) {
            entry.type = 'string';
            entry.value = slice.toString('utf8');
          } else {
            const nested = decodeProtobufGeneric(slice, depth + 1);
            if (nested && nested.length > 0) {
              entry.type = 'message';
              entry.fields = nested;
            } else {
              entry.value = slice.subarray(0, 64).toString('hex') + (len > 64 ? '...' : '');
            }
          }
        } else if (len === 0) {
          entry.value = '';
        } else {
          entry.value = `<${len} bytes>`;
        }
        fields.push(entry);
      } else if (wireType === WIRE_32BIT) {
        if (offset + 4 > buf.length) return null;
        const v = buf.readUInt32LE(offset);
        offset += 4;
        fields.push({ field: fieldNumber, type: 'fixed32', value: v });
      } else {
        return null;
      }
    }
    return fields;
  } catch {
    return null;
  }
}

// ============================================================================
// Android Auto Protocol (AAP) Message IDs & Enums
// ============================================================================

const CONTROL_MSG = {
  VERSION_REQUEST: 0x0001,
  VERSION_RESPONSE: 0x0002,
  SSL_HANDSHAKE: 0x0003,
  AUTH_COMPLETE: 0x0004,
  SERVICE_DISCOVERY_REQUEST: 0x0005,
  SERVICE_DISCOVERY_RESPONSE: 0x0006,
  CHANNEL_OPEN_REQUEST: 0x0007,
  CHANNEL_OPEN_RESPONSE: 0x0008,
  PING_REQUEST: 0x000b,
  PING_RESPONSE: 0x000c,
  NAV_FOCUS_REQUEST: 0x000d,
  NAV_FOCUS_RESPONSE: 0x000e,
  BYEBYE_REQUEST: 0x000f,
  BYEBYE_RESPONSE: 0x0010,
  VOICE_SESSION_REQUEST: 0x0011,
  AUDIO_FOCUS_REQUEST: 0x0012,
  AUDIO_FOCUS_RESPONSE: 0x0013,
};

const AV_MSG = {
  MEDIA_WITH_TIMESTAMP: 0x0000,
  MEDIA_INDICATION: 0x0001,
  SETUP_REQUEST: 0x8000,
  START_INDICATION: 0x8001,
  STOP_INDICATION: 0x8002,
  SETUP_RESPONSE: 0x8003,
  MEDIA_ACK: 0x8004,
  MIC_REQUEST: 0x8005,
  MIC_RESPONSE: 0x8006,
  VIDEO_FOCUS_REQUEST: 0x8007,
  VIDEO_FOCUS_INDICATION: 0x8008,
};

const INPUT_MSG = {
  INPUT_EVENT_INDICATION: 0x8001,
  BINDING_REQUEST: 0x8002,
  BINDING_RESPONSE: 0x8003,
};

const SENSOR_MSG = {
  SENSOR_START_REQUEST: 0x8001,
  SENSOR_START_RESPONSE: 0x8002,
  SENSOR_EVENT_INDICATION: 0x8003,
};

const VIDEO_RESOLUTION = {
  '480p': 1, // 800x480
  '720p': 2, // 1280x720
  '1080p': 3, // 1920x1080
};

const VIDEO_FPS = {
  30: 2,
  60: 1,
};

const SENSOR_TYPE = {
  LOCATION: 1,
  COMPASS: 2,
  SPEED: 3,
  RPM: 4,
  ODOMETER: 5,
  FUEL: 6,
  PARKING_BRAKE: 7,
  GEAR: 8,
  OBDII_DIAGNOSTIC_CODE: 9,
  NIGHT_DATA: 10,
  ENVIRONMENT_DATA: 11,
  HVAC_DATA: 12,
  DRIVING_STATUS: 13,
  DEAD_RECKONING: 14,
  PASSENGER_DATA: 15,
  DOOR_DATA: 16,
  LIGHT_DATA: 17,
  TIRE_PRESSURE: 18,
  ACCELEROMETER: 19,
  GYROSCOPE: 20,
  GPS_SATELLITE: 21,
};

const AUDIO_FOCUS_STATE = {
  NONE: 0,
  GAIN: 1,
  GAIN_TRANSIENT: 2,
  LOSS: 3,
  LOSS_TRANSIENT_CAN_DUCK: 4,
  LOSS_TRANSIENT: 5,
  GAIN_MEDIA_ONLY: 6,
  GAIN_TRANSIENT_GUIDANCE_ONLY: 7,
};

const VIDEO_FOCUS_MODE = {
  PROJECTED: 1,
  NATIVE: 2,
  NATIVE_TRANSIENT: 3,
  PROJECTED_NO_INPUT_FOCUS: 4,
};

const TOUCH_ACTION = {
  PRESS: 0,
  RELEASE: 1,
  DRAG: 2,
};

function getMessageName(channelId, isControl, msgId) {
  if (channelId === 0 || isControl) {
    for (const [k, v] of Object.entries(CONTROL_MSG)) {
      if (v === msgId) return k;
    }
  }
  if (channelId === 1) {
    for (const [k, v] of Object.entries(INPUT_MSG)) {
      if (v === msgId) return k;
    }
  }
  if (channelId === 2) {
    for (const [k, v] of Object.entries(SENSOR_MSG)) {
      if (v === msgId) return k;
    }
  }
  if (channelId >= 3 && channelId <= 7) {
    for (const [k, v] of Object.entries(AV_MSG)) {
      if (v === msgId) return k;
    }
  }
  return `MSG_0x${msgId.toString(16).padStart(4, '0')}`;
}

// ============================================================================
// AAP Message Builders
// ============================================================================

function wrapWithMsgId(msgId, bodyBuf) {
  const head = Buffer.allocUnsafe(2);
  head.writeUInt16BE(msgId, 0);
  return bodyBuf && bodyBuf.length > 0 ? Buffer.concat([head, bodyBuf]) : head;
}

function buildVersionRequest(major = 1, minor = 6) {
  const body = Buffer.allocUnsafe(4);
  body.writeUInt16BE(major, 0);
  body.writeUInt16BE(minor, 2);
  return wrapWithMsgId(CONTROL_MSG.VERSION_REQUEST, body);
}

function buildVersionResponse(major = 1, minor = 6, status = 0) {
  const body = Buffer.allocUnsafe(6);
  body.writeUInt16BE(major, 0);
  body.writeUInt16BE(minor, 2);
  body.writeUInt16BE(status, 4);
  return wrapWithMsgId(CONTROL_MSG.VERSION_RESPONSE, body);
}

function buildAuthComplete(status = 0) {
  // AuthCompleteIndication { required Status status = 1; }
  return wrapWithMsgId(CONTROL_MSG.AUTH_COMPLETE, fieldVarint(1, status));
}

function buildPingRequest(timestamp = Date.now()) {
  // PingRequest { required int64 timestamp = 1; }
  return wrapWithMsgId(CONTROL_MSG.PING_REQUEST, fieldVarint(1, BigInt(timestamp)));
}

function buildPingResponse(timestamp = Date.now()) {
  // PingResponse { required int64 timestamp = 1; }
  return wrapWithMsgId(CONTROL_MSG.PING_RESPONSE, fieldVarint(1, BigInt(timestamp)));
}

function buildChannelOpenResponse(status = 0) {
  // ChannelOpenResponse { required Status status = 1; }
  return wrapWithMsgId(CONTROL_MSG.CHANNEL_OPEN_RESPONSE, fieldVarint(1, status));
}

function buildChannelOpenRequest(priority = 0, channelId = 0) {
  // ChannelOpenRequest { required int32 priority = 1; required int32 channel_id = 2; }
  return wrapWithMsgId(
    CONTROL_MSG.CHANNEL_OPEN_REQUEST,
    Buffer.concat([fieldVarint(1, priority), fieldVarint(2, channelId)])
  );
}

function buildAudioFocusResponse(state = AUDIO_FOCUS_STATE.GAIN, unsolicited = false) {
  // AudioFocusNotification { required AudioFocusState focus_state = 1; optional bool unsolicited = 2; }
  return wrapWithMsgId(
    CONTROL_MSG.AUDIO_FOCUS_RESPONSE,
    Buffer.concat([fieldVarint(1, state), fieldBool(2, unsolicited)])
  );
}

function buildNavFocusResponse(type = 2) {
  // NavFocusNotification { required NavFocusType focus_type = 1; } (2 = PROJECTED)
  return wrapWithMsgId(CONTROL_MSG.NAV_FOCUS_RESPONSE, fieldVarint(1, type));
}

function buildByeByeRequest(reason = 1) {
  return wrapWithMsgId(CONTROL_MSG.BYEBYE_REQUEST, fieldVarint(1, reason));
}

function buildByeByeResponse() {
  return wrapWithMsgId(CONTROL_MSG.BYEBYE_RESPONSE, Buffer.alloc(0));
}

/**
 * Builds ServiceDiscoveryResponse advertising Video, Audio, Input, Sensor, and Mic channels.
 */
function buildServiceDiscoveryResponse(config = {}) {
  const {
    headUnitName = 'AutoLab Windows HU',
    carModel = 'AutoLab Virtual Car',
    carYear = '2026',
    carSerial = 'AUTOLAB-WIN-001',
    manufacturer = 'AutoLab',
    model = 'Desktop Head Unit',
    swBuild = '1.0.0',
    swVersion = '1.0.0',
    resolution = '720p',
    fps = 30,
    dpi = 160,
    width = 1280,
    height = 720,
    leftHandDrive = true,
  } = config;

  // Channel 1: Input Channel
  const touchConfig = Buffer.concat([fieldVarint(1, width), fieldVarint(2, height)]);
  const supportedKeycodes = [3, 4, 84, 85, 87, 88, 5, 6, 19, 20, 21, 22, 23]; // Home, Back, Search/Voice, PlayPause, Next, Prev, Call, EndCall, Dpad
  const inputChannel = Buffer.concat([
    ...supportedKeycodes.map((kc) => fieldVarint(1, kc)),
    fieldMessage(2, touchConfig),
  ]);
  const ch1 = Buffer.concat([fieldVarint(1, 1), fieldMessage(4, inputChannel)]);

  // Channel 2: Sensor Channel
  const sensorIds = [
    SENSOR_TYPE.DRIVING_STATUS,
    SENSOR_TYPE.NIGHT_DATA,
    SENSOR_TYPE.LOCATION,
    SENSOR_TYPE.SPEED,
    SENSOR_TYPE.PARKING_BRAKE,
  ];
  const sensorChannel = Buffer.concat(
    sensorIds.map((id) => fieldMessage(1, fieldVarint(1, id)))
  );
  const ch2 = Buffer.concat([fieldVarint(1, 2), fieldMessage(2, sensorChannel)]);

  // Channel 3: Video Sink (H.264)
  const videoCfg = Buffer.concat([
    fieldVarint(1, VIDEO_RESOLUTION[resolution] || 2),
    fieldVarint(2, VIDEO_FPS[fps] || 2),
    fieldVarint(3, 0), // margin_width
    fieldVarint(4, 0), // margin_height
    fieldVarint(5, dpi),
    fieldVarint(6, 0), // additional_depth
  ]);
  const videoChannel = Buffer.concat([
    fieldVarint(1, 3), // stream_type = VIDEO (3)
    fieldMessage(4, videoCfg),
  ]);
  const ch3 = Buffer.concat([fieldVarint(1, 3), fieldMessage(3, videoChannel)]);

  // Channel 4: Media Audio Sink (PCM 48kHz 16-bit Stereo)
  const mediaAudioCfg = Buffer.concat([
    fieldVarint(1, 48000),
    fieldVarint(2, 16),
    fieldVarint(3, 2),
  ]);
  const mediaAudioChannel = Buffer.concat([
    fieldVarint(1, 1), // stream_type = AUDIO (1)
    fieldVarint(2, 3), // audio_type = MEDIA (3)
    fieldMessage(3, mediaAudioCfg),
  ]);
  const ch4 = Buffer.concat([fieldVarint(1, 4), fieldMessage(3, mediaAudioChannel)]);

  // Channel 5: Speech / Guidance Audio Sink (PCM 16kHz 16-bit Mono)
  const speechAudioCfg = Buffer.concat([
    fieldVarint(1, 16000),
    fieldVarint(2, 16),
    fieldVarint(3, 1),
  ]);
  const speechAudioChannel = Buffer.concat([
    fieldVarint(1, 1),
    fieldVarint(2, 1), // SPEECH (1)
    fieldMessage(3, speechAudioCfg),
  ]);
  const ch5 = Buffer.concat([fieldVarint(1, 5), fieldMessage(3, speechAudioChannel)]);

  // Channel 6: System Audio Sink (PCM 16kHz 16-bit Mono)
  const sysAudioChannel = Buffer.concat([
    fieldVarint(1, 1),
    fieldVarint(2, 2), // SYSTEM (2)
    fieldMessage(3, speechAudioCfg),
  ]);
  const ch6 = Buffer.concat([fieldVarint(1, 6), fieldMessage(3, sysAudioChannel)]);

  // Channel 7: Microphone Input Channel
  const micChannel = Buffer.concat([
    fieldVarint(1, 1), // stream_type = AUDIO
    fieldMessage(2, speechAudioCfg),
  ]);
  const ch7 = Buffer.concat([fieldVarint(1, 7), fieldMessage(5, micChannel)]);

  const body = Buffer.concat([
    fieldMessage(1, ch1),
    fieldMessage(1, ch2),
    fieldMessage(1, ch3),
    fieldMessage(1, ch4),
    fieldMessage(1, ch5),
    fieldMessage(1, ch6),
    fieldMessage(1, ch7),
    fieldString(2, headUnitName),
    fieldString(3, carModel),
    fieldString(4, carYear),
    fieldString(5, carSerial),
    fieldBool(6, leftHandDrive),
    fieldString(7, manufacturer),
    fieldString(8, model),
    fieldString(9, swBuild),
    fieldString(10, swVersion),
    fieldBool(11, true), // can_play_native_media_during_vr
    fieldBool(12, false), // hide_clock
  ]);

  return wrapWithMsgId(CONTROL_MSG.SERVICE_DISCOVERY_RESPONSE, body);
}

function buildAVSetupResponse(mediaStatus = 2, maxUnacked = 1, configs = [0]) {
  // AVChannelSetupResponse { required AVChannelMediaStatus media_status = 1; required uint32 max_unacked = 2; repeated uint32 configs = 3; }
  // media_status: 1 = NONE, 2 = OK
  return wrapWithMsgId(
    AV_MSG.SETUP_RESPONSE,
    Buffer.concat([
      fieldVarint(1, mediaStatus),
      fieldVarint(2, maxUnacked),
      ...configs.map((c) => fieldVarint(3, c)),
    ])
  );
}

function buildAVMediaAck(session = 0, value = 1) {
  return wrapWithMsgId(
    AV_MSG.MEDIA_ACK,
    Buffer.concat([fieldVarint(1, session), fieldVarint(2, value)])
  );
}

function buildVideoFocusIndication(focusMode = VIDEO_FOCUS_MODE.PROJECTED, unsolicited = false) {
  return wrapWithMsgId(
    AV_MSG.VIDEO_FOCUS_INDICATION,
    Buffer.concat([fieldVarint(1, focusMode), fieldBool(2, unsolicited)])
  );
}

function buildInputBindingResponse(status = 0) {
  return wrapWithMsgId(INPUT_MSG.BINDING_RESPONSE, fieldVarint(1, status));
}

function buildTouchInputEvent({ x, y, action = TOUCH_ACTION.PRESS, pointerId = 0, timestamp = Date.now() }) {
  // TouchLocation { required uint32 x = 1; required uint32 y = 2; required uint32 pointer_id = 3; }
  const loc = Buffer.concat([
    fieldVarint(1, Math.max(0, Math.round(x))),
    fieldVarint(2, Math.max(0, Math.round(y))),
    fieldVarint(3, pointerId),
  ]);
  // TouchEvent { repeated TouchLocation pointer_data = 1; optional uint32 action_index = 2; optional TouchAction action = 3; }
  const touchEvent = Buffer.concat([
    fieldMessage(1, loc),
    fieldVarint(2, 0),
    fieldVarint(3, action),
  ]);
  // InputEventIndication { required uint64 timestamp = 1; optional TouchEvent touch_event = 3; }
  return wrapWithMsgId(
    INPUT_MSG.INPUT_EVENT_INDICATION,
    Buffer.concat([fieldVarint(1, BigInt(timestamp) * 1000n), fieldMessage(3, touchEvent)])
  );
}

function buildButtonInputEvent({ scanCode, isPressed = true, longPress = false, timestamp = Date.now() }) {
  // ButtonEvent { required uint32 scan_code = 1; required bool is_pressed = 2; required uint32 meta = 3; optional bool long_press = 4; }
  const btn = Buffer.concat([
    fieldVarint(1, scanCode),
    fieldBool(2, isPressed),
    fieldVarint(3, 0),
    fieldBool(4, longPress),
  ]);
  const btnEvents = fieldMessage(1, btn);
  // InputEventIndication { required uint64 timestamp = 1; optional ButtonEvents button_event = 4; }
  return wrapWithMsgId(
    INPUT_MSG.INPUT_EVENT_INDICATION,
    Buffer.concat([fieldVarint(1, BigInt(timestamp) * 1000n), fieldMessage(4, btnEvents)])
  );
}

function buildSensorStartResponse(status = 0) {
  return wrapWithMsgId(SENSOR_MSG.SENSOR_START_RESPONSE, fieldVarint(1, status));
}

function buildSensorEventNightMode(isNight) {
  // SensorEventIndication { repeated NightModeData night_mode = 10; }
  // NightModeData { optional bool is_night = 1; }
  const nightData = fieldBool(1, Boolean(isNight));
  return wrapWithMsgId(SENSOR_MSG.SENSOR_EVENT_INDICATION, fieldMessage(10, nightData));
}

function buildSensorEventDrivingStatus(status = 0) {
  // DrivingStatusData { required int32 status = 1; } (0 = UNRESTRICTED / PARKED, 31 = FULLY_RESTRICTED / MOVING)
  const data = fieldVarint(1, status);
  return wrapWithMsgId(SENSOR_MSG.SENSOR_EVENT_INDICATION, fieldMessage(13, data));
}

function buildSensorEventParkingBrake(engaged = true) {
  // ParkingBrakeData { required bool parking_brake = 1; }
  const data = fieldBool(1, Boolean(engaged));
  return wrapWithMsgId(SENSOR_MSG.SENSOR_EVENT_INDICATION, fieldMessage(7, data));
}

function buildSensorEventSpeed(speedKmh = 0) {
  // SpeedData { required int32 speed_e3 = 1; } (m/s * 1000)
  const speedMsE3 = Math.round((speedKmh / 3.6) * 1000);
  const data = fieldVarint(1, speedMsE3);
  return wrapWithMsgId(SENSOR_MSG.SENSOR_EVENT_INDICATION, fieldMessage(3, data));
}

function buildSensorEventLocation(lat = 37.422, lon = -122.084) {
  // GPSLocationData { optional uint64 timestamp = 1; required int32 latitude_e7 = 2; required int32 longitude_e7 = 3; }
  const latE7 = Math.round(lat * 1e7);
  const lonE7 = Math.round(lon * 1e7);
  const data = Buffer.concat([
    fieldVarint(1, BigInt(Date.now()) * 1000n),
    fieldVarint(2, latE7),
    fieldVarint(3, lonE7),
  ]);
  return wrapWithMsgId(SENSOR_MSG.SENSOR_EVENT_INDICATION, fieldMessage(1, data));
}

module.exports = {
  CONTROL_MSG,
  AV_MSG,
  INPUT_MSG,
  SENSOR_MSG,
  VIDEO_RESOLUTION,
  VIDEO_FPS,
  SENSOR_TYPE,
  AUDIO_FOCUS_STATE,
  VIDEO_FOCUS_MODE,
  TOUCH_ACTION,
  encodeVarint,
  fieldVarint,
  fieldBool,
  fieldString,
  fieldBytes,
  fieldMessage,
  fieldFixed32,
  fieldFixed64,
  decodeProtobufGeneric,
  getMessageName,
  wrapWithMsgId,
  buildVersionRequest,
  buildVersionResponse,
  buildAuthComplete,
  buildPingRequest,
  buildPingResponse,
  buildChannelOpenRequest,
  buildChannelOpenResponse,
  buildAudioFocusResponse,
  buildNavFocusResponse,
  buildByeByeRequest,
  buildByeByeResponse,
  buildServiceDiscoveryResponse,
  buildAVSetupResponse,
  buildAVMediaAck,
  buildVideoFocusIndication,
  buildInputBindingResponse,
  buildTouchInputEvent,
  buildButtonInputEvent,
  buildSensorStartResponse,
  buildSensorEventNightMode,
  buildSensorEventDrivingStatus,
  buildSensorEventParkingBrake,
  buildSensorEventSpeed,
  buildSensorEventLocation,
};
