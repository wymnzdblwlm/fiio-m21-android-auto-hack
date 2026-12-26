'use strict';

/**
 * Built-in Mock Android Auto Phone Server.
 *
 * Implements the phone side of the Android Auto Protocol (AAP) over TCP + TLS 1.2
 * so users can test, verify, and inspect the full handshake, channel setup, ping RTT,
 * touch input echo, hardware button events, and vehicle sensor telemetry immediately
 * before plugging in a physical Android phone.
 */

const net = require('net');
const path = require('path');
const EventEmitter = require('events');
const { CHANNELS, encodeFrames, AAPFrameParser } = require('./framer');
const {
  CONTROL_MSG,
  AV_MSG,
  INPUT_MSG,
  SENSOR_MSG,
  SENSOR_TYPE,
  fieldVarint,
  fieldString,
  decodeProtobufGeneric,
  wrapWithMsgId,
  buildVersionResponse,
  buildChannelOpenRequest,
  buildPingResponse,
} = require('./protobuf');
const { loadOrCreateCerts, AAPTLSSession } = require('./tls-session');

class MockAndroidPhone extends EventEmitter {
  constructor(options = {}) {
    super();
    this.certsDir = options.certsDir || path.join(process.cwd(), 'certs');
    this.certs = loadOrCreateCerts(this.certsDir, 'mock-phone', 'AutoLab Mock Android Phone');
    this.server = null;
    this.socket = null;
    this.tlsSession = null;
    this.port = 0;
    this._inQueue = Promise.resolve();
    this._outQueue = Promise.resolve();
    this.lastTouch = null;
    this.lastButton = null;
    this.lastSensors = {};
    this.discoveredHeadUnit = null;
  }

  start(port = 0) {
    return new Promise((resolve, reject) => {
      const srv = net.createServer((sock) => this._handleClient(sock));
      srv.once('error', reject);
      srv.listen(port, '127.0.0.1', () => {
        this.server = srv;
        this.port = srv.address().port;
        resolve(this.port);
      });
    });
  }

