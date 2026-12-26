'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const http = require('http');

const { encodeFrames, AAPFrameParser, CHANNELS, MAX_FRAME_PAYLOAD } = require('../src/protocol/framer');
const {
  decodeProtobufGeneric,
  buildServiceDiscoveryResponse,
  buildTouchInputEvent,
  buildSensorEventNightMode,
  CONTROL_MSG,
} = require('../src/protocol/protobuf');
const { generateSelfSignedCert } = require('../src/protocol/tls-session');
const { HeadUnitController } = require('../src/protocol/headunit');
const { MockAndroidPhone } = require('../src/protocol/mock-phone');
const { createAppServer } = require('../src/server/app');

function httpRequest(port, method, urlPath, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ statusCode: res.statusCode, body: data }));
      }
    );
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

test('AAP Framer encodes and reassembles multi-frame fragmented payloads', () => {
  const bigPayload = Buffer.alloc(MAX_FRAME_PAYLOAD * 2 + 513);
  for (let i = 0; i < bigPayload.length; i++) bigPayload[i] = i & 0xff;

  const frames = encodeFrames({
    channelId: CHANNELS.VIDEO,
    payload: bigPayload,
    isControl: false,
    isEncrypted: true,
  });

  assert.equal(frames.length, 3, 'Should split into 3 wire frames');

  const received = [];
  const parser = new AAPFrameParser((msg) => received.push(msg));
  // Feed in arbitrary small TCP chunks to verify stream reassembly
  const stream = Buffer.concat(frames);
  for (let i = 0; i < stream.length; i += 777) {
    parser.push(stream.subarray(i, i + 777));
  }

  assert.equal(received.length, 1);
  assert.equal(received[0].channelId, CHANNELS.VIDEO);
  assert.equal(received[0].isEncrypted, true);
  assert.equal(received[0].frameCount, 3);
  assert.equal(Buffer.compare(received[0].payload, bigPayload), 0);
});

test('Protobuf encoder and generic decoder roundtrip AAP messages', () => {
  const sd = buildServiceDiscoveryResponse({ headUnitName: 'Test Car HU', resolution: '720p', fps: 60 });
  assert.equal(sd.readUInt16BE(0), CONTROL_MSG.SERVICE_DISCOVERY_RESPONSE);
  const fields = decodeProtobufGeneric(sd.subarray(2));
  assert.ok(Array.isArray(fields) && fields.length > 5);
  const huNameField = fields.find((f) => f.field === 2);
  assert.equal(huNameField.value, 'Test Car HU');

  const touch = buildTouchInputEvent({ x: 640, y: 360, action: 0 });
  const touchFields = decodeProtobufGeneric(touch.subarray(2));
  assert.ok(touchFields.find((f) => f.field === 3), 'Should contain touch_event message field 3');

  const night = buildSensorEventNightMode(true);
  const nightFields = decodeProtobufGeneric(night.subarray(2));
  assert.ok(nightFields.find((f) => f.field === 10), 'Should contain night_mode field 10');
});

test('Self-signed X.509 certificate generator produces valid PEM cert and key', () => {
  const { cert, key } = generateSelfSignedCert('Unit Test HU');
  assert.ok(cert.startsWith('-----BEGIN CERTIFICATE-----'));
  assert.ok(key.startsWith('-----BEGIN PRIVATE KEY-----'));
});

test('End-to-end AAP + TLS 1.2 handshake, channel setup, ping, touch, and sensors', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autolab-test-'));
  const phone = new MockAndroidPhone({ certsDir: tmpDir });
  const hu = new HeadUnitController({ certsDir: tmpDir, config: { autoPing: false } });

  try {
    const port = await phone.start(0);
    let activeTimer;
    const activePromise = new Promise((resolve, reject) => {
      activeTimer = setTimeout(() => reject(new Error('Timed out waiting for ACTIVE state')), 5000);
      hu.on('state', (evt) => {
        if (evt.state === 'ACTIVE') {
          clearTimeout(activeTimer);
          resolve(evt.status);
        }
      });
    });

    try {
      await hu.connectClient('127.0.0.1', port);
      await activePromise;
    } finally {
      clearTimeout(activeTimer);
    }

    // Wait briefly for channel open + AV setup + sensor start to finish
    await new Promise((r) => setTimeout(r, 250));

    const status = hu.getStatus();
    assert.equal(status.state, 'ACTIVE');
    assert.equal(status.stats.protocolVersion, '1.6');
    assert.ok(status.stats.tlsCipher, 'TLS cipher should be negotiated');

    const videoCh = status.channels.find((c) => c.id === CHANNELS.VIDEO);
    const inputCh = status.channels.find((c) => c.id === CHANNELS.INPUT);
    const sensorCh = status.channels.find((c) => c.id === CHANNELS.SENSOR);
    assert.equal(videoCh.open, true);
    assert.equal(videoCh.streaming, true);
    assert.equal(inputCh.setupComplete, true);
    assert.equal(sensorCh.setupComplete, true);

    // Verify Ping RTT
    await hu.sendPing();
    await new Promise((r) => setTimeout(r, 100));
    assert.notEqual(hu.getStatus().stats.lastLatencyMs, null);

    // Verify Touch & Sensor delivery to Mock Phone
    const inputPromise = new Promise((resolve) => phone.once('input', resolve));
    await hu.sendTouch({ x: 320, y: 240, action: 0 });
    const rxInput = await inputPromise;
    assert.ok(rxInput);

    const sensorPromise = new Promise((resolve) => phone.once('sensor', resolve));
    await hu.sendSensorNightMode(true);
    const rxSensor = await sensorPromise;
    assert.ok(rxSensor);

    assert.ok(hu.packets.length >= 15, `Expected >= 15 captured packets, got ${hu.packets.length}`);
  } finally {
    await hu.disconnect(true);
    await phone.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Desktop App HTTP server serves UI and API endpoints cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autolab-app-'));
  const app = createAppServer({ port: 0, certsDir: tmpDir });
  try {
    const port = await app.start();

    const htmlRes = await httpRequest(port, 'GET', '/');
    assert.equal(htmlRes.statusCode, 200);
    assert.ok(htmlRes.body.includes('AutoLab'));

    const connRes = await httpRequest(port, 'POST', '/api/connect', { mode: 'mock' });
    assert.equal(connRes.statusCode, 200);
    const connJson = JSON.parse(connRes.body);
    assert.equal(connJson.ok, true);

    await new Promise((r) => setTimeout(r, 300));

    const statusRes = await httpRequest(port, 'GET', '/api/status');
    const statusJson = JSON.parse(statusRes.body);
    assert.equal(statusJson.status.state, 'ACTIVE');

    const exportRes = await httpRequest(port, 'GET', '/api/export-trace');
    assert.equal(exportRes.statusCode, 200);
    const trace = JSON.parse(exportRes.body);
    assert.ok(trace.packets.length > 0);

    const discRes = await httpRequest(port, 'POST', '/api/disconnect');
    assert.equal(JSON.parse(discRes.body).status.state, 'DISCONNECTED');
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
