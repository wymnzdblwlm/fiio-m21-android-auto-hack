'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { SimpleWSServer } = require('./ws');
const { HeadUnitController } = require('../protocol/headunit');
const { MockAndroidPhone } = require('../protocol/mock-phone');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const CERTS_DIR = path.join(ROOT_DIR, 'certs');
const HTTP_PORT = Number(process.env.PORT || 38450);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function findAdbExecutable() {
  const candidates = [
    process.env.ADB_PATH,
    path.join(ROOT_DIR, 'tools', 'platform-tools', 'adb.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'adb.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
    'C:\\platform-tools\\adb.exe',
    'adb',
  ].filter(Boolean);

  for (const c of candidates) {
    if (c === 'adb' || fs.existsSync(c)) return c;
  }
  return 'adb';
}

function runAdb(args) {
  return new Promise((resolve) => {
    const adb = findAdbExecutable();
    execFile(adb, args, { timeout: 8000 }, (err, stdout, stderr) => {
      if (err) {
        resolve({
          ok: false,
          adbPath: adb,
          error: err.code === 'ENOENT' ? 'adb not found in PATH or Android SDK folder' : err.message,
          stdout: (stdout || '').trim(),
          stderr: (stderr || '').trim(),
        });
      } else {
        resolve({
          ok: true,
          adbPath: adb,
          stdout: (stdout || '').trim(),
          stderr: (stderr || '').trim(),
        });
      }
    });
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 2 * 1024 * 1024) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function createAppServer(options = {}) {
  const port = options.port ?? HTTP_PORT;
  const headUnit = new HeadUnitController({ certsDir: options.certsDir || CERTS_DIR });
  let mockPhone = null;

  async function stopMockPhone() {
    if (mockPhone) {
      await mockPhone.stop();
      mockPhone = null;
    }
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, `http://127.0.0.1:${port}`);
    const pathname = urlObj.pathname;

    // API endpoints
    if (pathname.startsWith('/api/')) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      try {
        if (req.method === 'GET' && pathname === '/api/status') {
          res.end(JSON.stringify({ ok: true, status: headUnit.getStatus(), mockActive: Boolean(mockPhone) }));
          return;
        }

        if (req.method === 'GET' && pathname === '/api/packets') {
          res.end(JSON.stringify({ ok: true, packets: headUnit.packets }));
          return;
        }

        if (req.method === 'GET' && pathname === '/api/export-trace') {
          res.setHeader('Content-Disposition', 'attachment; filename="android-auto-trace.json"');
          res.end(
            JSON.stringify(
              {
                exportedAt: new Date().toISOString(),
                status: headUnit.getStatus(),
                packets: headUnit.packets,
              },
              null,
              2
            )
          );
          return;
        }

        if (req.method === 'POST' && pathname === '/api/connect') {
          const body = await readJsonBody(req);
          const mode = body.mode || 'client';
          await stopMockPhone();

          if (mode === 'mock') {
            mockPhone = new MockAndroidPhone({ certsDir: options.certsDir || CERTS_DIR });
            const mockPort = await mockPhone.start(0);
            mockPhone.on('input', (decoded) => {
              wss.broadcastJSON({ type: 'mockEcho', kind: 'input', decoded, timestamp: Date.now() });
            });
            mockPhone.on('sensor', (decoded) => {
              wss.broadcastJSON({ type: 'mockEcho', kind: 'sensor', decoded, timestamp: Date.now() });
            });
            await headUnit.connectClient('127.0.0.1', mockPort);
            headUnit.mode = 'mock';
            wss.broadcastJSON({ type: 'state', status: headUnit.getStatus(), mockActive: true });
          } else if (mode === 'server') {
            await headUnit.startServer(Number(body.port || 5277), body.host || '0.0.0.0');
          } else {
            await headUnit.connectClient(body.host || '127.0.0.1', Number(body.port || 5277));
          }

          res.end(JSON.stringify({ ok: true, status: headUnit.getStatus(), mockActive: Boolean(mockPhone) }));
          return;
        }

        if (req.method === 'POST' && pathname === '/api/disconnect') {
          await headUnit.disconnect(true);
          await stopMockPhone();
          res.end(JSON.stringify({ ok: true, status: headUnit.getStatus(), mockActive: false }));
          return;
        }

        if (req.method === 'POST' && pathname === '/api/config') {
          const body = await readJsonBody(req);
          headUnit.updateConfig(body);
          res.end(JSON.stringify({ ok: true, status: headUnit.getStatus() }));
          return;
        }

        if (req.method === 'POST' && pathname === '/api/clear-packets') {
          headUnit.clearPackets();
          wss.broadcastJSON({ type: 'packetsCleared' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (req.method === 'GET' && pathname === '/api/adb/devices') {
          const result = await runAdb(['devices', '-l']);
          res.end(JSON.stringify(result));
          return;
        }

        if (req.method === 'POST' && pathname === '/api/adb/forward') {
          const body = await readJsonBody(req);
          const localPort = Number(body.port || 5277);
          const result = await runAdb(['forward', `tcp:${localPort}`, 'tcp:5277']);
          res.end(JSON.stringify(result));
          return;
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: 'Not found' }));
      } catch (err) {
        res.statusCode = 500;
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    // Static files from public/
    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const fullPath = path.normalize(path.join(PUBLIC_DIR, relPath));
    if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      res.statusCode = 404;
      res.end('Not Found');
      return;
    }

    const ext = path.extname(fullPath).toLowerCase();
    res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
    fs.createReadStream(fullPath).pipe(res);
  });

  const wss = new SimpleWSServer(server);

  // Forward HeadUnit events to all connected UI clients
  headUnit.on('state', (evt) => {
    wss.broadcastJSON({ type: 'state', ...evt, mockActive: Boolean(mockPhone) });
  });

  headUnit.on('telemetry', (status) => {
    wss.broadcastJSON({ type: 'telemetry', status });
  });

  headUnit.on('log', (entry) => {
    wss.broadcastJSON({ type: 'log', entry });
  });

  headUnit.on('packet', (packet) => {
    wss.broadcastJSON({ type: 'packet', packet });
  });

  // Binary framing for media: [type:1 (1=video, 2=audio)][channelId:1][timestampUs:8][payload...]
  headUnit.on('video', ({ timestampUs, data }) => {
    const hdr = Buffer.allocUnsafe(10);
    hdr.writeUInt8(1, 0);
    hdr.writeUInt8(3, 1);
    hdr.writeBigUInt64BE(BigInt(timestampUs), 2);
    wss.broadcastBinary(Buffer.concat([hdr, data]));
  });

  headUnit.on('audio', ({ channelId, timestampUs, data }) => {
    const hdr = Buffer.allocUnsafe(10);
    hdr.writeUInt8(2, 0);
    hdr.writeUInt8(channelId, 1);
    hdr.writeBigUInt64BE(BigInt(timestampUs), 2);
    wss.broadcastBinary(Buffer.concat([hdr, data]));
  });

  wss.on('connection', (client) => {
    client.sendJSON({
      type: 'init',
      status: headUnit.getStatus(),
      packets: headUnit.packets.slice(-200),
      mockActive: Boolean(mockPhone),
    });

    client.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw);
        switch (msg.type) {
          case 'touch':
            await headUnit.sendTouch(msg);
            break;
          case 'button':
            await headUnit.sendButton(msg);
            break;
          case 'sensor':
            if (msg.kind === 'nightMode') await headUnit.sendSensorNightMode(msg.value);
            else if (msg.kind === 'drivingStatus') await headUnit.sendSensorDrivingStatus(msg.value);
            else if (msg.kind === 'parkingBrake') await headUnit.sendSensorParkingBrake(msg.value);
            else if (msg.kind === 'speed') await headUnit.sendSensorSpeed(msg.value);
            else if (msg.kind === 'location') await headUnit.sendSensorLocation(msg.lat, msg.lon);
            break;
          case 'ping':
            await headUnit.sendPing();
            break;
          case 'rawFrame':
            await headUnit.sendRawFrame(msg);
            break;
        }
      } catch (err) {
        client.sendJSON({ type: 'log', entry: { timestamp: Date.now(), level: 'error', message: err.message } });
      }
    });
  });

  return {
    server,
    headUnit,
    start() {
      return new Promise((resolve) => {
        server.listen(port, '127.0.0.1', () => {
          const actualPort = server.address().port;
          resolve(actualPort);
        });
      });
    },
    async stop() {
      await headUnit.disconnect(false);
      await stopMockPhone();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

if (require.main === module) {
  const app = createAppServer();
  app.start().then((actualPort) => {
    console.log(`AutoLab Android Auto Head Unit running at http://127.0.0.1:${actualPort}`);
  });
}

module.exports = { createAppServer };
