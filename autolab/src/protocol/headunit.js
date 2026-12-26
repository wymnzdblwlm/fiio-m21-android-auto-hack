'use strict';

const net = require('net');
const path = require('path');
const EventEmitter = require('events');
const {
  CHANNELS,
  CHANNEL_NAMES,
  encodeFrames,
  AAPFrameParser,
} = require('./framer');
const {
  CONTROL_MSG,
  AV_MSG,
  INPUT_MSG,
  SENSOR_MSG,
  AUDIO_FOCUS_STATE,
  VIDEO_FOCUS_MODE,
  decodeProtobufGeneric,
  getMessageName,
  wrapWithMsgId,
  buildVersionRequest,
  buildAuthComplete,
  buildPingRequest,
  buildPingResponse,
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
} = require('./protobuf');
const { loadOrCreateCerts, AAPTLSSession } = require('./tls-session');

const RESOLUTIONS = {
  '480p': { width: 800, height: 480 },
  '720p': { width: 1280, height: 720 },
  '1080p': { width: 1920, height: 1080 },
};

class HeadUnitController extends EventEmitter {
  constructor(options = {}) {
    super();
    this.certsDir = options.certsDir || path.join(process.cwd(), 'certs');
    this.certs = loadOrCreateCerts(this.certsDir, 'headunit', 'AutoLab Android Auto HU');

    this.config = {
      headUnitName: 'AutoLab Windows HU',
      carModel: 'AutoLab Virtual Car',
      carYear: '2026',
      resolution: '720p',
      fps: 30,
      dpi: 160,
      leftHandDrive: true,
      autoPing: true,
      ...options.config,
    };

    this.state = 'DISCONNECTED';
    this.mode = null; // 'client' | 'server' | 'mock'
    this.host = '127.0.0.1';
    this.port = 5277;

    this.socket = null;
    this.server = null;
    this.tlsSession = null;
    this.parser = new AAPFrameParser((msg) => this._enqueueIncoming(msg));

    this._inQueue = Promise.resolve();
    this._outQueue = Promise.resolve();

    this.packetSeq = 0;
    this.packets = []; // Ring buffer up to 1000 packets
    this.maxPackets = 1000;

    this.channels = {};
    this._resetChannels();

    this.sensors = {
      nightMode: false,
      drivingStatus: 0, // 0 = PARKED, 31 = MOVING
      parkingBrake: true,
      speedKmh: 0,
      lat: 37.422,
      lon: -122.084,
    };

    this.stats = {
      connectedAt: null,
      protocolVersion: null,
      tlsCipher: null,
      rxFrames: 0,
      txFrames: 0,
      rxBytes: 0,
      txBytes: 0,
      videoFrames: 0,
      audioFrames: 0,
      lastLatencyMs: null,
      avgLatencyMs: null,
      latencyHistory: [],
    };

    this._pingTimer = null;
    this._pendingPings = new Map();
    this._avSessions = new Map();
  }

  _resetChannels() {
    this.channels = {};
    for (const [id, name] of Object.entries(CHANNEL_NAMES)) {
      this.channels[Number(id)] = {
        id: Number(id),
        name,
        open: Number(id) === 0,
        setupComplete: false,
        streaming: false,
        rxCount: 0,
        txCount: 0,
        rxBytes: 0,
      };
    }
  }

  getResolutionDims() {
    return RESOLUTIONS[this.config.resolution] || RESOLUTIONS['720p'];
  }

  getStatus() {
    return {
      state: this.state,
      mode: this.mode,
      host: this.host,
      port: this.port,
      config: { ...this.config, ...this.getResolutionDims() },
      sensors: { ...this.sensors },
      channels: Object.values(this.channels),
      stats: { ...this.stats },
      certs: {
        certPath: this.certs.certPath,
        keyPath: this.certs.keyPath,
        custom: this.certs.custom,
      },
    };
  }

  _setState(nextState, detail = '') {
    this.state = nextState;
    this.emit('state', { state: nextState, detail, status: this.getStatus() });
  }