  async stop() {
    if (this.tlsSession) {
      this.tlsSession.destroy();
      this.tlsSession = null;
    }
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {}
      this.socket = null;
    }
    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
    }
  }

  _handleClient(sock) {
    this.socket = sock;
    sock.setNoDelay(true);
    this._inQueue = Promise.resolve();
    this._outQueue = Promise.resolve();

    const parser = new AAPFrameParser((msg) => {
      this._inQueue = this._inQueue
        .then(() => this._onFrame(msg))
        .catch((err) => this.emit('error', err));
    });

    sock.on('data', (chunk) => parser.push(chunk));
    sock.on('close', () => {
      if (this.tlsSession) {
        this.tlsSession.destroy();
        this.tlsSession = null;
      }
    });
  }

  _send({ channelId, isControl = false, isEncrypted = false, payload }) {
    this._outQueue = this._outQueue.then(async () => {
      if (!this.socket || this.socket.destroyed) return;
      let wire = payload;
      if (isEncrypted) {
        wire = await this.tlsSession.encrypt(payload);
      }
      const frames = encodeFrames({ channelId, payload: wire, isControl, isEncrypted });
      for (const f of frames) {
        this.socket.write(f);
      }
    });
    return this._outQueue;
  }

  async _onFrame(frameMsg) {
    const { channelId, isControl, isEncrypted } = frameMsg;
    let plain = frameMsg.payload;
    if (isEncrypted) {
      plain = await this.tlsSession.decrypt(frameMsg.payload);
    }
    if (plain.length < 2) return;

    const msgId = plain.readUInt16BE(0);
    const body = plain.subarray(2);

    // 1. Version Request -> Version Response + Init TLS Server
    if (channelId === CHANNELS.CONTROL && msgId === CONTROL_MSG.VERSION_REQUEST) {
      this._initTLSServer();
      await this._send({
        channelId: CHANNELS.CONTROL,
        isEncrypted: false,
        payload: buildVersionResponse(1, 6, 0),
      });
      return;
    }

    // 2. SSL Handshake
    if (channelId === CHANNELS.CONTROL && msgId === CONTROL_MSG.SSL_HANDSHAKE) {
      if (this.tlsSession) this.tlsSession.feedHandshake(body);
      return;
    }

    // 3. Auth Complete -> Send Service Discovery Request
    if (channelId === CHANNELS.CONTROL && msgId === CONTROL_MSG.AUTH_COMPLETE) {
      const sdReq = wrapWithMsgId(
        CONTROL_MSG.SERVICE_DISCOVERY_REQUEST,
        Buffer.concat([
          fieldString(1, 'Pixel 9 Pro (Mock)'),
          fieldString(2, 'Android 16'),
        ])
      );
      await this._send({
        channelId: CHANNELS.CONTROL,
        isEncrypted: true,
        payload: sdReq,
      });
      return;
    }

    // 4. Service Discovery Response -> Open Input, Sensor, Video, Media Audio channels
    if (channelId === CHANNELS.CONTROL && msgId === CONTROL_MSG.SERVICE_DISCOVERY_RESPONSE) {
      this.discoveredHeadUnit = decodeProtobufGeneric(body);
      for (const chId of [CHANNELS.INPUT, CHANNELS.SENSOR, CHANNELS.VIDEO, CHANNELS.MEDIA_AUDIO]) {
        await this._send({
          channelId: chId,
          isControl: true,
          isEncrypted: true,
          payload: buildChannelOpenRequest(0, chId),
        });
      }
      return;
    }

    // 5. Channel Open Response -> Setup each channel
    if (isControl && msgId === CONTROL_MSG.CHANNEL_OPEN_RESPONSE) {
      if (channelId === CHANNELS.INPUT) {
        await this._send({
          channelId: CHANNELS.INPUT,
          isEncrypted: true,
          payload: wrapWithMsgId(INPUT_MSG.BINDING_REQUEST, fieldVarint(1, 3)),
        });
      } else if (channelId === CHANNELS.SENSOR) {
        for (const st of [SENSOR_TYPE.DRIVING_STATUS, SENSOR_TYPE.NIGHT_DATA, SENSOR_TYPE.PARKING_BRAKE]) {
          await this._send({
            channelId: CHANNELS.SENSOR,
            isEncrypted: true,
            payload: wrapWithMsgId(
              SENSOR_MSG.SENSOR_START_REQUEST,
              Buffer.concat([fieldVarint(1, st), fieldVarint(2, 1000)])
            ),
          });
        }
      } else if (channelId === CHANNELS.VIDEO || channelId === CHANNELS.MEDIA_AUDIO) {
        await this._send({
          channelId,
          isEncrypted: true,
          payload: wrapWithMsgId(AV_MSG.SETUP_REQUEST, fieldVarint(1, 0)),
        });
      }
      return;
    }

    // 6. AV Setup Response -> Send Start Indication + Audio Focus Request
    if ((channelId === CHANNELS.VIDEO || channelId === CHANNELS.MEDIA_AUDIO) && msgId === AV_MSG.SETUP_RESPONSE) {
      await this._send({
        channelId,
        isEncrypted: true,
        payload: wrapWithMsgId(
          AV_MSG.START_INDICATION,
          Buffer.concat([fieldVarint(1, 1), fieldVarint(2, 0)])
        ),
      });
      if (channelId === CHANNELS.MEDIA_AUDIO) {
        await this._send({
          channelId: CHANNELS.CONTROL,
          isEncrypted: true,
          payload: wrapWithMsgId(CONTROL_MSG.AUDIO_FOCUS_REQUEST, fieldVarint(1, 1)),
        });
      }
      return;
    }

    // 7. Ping Request -> Ping Response
    if (channelId === CHANNELS.CONTROL && msgId === CONTROL_MSG.PING_REQUEST) {
      const decoded = decodeProtobufGeneric(body);
      const ts = decoded?.find((f) => f.field === 1)?.value ?? Date.now();
      await this._send({
        channelId: CHANNELS.CONTROL,
        isEncrypted: true,
        payload: buildPingResponse(BigInt(ts)),
      });
      return;
    }

    // 8. Input & Sensor events (record for inspection/testing)
    if (channelId === CHANNELS.INPUT && msgId === INPUT_MSG.INPUT_EVENT_INDICATION) {
      const decoded = decodeProtobufGeneric(body);
      this.lastTouch = decoded;
      this.emit('input', decoded);
      return;
    }

    if (channelId === CHANNELS.SENSOR && msgId === SENSOR_MSG.SENSOR_EVENT_INDICATION) {
      const decoded = decodeProtobufGeneric(body);
      this.lastSensors = decoded;
      this.emit('sensor', decoded);
    }
  }

  _initTLSServer() {
    this.tlsSession = new AAPTLSSession({
      isServer: true,
      cert: this.certs.cert,
      key: this.certs.key,
    });

    this.tlsSession.on('handshakeData', (chunk) => {
      this._send({
        channelId: CHANNELS.CONTROL,
        isEncrypted: false,
        payload: wrapWithMsgId(CONTROL_MSG.SSL_HANDSHAKE, chunk),
      }).catch(() => {});
    });

    this.tlsSession.on('error', (err) => this.emit('error', err));
    this.tlsSession.start();
  }
}

module.exports = { MockAndroidPhone };