  _logSystem(level, message, extra = null) {
    this.emit('log', {
      timestamp: Date.now(),
      level,
      message,
      extra,
    });
  }

  _recordPacket({ direction, channelId, flags, isControl, isEncrypted, msgId, msgName, bodyBuf, rawSize, decoded, summary }) {
    const isMediaBulk =
      channelId >= 3 &&
      channelId <= 6 &&
      (msgId === AV_MSG.MEDIA_WITH_TIMESTAMP || msgId === AV_MSG.MEDIA_INDICATION);

    const hexPreview = bodyBuf
      ? bodyBuf.subarray(0, isMediaBulk ? 64 : 512).toString('hex')
      : '';

    const entry = {
      seq: ++this.packetSeq,
      timestamp: Date.now(),
      direction,
      channelId,
      channelName: CHANNEL_NAMES[channelId] || `Ch ${channelId}`,
      flags,
      isControl,
      isEncrypted,
      msgId,
      msgIdHex: msgId !== null && msgId !== undefined ? `0x${msgId.toString(16).padStart(4, '0')}` : '-',
      msgName: msgName || '-',
      size: rawSize,
      bodySize: bodyBuf ? bodyBuf.length : 0,
      summary: summary || '',
      decoded: decoded || null,
      hex: hexPreview,
      truncatedHex: bodyBuf ? bodyBuf.length > (isMediaBulk ? 64 : 512) : false,
    };

    this.packets.push(entry);
    if (this.packets.length > this.maxPackets) {
      this.packets.shift();
    }

    this.emit('packet', entry);
  }

  // ==========================================================================
  // Connection Management
  // ==========================================================================

  async connectClient(host = '127.0.0.1', port = 5277) {
    await this.disconnect();
    this.mode = 'client';
    this.host = host;
    this.port = Number(port);
    this._resetSessionState();
    this._setState('CONNECTING', `Connecting to ${this.host}:${this.port}...`);
    this._logSystem('info', `Connecting TCP client to ${this.host}:${this.port} (DHU / Head Unit Server mode)`);

    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      let settled = false;

      sock.once('connect', () => {
        settled = true;
        this._attachSocket(sock);
        resolve(this.getStatus());
      });

      sock.once('error', (err) => {
        this._logSystem('error', `TCP connection error: ${err.message}`);
        if (!settled) {
          settled = true;
          this._setState('DISCONNECTED', err.message);
          reject(err);
        }
      });
    });
  }

  async startServer(port = 5277, host = '0.0.0.0') {
    await this.disconnect();
    this.mode = 'server';
    this.host = host;
    this.port = Number(port);
    this._resetSessionState();

    return new Promise((resolve, reject) => {
      const srv = net.createServer((sock) => {
        const peer = `${sock.remoteAddress}:${sock.remotePort}`;
        this._logSystem('info', `Incoming phone connection from ${peer}`);
        if (this.socket) {
          this._logSystem('warn', 'Closing previous phone socket to accept new connection');
          this._cleanupSocketOnly();
        }
        this._resetSessionState();
        this._attachSocket(sock);
      });

      srv.once('error', (err) => {
        this._logSystem('error', `TCP server error: ${err.message}`);
        this._setState('DISCONNECTED', err.message);
        reject(err);
      });

      srv.listen(this.port, this.host, () => {
        this.server = srv;
        this._setState('LISTENING', `Listening on ${this.host}:${this.port}`);
        this._logSystem('info', `Head Unit TCP server listening on ${this.host}:${this.port}`);
        resolve(this.getStatus());
      });
    });
  }

  _resetSessionState() {
    this.parser.reset();
    this._resetChannels();
    this._avSessions.clear();
    this._pendingPings.clear();
    this._inQueue = Promise.resolve();
    this._outQueue = Promise.resolve();
    this.stats = {
      connectedAt: null,
      protocolVersion: null,
      tlsCipher: null,
      rxFrames: 0,
      txFrames: 0,
      rxBytes: 0,
      txBytes: 0,
      videoFrames: 0,
      audioFrames: 0,
      lastLatencyMs: null,
      avgLatencyMs: null,
      latencyHistory: [],
    };
  }

  _cleanupSocketOnly() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    if (this.tlsSession) {
      this.tlsSession.destroy();
      this.tlsSession = null;
    }
    if (this.socket) {
      try {
        this.socket.removeAllListeners();
        this.socket.destroy();
      } catch {}
      this.socket = null;
    }
  }

  async disconnect(sendByeBye = false) {
    if (sendByeBye && this.socket && this.tlsSession && this.tlsSession.handshakeComplete) {
      try {
        await this._sendAAPMessage({
          channelId: CHANNELS.CONTROL,
          isControl: false,
          isEncrypted: true,
          payload: buildByeByeRequest(1),
          summary: 'User disconnect',
        });
      } catch {}
    }

    this._cleanupSocketOnly();

    if (this.server) {
      await new Promise((resolve) => {
        try {
          this.server.close(() => resolve());
        } catch {
          resolve();
        }
      });
      this.server = null;
    }

    this._setState('DISCONNECTED', 'Disconnected');
  }

  _attachSocket(sock) {
    this.socket = sock;
    sock.setNoDelay(true);
    this.stats.connectedAt = Date.now();
    this._setState('VERSION_EXCHANGE', 'TCP connected, exchanging protocol version');

    sock.on('data', (chunk) => {
      this.stats.rxBytes += chunk.length;
      this.parser.push(chunk);
    });

    sock.on('close', () => {
      this._logSystem('info', 'TCP socket closed');
      this._cleanupSocketOnly();
      if (this.server) {
        this._setState('LISTENING', `Listening on ${this.host}:${this.port}`);
      } else {
        this._setState('DISCONNECTED', 'Connection closed');
      }
    });

    sock.on('error', (err) => {
      this._logSystem('error', `Socket error: ${err.message}`);
    });

    // Step 1 of AAP: Head Unit sends VERSION_REQUEST (1.6) unencrypted on Channel 0
    this._sendAAPMessage({
      channelId: CHANNELS.CONTROL,
      isControl: false,
      isEncrypted: false,
      payload: buildVersionRequest(1, 6),
      summary: 'Version 1.6',
    }).catch((err) => this._logSystem('error', `Failed sending VERSION_REQUEST: ${err.message}`));
  }

  // ==========================================================================
  // Sending AAP Messages (Serialized Queue)
  // ==========================================================================

  _sendAAPMessage({ channelId, isControl = false, isEncrypted = false, payload, summary = '' }) {
    this._outQueue = this._outQueue.then(async () => {
      if (!this.socket || this.socket.destroyed) return;

      const msgId = payload.length >= 2 ? payload.readUInt16BE(0) : null;
      const bodyBuf = payload.length >= 2 ? payload.subarray(2) : payload;
      const msgName = msgId !== null ? getMessageName(channelId, isControl, msgId) : 'RAW';

      let wirePayload = payload;
      if (isEncrypted) {
        if (!this.tlsSession || !this.tlsSession.handshakeComplete) {
          throw new Error(`Cannot send encrypted ${msgName} before TLS handshake completes`);
        }
        wirePayload = await this.tlsSession.encrypt(payload);
      }

      const frames = encodeFrames({
        channelId,
        payload: wirePayload,
        isControl,
        isEncrypted,
      });

      let totalWireBytes = 0;
      for (const f of frames) {
        totalWireBytes += f.length;
        this.socket.write(f);
      }

      this.stats.txFrames += frames.length;
      this.stats.txBytes += totalWireBytes;
      if (this.channels[channelId]) {
        this.channels[channelId].txCount++;
      }

      const shouldDecodeProto =
        msgId !== CONTROL_MSG.VERSION_REQUEST &&
        msgId !== CONTROL_MSG.VERSION_RESPONSE &&
        msgId !== CONTROL_MSG.SSL_HANDSHAKE;

      this._recordPacket({
        direction: 'TX',
        channelId,
        flags: frames[0].readUInt8(1),
        isControl,
        isEncrypted,
        msgId,
        msgName,
        bodyBuf,
        rawSize: totalWireBytes,
        decoded: shouldDecodeProto ? decodeProtobufGeneric(bodyBuf) : null,
        summary,
      });
    });

    return this._outQueue;
  }

  // ==========================================================================
  // Receiving AAP Messages (Serialized Queue)
  // ==========================================================================

  _enqueueIncoming(frameMsg) {
    this._inQueue = this._inQueue
      .then(() => this._handleIncomingMessage(frameMsg))
      .catch((err) => {
        this._logSystem('error', `Error handling incoming frame on ch ${frameMsg.channelId}: ${err.message}`);
      });
  }

  async _handleIncomingMessage(frameMsg) {
    const { channelId, flags, isControl, isEncrypted } = frameMsg;
    this.stats.rxFrames += frameMsg.frameCount || 1;
    if (this.channels[channelId]) {
      this.channels[channelId].rxCount++;
      this.channels[channelId].rxBytes += frameMsg.payload.length;
    }

    let plainPayload = frameMsg.payload;
    if (isEncrypted) {
      if (!this.tlsSession || !this.tlsSession.handshakeComplete) {
        this._logSystem('warn', `Received encrypted frame on ch ${channelId} before TLS ready`);
        return;
      }
      plainPayload = await this.tlsSession.decrypt(frameMsg.payload);
    }

    if (plainPayload.length < 2) {
      this._recordPacket({
        direction: 'RX',
        channelId,
        flags,
        isControl,
        isEncrypted,
        msgId: null,
        msgName: 'SHORT_FRAME',
        bodyBuf: plainPayload,
        rawSize: frameMsg.rawFrame.length,
        summary: `${plainPayload.length} bytes`,
      });
      return;
    }

    const msgId = plainPayload.readUInt16BE(0);
    const bodyBuf = plainPayload.subarray(2);
    const msgName = getMessageName(channelId, isControl, msgId);

    // Special binary messages (Version, SSL Handshake, Media bulk)
    const isMediaBulk =
      channelId >= 3 &&
      channelId <= 6 &&
      (msgId === AV_MSG.MEDIA_WITH_TIMESTAMP || msgId === AV_MSG.MEDIA_INDICATION);

    const shouldDecodeProto =
      !isMediaBulk &&
      msgId !== CONTROL_MSG.VERSION_REQUEST &&
      msgId !== CONTROL_MSG.VERSION_RESPONSE &&
      msgId !== CONTROL_MSG.SSL_HANDSHAKE;

    const decoded = shouldDecodeProto ? decodeProtobufGeneric(bodyBuf) : null;
    let summary = '';

    if (channelId === CHANNELS.CONTROL && msgId === CONTROL_MSG.VERSION_RESPONSE && bodyBuf.length >= 6) {
      const maj = bodyBuf.readUInt16BE(0);
      const min = bodyBuf.readUInt16BE(2);
      const status = bodyBuf.readUInt16BE(4);
      summary = `v${maj}.${min} status=${status === 0 ? 'OK' : status}`;
    } else if (channelId === CHANNELS.CONTROL && msgId === CONTROL_MSG.SSL_HANDSHAKE) {
      summary = `TLS handshake record (${bodyBuf.length} B)`;
    } else if (isMediaBulk) {
      summary = `${CHANNEL_NAMES[channelId]} payload (${bodyBuf.length} B)`;
    }

    this._recordPacket({
      direction: 'RX',
      channelId,
      flags,
      isControl,
      isEncrypted,
      msgId,
      msgName,
      bodyBuf,
      rawSize: frameMsg.rawFrame.length,
      decoded,
      summary,
    });

    // Dispatch by channel & message ID
    if (channelId === CHANNELS.CONTROL || isControl) {
      await this._handleControlMessage(channelId, msgId, bodyBuf, decoded);
    } else if (channelId === CHANNELS.INPUT) {
      await this._handleInputMessage(msgId, bodyBuf, decoded);
    } else if (channelId === CHANNELS.SENSOR) {
      await this._handleSensorMessage(msgId, bodyBuf, decoded);
    } else if (channelId >= CHANNELS.VIDEO && channelId <= CHANNELS.AV_INPUT) {
      await this._handleAVMessage(channelId, msgId, bodyBuf, decoded);
    }
  }

  async _handleControlMessage(channelId, msgId, bodyBuf, decoded) {
    switch (msgId) {
      case CONTROL_MSG.VERSION_RESPONSE: {
        if (bodyBuf.length >= 6) {
          const maj = bodyBuf.readUInt16BE(0);
          const min = bodyBuf.readUInt16BE(2);
          const status = bodyBuf.readUInt16BE(4);
          this.stats.protocolVersion = `${maj}.${min}`;
          this._logSystem('info', `Phone version response: v${maj}.${min} (status=${status})`);
          if (status === 0) {
            this._startTLSHandshake();
          } else {
            this._logSystem('error', `Incompatible AAP version status=${status}`);
          }
        }
        break;
      }

      case CONTROL_MSG.SSL_HANDSHAKE: {
        if (this.tlsSession) {
          this.tlsSession.feedHandshake(bodyBuf);
        }
        break;
      }

      case CONTROL_MSG.SERVICE_DISCOVERY_REQUEST: {
        this._setState('SERVICE_DISCOVERY', 'Responding to Service Discovery Request');
        const dims = this.getResolutionDims();
        const resp = buildServiceDiscoveryResponse({
          ...this.config,
          width: dims.width,
          height: dims.height,
        });
        await this._sendAAPMessage({
          channelId: CHANNELS.CONTROL,
          isControl: false,
          isEncrypted: true,
          payload: resp,
          summary: `${this.config.headUnitName} (${this.config.resolution}@${this.config.fps}fps)`,
        });
        this._setState('ACTIVE', 'Android Auto session active');
        this._startPingLoop();
        break;
      }

      case CONTROL_MSG.CHANNEL_OPEN_REQUEST: {
        const targetCh = decoded?.find((f) => f.field === 2)?.value ?? channelId;
        if (this.channels[targetCh]) {
          this.channels[targetCh].open = true;
        }
        this._logSystem('info', `Opening channel ${targetCh} (${CHANNEL_NAMES[targetCh] || 'Unknown'})`);
        await this._sendAAPMessage({
          channelId: targetCh,
          isControl: true,
          isEncrypted: true,
          payload: buildChannelOpenResponse(0),
          summary: `Channel ${targetCh} OK`,
        });
        this.emit('state', { state: this.state, detail: `Channel ${targetCh} opened`, status: this.getStatus() });
        break;
      }

      case CONTROL_MSG.PING_REQUEST: {
        const tsField = decoded?.find((f) => f.field === 1);
        const ts = tsField ? BigInt(tsField.value) : BigInt(Date.now());
        await this._sendAAPMessage({
          channelId: CHANNELS.CONTROL,
          isControl: false,
          isEncrypted: true,
          payload: buildPingResponse(ts),
          summary: `Pong ts=${ts}`,
        });
        break;
      }

      case CONTROL_MSG.PING_RESPONSE: {
        const tsField = decoded?.find((f) => f.field === 1);
        if (tsField) {
          const tsKey = String(tsField.value);
          const sentAt = this._pendingPings.get(tsKey);
          if (sentAt !== undefined) {
            this._pendingPings.delete(tsKey);
            const rtt = Math.max(0, Date.now() - sentAt);
            this.stats.lastLatencyMs = rtt;
            this.stats.latencyHistory.push(rtt);
            if (this.stats.latencyHistory.length > 30) this.stats.latencyHistory.shift();
            const sum = this.stats.latencyHistory.reduce((a, b) => a + b, 0);
            this.stats.avgLatencyMs = Math.round((sum / this.stats.latencyHistory.length) * 10) / 10;
            this.emit('telemetry', this.getStatus());
          }
        }
        break;
      }

      case CONTROL_MSG.AUDIO_FOCUS_REQUEST: {
        const reqType = decoded?.find((f) => f.field === 1)?.value ?? 1;
        const grantState =
          reqType === 4 ? AUDIO_FOCUS_STATE.LOSS : AUDIO_FOCUS_STATE.GAIN;
        await this._sendAAPMessage({
          channelId: CHANNELS.CONTROL,
          isControl: false,
          isEncrypted: true,
          payload: buildAudioFocusResponse(grantState, false),
          summary: `AudioFocus=${grantState === AUDIO_FOCUS_STATE.GAIN ? 'GAIN' : 'LOSS'}`,
        });
        break;
      }

      case CONTROL_MSG.NAV_FOCUS_REQUEST: {
        await this._sendAAPMessage({
          channelId: CHANNELS.CONTROL,
          isControl: false,
          isEncrypted: true,
          payload: buildNavFocusResponse(2),
          summary: 'NavFocus=PROJECTED',
        });
        break;
      }

      case CONTROL_MSG.BYEBYE_REQUEST: {
        this._logSystem('info', 'Received ByeByeRequest from phone');
        await this._sendAAPMessage({
          channelId: CHANNELS.CONTROL,
          isControl: false,
          isEncrypted: true,
          payload: buildByeByeResponse(),
          summary: 'ByeBye ACK',
        });
        break;
      }
    }
  }

  async _handleInputMessage(msgId) {
    if (msgId === INPUT_MSG.BINDING_REQUEST) {
      if (this.channels[CHANNELS.INPUT]) {
        this.channels[CHANNELS.INPUT].setupComplete = true;
      }
      await this._sendAAPMessage({
        channelId: CHANNELS.INPUT,
        isControl: false,
        isEncrypted: true,
        payload: buildInputBindingResponse(0),
        summary: 'Input binding OK',
      });
    }
  }

  async _handleSensorMessage(msgId, bodyBuf, decoded) {
    if (msgId === SENSOR_MSG.SENSOR_START_REQUEST) {
      const sensorType = decoded?.find((f) => f.field === 1)?.value;
      if (this.channels[CHANNELS.SENSOR]) {
        this.channels[CHANNELS.SENSOR].setupComplete = true;
      }
      await this._sendAAPMessage({
        channelId: CHANNELS.SENSOR,
        isControl: false,
        isEncrypted: true,
        payload: buildSensorStartResponse(0),
        summary: `Sensor ${sensorType ?? '?'} OK`,
      });
      // Immediately send initial state for requested sensor
      if (sensorType === 13) await this.sendSensorDrivingStatus(this.sensors.drivingStatus);
      else if (sensorType === 10) await this.sendSensorNightMode(this.sensors.nightMode);
      else if (sensorType === 7) await this.sendSensorParkingBrake(this.sensors.parkingBrake);
    }
  }

  async _handleAVMessage(channelId, msgId, bodyBuf, decoded) {
    const ch = this.channels[channelId];
    switch (msgId) {
      case AV_MSG.SETUP_REQUEST: {
        if (ch) ch.setupComplete = true;
        await this._sendAAPMessage({
          channelId,
          isControl: false,
          isEncrypted: true,
          payload: buildAVSetupResponse(2, 1, [0]),
          summary: `${CHANNEL_NAMES[channelId]} Setup OK`,
        });
        if (channelId === CHANNELS.VIDEO) {
          await this._sendAAPMessage({
            channelId: CHANNELS.VIDEO,
            isControl: false,
            isEncrypted: true,
            payload: buildVideoFocusIndication(VIDEO_FOCUS_MODE.PROJECTED, true),
            summary: 'VideoFocus=PROJECTED',
          });
        }
        break;
      }

      case AV_MSG.START_INDICATION: {
        const session = decoded?.find((f) => f.field === 1)?.value ?? 0;
        this._avSessions.set(channelId, session);
        if (ch) ch.streaming = true;
        this.emit('state', { state: this.state, detail: `${CHANNEL_NAMES[channelId]} streaming`, status: this.getStatus() });
        break;
      }

      case AV_MSG.STOP_INDICATION: {
        if (ch) ch.streaming = false;
        break;
      }

      case AV_MSG.VIDEO_FOCUS_REQUEST: {
        await this._sendAAPMessage({
          channelId: CHANNELS.VIDEO,
          isControl: false,
          isEncrypted: true,
          payload: buildVideoFocusIndication(VIDEO_FOCUS_MODE.PROJECTED, false),
          summary: 'VideoFocus=PROJECTED',
        });
        break;
      }

      case AV_MSG.MEDIA_WITH_TIMESTAMP:
      case AV_MSG.MEDIA_INDICATION: {
        const hasTimestamp = msgId === AV_MSG.MEDIA_WITH_TIMESTAMP && bodyBuf.length >= 8;
        const timestampUs = hasTimestamp ? Number(bodyBuf.readBigUInt64BE(0)) : Date.now() * 1000;
        const mediaData = hasTimestamp ? bodyBuf.subarray(8) : bodyBuf;

        if (channelId === CHANNELS.VIDEO) {
          this.stats.videoFrames++;
          this.emit('video', {
            timestampUs,
            data: mediaData,
            frameNumber: this.stats.videoFrames,
          });
        } else {
          this.stats.audioFrames++;
          this.emit('audio', {
            channelId,
            timestampUs,
            data: mediaData,
          });
        }

        const session = this._avSessions.get(channelId) ?? 0;
        await this._sendAAPMessage({
          channelId,
          isControl: false,
          isEncrypted: true,
          payload: buildAVMediaAck(session, 1),
          summary: `ACK session=${session}`,
        });
        break;
      }
    }
  }

  // ==========================================================================
  // TLS Handshake
  // ==========================================================================

  _startTLSHandshake() {
    this._setState('TLS_HANDSHAKE', 'Negotiating TLS 1.2 tunnel');
    this._logSystem('info', 'Starting TLS 1.2 handshake over AAP Channel 0');

    this.tlsSession = new AAPTLSSession({
      isServer: false,
      cert: this.certs.cert,
      key: this.certs.key,
    });

    this.tlsSession.on('handshakeData', (chunk) => {
      const payload = wrapWithMsgId(CONTROL_MSG.SSL_HANDSHAKE, chunk);
      this._sendAAPMessage({
        channelId: CHANNELS.CONTROL,
        isControl: false,
        isEncrypted: false,
        payload,
        summary: `TLS Client Handshake (${chunk.length} B)`,
      }).catch((err) => this._logSystem('error', `TLS handshake TX error: ${err.message}`));
    });

    this.tlsSession.on('secure', async () => {
      const cipher = this.tlsSession.socket.getCipher();
      this.stats.tlsCipher = cipher ? `${cipher.name} (${cipher.version})` : 'TLSv1.2';
      this._logSystem('info', `TLS handshake complete! Cipher: ${this.stats.tlsCipher}`);
      this._setState('AUTH_COMPLETE', 'TLS secured, sending AuthComplete');

      await this._sendAAPMessage({
        channelId: CHANNELS.CONTROL,
        isControl: false,
        isEncrypted: true,
        payload: buildAuthComplete(0),
        summary: 'AuthComplete OK',
      });
    });

    this.tlsSession.on('error', (err) => {
      this._logSystem('error', `TLS session error: ${err.message}`);
    });

    this.tlsSession.start();
  }

  _startPingLoop() {
    if (this._pingTimer) clearInterval(this._pingTimer);
    if (!this.config.autoPing) return;
    this._pingTimer = setInterval(() => {
      if (this.state === 'ACTIVE') {
        this.sendPing().catch(() => {});
      }
    }, 3000);
  }

  // ==========================================================================
  // User Actions (Touch, Buttons, Sensors, Ping, Raw Frame Injection)
  // ==========================================================================

  async sendPing() {
    if (!this.tlsSession?.handshakeComplete) return;
    const ts = Date.now();
    this._pendingPings.set(String(ts), ts);
    await this._sendAAPMessage({
      channelId: CHANNELS.CONTROL,
      isControl: false,
      isEncrypted: true,
      payload: buildPingRequest(ts),
      summary: `Ping ts=${ts}`,
    });
  }

  async sendTouch({ x, y, action = 0, pointerId = 0 }) {
    if (!this.tlsSession?.handshakeComplete) return;
    await this._sendAAPMessage({
      channelId: CHANNELS.INPUT,
      isControl: false,
      isEncrypted: true,
      payload: buildTouchInputEvent({ x, y, action, pointerId }),
      summary: `Touch ${['PRESS', 'RELEASE', 'DRAG'][action] || action} (${Math.round(x)}, ${Math.round(y)})`,
    });
  }

  async sendButton({ scanCode, isPressed = true, label = '' }) {
    if (!this.tlsSession?.handshakeComplete) return;
    await this._sendAAPMessage({
      channelId: CHANNELS.INPUT,
      isControl: false,
      isEncrypted: true,
      payload: buildButtonInputEvent({ scanCode, isPressed }),
      summary: `Button ${label || scanCode} ${isPressed ? 'DOWN' : 'UP'}`,
    });
  }

  async sendSensorNightMode(isNight) {
    this.sensors.nightMode = Boolean(isNight);
    if (!this.tlsSession?.handshakeComplete) return;
    await this._sendAAPMessage({
      channelId: CHANNELS.SENSOR,
      isControl: false,
      isEncrypted: true,
      payload: buildSensorEventNightMode(this.sensors.nightMode),
      summary: `NightMode=${this.sensors.nightMode}`,
    });
  }

  async sendSensorDrivingStatus(status) {
    this.sensors.drivingStatus = Number(status);
    if (!this.tlsSession?.handshakeComplete) return;
    await this._sendAAPMessage({
      channelId: CHANNELS.SENSOR,
      isControl: false,
      isEncrypted: true,
      payload: buildSensorEventDrivingStatus(this.sensors.drivingStatus),
      summary: `DrivingStatus=${this.sensors.drivingStatus === 0 ? 'PARKED' : 'MOVING'}`,
    });
  }

  async sendSensorParkingBrake(engaged) {
    this.sensors.parkingBrake = Boolean(engaged);
    if (!this.tlsSession?.handshakeComplete) return;
    await this._sendAAPMessage({
      channelId: CHANNELS.SENSOR,
      isControl: false,
      isEncrypted: true,
      payload: buildSensorEventParkingBrake(this.sensors.parkingBrake),
      summary: `ParkingBrake=${this.sensors.parkingBrake}`,
    });
  }

  async sendSensorSpeed(speedKmh) {
    this.sensors.speedKmh = Number(speedKmh);
    if (!this.tlsSession?.handshakeComplete) return;
    await this._sendAAPMessage({
      channelId: CHANNELS.SENSOR,
      isControl: false,
      isEncrypted: true,
      payload: buildSensorEventSpeed(this.sensors.speedKmh),
      summary: `Speed=${this.sensors.speedKmh} km/h`,
    });
  }

  async sendSensorLocation(lat, lon) {
    this.sensors.lat = Number(lat);
    this.sensors.lon = Number(lon);
    if (!this.tlsSession?.handshakeComplete) return;
    await this._sendAAPMessage({
      channelId: CHANNELS.SENSOR,
      isControl: false,
      isEncrypted: true,
      payload: buildSensorEventLocation(this.sensors.lat, this.sensors.lon),
      summary: `GPS (${this.sensors.lat.toFixed(4)}, ${this.sensors.lon.toFixed(4)})`,
    });
  }

  async sendRawFrame({ channelId, msgId, hexBody = '', isControl = false, isEncrypted = true }) {
    const cleanHex = hexBody.replace(/[^0-9a-fA-F]/g, '');
    const bodyBuf = cleanHex.length > 0 ? Buffer.from(cleanHex, 'hex') : Buffer.alloc(0);
    const payload = wrapWithMsgId(Number(msgId), bodyBuf);
    await this._sendAAPMessage({
      channelId: Number(channelId),
      isControl: Boolean(isControl),
      isEncrypted: Boolean(isEncrypted),
      payload,
      summary: `Custom injected frame (${bodyBuf.length} B)`,
    });
  }

  updateConfig(partial) {
    this.config = { ...this.config, ...partial };
    this.emit('state', { state: this.state, detail: 'Config updated', status: this.getStatus() });
  }

  clearPackets() {
    this.packets = [];
    this.packetSeq = 0;
  }
}

module.exports = { HeadUnitController };
