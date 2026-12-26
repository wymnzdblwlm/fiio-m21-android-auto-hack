'use strict';

(() => {
  // DOM Elements
  const modeSelect = document.getElementById('modeSelect');
  const hostInput = document.getElementById('hostInput');
  const portInput = document.getElementById('portInput');
  const connectBtn = document.getElementById('connectBtn');
  const adbForwardBtn = document.getElementById('adbForwardBtn');
  const checkAdbBtn = document.getElementById('checkAdbBtn');
  const exportBtn = document.getElementById('exportBtn');
  const statePill = document.getElementById('statePill');
  const latencyBadge = document.getElementById('latencyBadge');

  const resSelect = document.getElementById('resSelect');
  const fpsSelect = document.getElementById('fpsSelect');
  const audioToggleBtn = document.getElementById('audioToggleBtn');
  const huCanvas = document.getElementById('huCanvas');
  const ctx = huCanvas.getContext('2d');
  const touchLayer = document.getElementById('touchLayer');
  const screenOverlay = document.getElementById('screenOverlay');
  const overlayTitle = document.getElementById('overlayTitle');
  const overlayDesc = document.getElementById('overlayDesc');
  const overlayMeta = document.getElementById('overlayMeta');

  const quickNightBtn = document.getElementById('quickNightBtn');
  const quickDriveBtn = document.getElementById('quickDriveBtn');
  const manualPingBtn = document.getElementById('manualPingBtn');
  const syslogList = document.getElementById('syslogList');

  const filterInput = document.getElementById('filterInput');
  const dirFilter = document.getElementById('dirFilter');
  const chFilter = document.getElementById('chFilter');
  const pauseTraceBtn = document.getElementById('pauseTraceBtn');
  const clearTraceBtn = document.getElementById('clearTraceBtn');
  const packetTableBody = document.getElementById('packetTableBody');
  const inspectorTitle = document.getElementById('inspectorTitle');
  const inspectorFlags = document.getElementById('inspectorFlags');
  const inspectorProto = document.getElementById('inspectorProto');
  const inspectorHex = document.getElementById('inspectorHex');

  const statsGrid = document.getElementById('statsGrid');
  const channelTableBody = document.getElementById('channelTableBody');
  const certInfoBox = document.getElementById('certInfoBox');

  const sensorNightCheck = document.getElementById('sensorNightCheck');
  const sensorBrakeCheck = document.getElementById('sensorBrakeCheck');
  const sensorDriveSelect = document.getElementById('sensorDriveSelect');
  const sensorSpeedRange = document.getElementById('sensorSpeedRange');
  const speedVal = document.getElementById('speedVal');
  const gpsLat = document.getElementById('gpsLat');
  const gpsLon = document.getElementById('gpsLon');
  const sendGpsBtn = document.getElementById('sendGpsBtn');

  const injChannel = document.getElementById('injChannel');
  const injMsgId = document.getElementById('injMsgId');
  const injControl = document.getElementById('injControl');
  const injEncrypted = document.getElementById('injEncrypted');
  const injHexBody = document.getElementById('injHexBody');
  const injectFrameBtn = document.getElementById('injectFrameBtn');

  // App State
  let ws = null;
  let currentStatus = null;
  let mockActive = false;
  let packets = [];
  let selectedPacketSeq = null;
  let tracePaused = false;
  let audioEnabled = true;
  let hasRealVideo = false;
  let mockLastEcho = null;

  // WebCodecs H.264 VideoDecoder
  let videoDecoder = null;
  let videoDecoderConfigured = false;

  // WebAudio PCM Player
  let audioCtx = null;
  let nextAudioTime = 0;

  function initVideoDecoder() {
    if (typeof VideoDecoder === 'undefined') {
      appendLog('warn', 'WebCodecs VideoDecoder not available in this browser.');
      return;
    }
    try {
      if (videoDecoder) {
        try { videoDecoder.close(); } catch {}
      }
      videoDecoder = new VideoDecoder({
        output: (frame) => {
          hasRealVideo = true;
          screenOverlay.classList.add('hidden');
          if (huCanvas.width !== frame.displayWidth || huCanvas.height !== frame.displayHeight) {
            huCanvas.width = frame.displayWidth;
            huCanvas.height = frame.displayHeight;
          }
          ctx.drawImage(frame, 0, 0, huCanvas.width, huCanvas.height);
          frame.close();
        },
        error: (err) => {
          appendLog('warn', `H.264 VideoDecoder error: ${err.message}`);
          videoDecoderConfigured = false;
        },
      });
      videoDecoder.configure({
        codec: 'avc1.42E01E',
        optimizeForLatency: true,
      });
      videoDecoderConfigured = true;
    } catch (err) {
      appendLog('warn', `Failed initializing VideoDecoder: ${err.message}`);
    }
  }

  function decodeH264Chunk(bytes, timestampUs) {
    if (!videoDecoder || !videoDecoderConfigured) {
      initVideoDecoder();
      if (!videoDecoderConfigured) return;
    }
    // Check if NAL unit contains IDR (type 5) or SPS (type 7)
    let isKey = false;
    for (let i = 0; i < Math.min(bytes.length - 4, 64); i++) {
      if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) {
        const nalType = bytes[i + 3] & 0x1f;
        if (nalType === 5 || nalType === 7) { isKey = true; break; }
      } else if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1) {
        const nalType = bytes[i + 4] & 0x1f;
        if (nalType === 5 || nalType === 7) { isKey = true; break; }
      }
    }
    try {
      const chunk = new EncodedVideoChunk({
        type: isKey ? 'key' : 'delta',
        timestamp: timestampUs,
        data: bytes,
      });
      videoDecoder.decode(chunk);
    } catch {
      // Ignore until first keyframe arrives
    }
  }

  function playPCMChunk(channelId, bytes) {
    if (!audioEnabled || bytes.length < 4) return;
    try {
      if (!audioCtx) {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        nextAudioTime = audioCtx.currentTime;
      }
      if (audioCtx.state === 'suspended') audioCtx.resume();

      const sampleRate = channelId === 4 ? 48000 : 16000;
      const numChannels = channelId === 4 ? 2 : 1;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const totalSamples = Math.floor(bytes.byteLength / (2 * numChannels));
      if (totalSamples === 0) return;

      const audioBuf = audioCtx.createBuffer(numChannels, totalSamples, sampleRate);
      for (let ch = 0; ch < numChannels; ch++) {
        const out = audioBuf.getChannelData(ch);
        for (let i = 0; i < totalSamples; i++) {
          const offset = (i * numChannels + ch) * 2;
          out[i] = view.getInt16(offset, true) / 32768;
        }
      }
      const src = audioCtx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(audioCtx.destination);
      const now = audioCtx.currentTime;
      if (nextAudioTime < now) nextAudioTime = now + 0.02;
      src.start(nextAudioTime);
      nextAudioTime += audioBuf.duration;
    } catch {}
  }

  // Render Virtual Head Unit Dashboard HUD when active without H.264 stream (e.g. Mock Phone)
  function drawVirtualHUD() {
    if (hasRealVideo) return;
    const w = huCanvas.width;
    const h = huCanvas.height;
    const isNight = currentStatus?.sensors?.nightMode;

    const grad = ctx.createLinearGradient(0, 0, w, h);
    if (isNight) {
      grad.addColorStop(0, '#070b14');
      grad.addColorStop(1, '#111c33');
    } else {
      grad.addColorStop(0, '#10203a');
      grad.addColorStop(1, '#1e3a5f');
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    if (!currentStatus || currentStatus.state !== 'ACTIVE') return;

    // Top car status bar
    ctx.fillStyle = 'rgba(0,0,0,0.45)';
    ctx.fillRect(0, 0, w, 52);
    ctx.fillStyle = '#e5edf8';
    ctx.font = 'bold 20px Segoe UI, sans-serif';
    ctx.fillText(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), 24, 34);
    ctx.fillStyle = '#06b6d4';
    ctx.font = '600 16px Consolas, monospace';
    ctx.fillText(
      `AAP v${currentStatus.stats.protocolVersion || '1.6'}  |  ${currentStatus.stats.tlsCipher || 'TLSv1.2'}  |  ${isNight ? 'NIGHT' : 'DAY'}`,
      140,
      33
    );

    // Center telemetry cards
    ctx.fillStyle = 'rgba(17, 24, 39, 0.78)';
    ctx.strokeStyle = '#3b82f6';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(60, 100, w - 120, h - 180, 16);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#10b981';
    ctx.font = 'bold 28px Segoe UI, sans-serif';
    ctx.fillText(
      mockActive ? 'Mock Android Auto Session Active' : 'Android Auto Session Active (Waiting for H.264 Video)',
      100,
      160
    );

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '18px Consolas, monospace';
    ctx.fillText(`Head Unit: ${currentStatus.config.headUnitName} (${currentStatus.config.width}x${currentStatus.config.height} @ ${currentStatus.config.fps}fps)`, 100, 210);
    ctx.fillText(`Driving: ${currentStatus.sensors.drivingStatus === 0 ? 'PARKED' : 'MOVING'}  |  Speed: ${currentStatus.sensors.speedKmh} km/h  |  Brake: ${currentStatus.sensors.parkingBrake ? 'ON' : 'OFF'}`, 100, 245);
    ctx.fillText(`Packets: RX ${currentStatus.stats.rxFrames} / TX ${currentStatus.stats.txFrames}  |  Ping RTT: ${currentStatus.stats.lastLatencyMs ?? '--'} ms`, 100, 280);

    ctx.fillStyle = '#38bdf8';
    ctx.font = '16px Segoe UI, sans-serif';
    ctx.fillText('Click or drag anywhere on this screen to send AAP Touch InputEventIndication packets.', 100, 340);

    if (mockLastEcho) {
      ctx.fillStyle = '#f59e0b';
      ctx.font = '15px Consolas, monospace';
      ctx.fillText(`Last Phone Echo (${mockLastEcho.kind}): ${JSON.stringify(mockLastEcho.decoded).slice(0, 95)}`, 100, 390);
    }
  }

  // WebSocket Connection
  function connectWS() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}`);
    ws.binaryType = 'arraybuffer';

    ws.onopen = () => appendLog('info', 'Connected to AutoLab Head Unit backend.');
    ws.onclose = () => {
      appendLog('warn', 'Backend WebSocket disconnected. Reconnecting...');
      setTimeout(connectWS, 1500);
    };

    ws.onmessage = (evt) => {
      if (evt.data instanceof ArrayBuffer) {
        const view = new DataView(evt.data);
        const type = view.getUint8(0);
        const chId = view.getUint8(1);
        const tsUs = Number(view.getBigUint64(2, false));
        const payload = new Uint8Array(evt.data, 10);
        if (type === 1) decodeH264Chunk(payload, tsUs);
        else if (type === 2) playPCMChunk(chId, payload);
        return;
      }

      const msg = JSON.parse(evt.data);
      if (msg.type === 'init') {
        mockActive = Boolean(msg.mockActive);
        packets = msg.packets || [];
        updateStatus(msg.status);
        renderPacketTable();
      } else if (msg.type === 'state' || msg.type === 'telemetry') {
        if (msg.mockActive !== undefined) mockActive = Boolean(msg.mockActive);
        updateStatus(msg.status);
      } else if (msg.type === 'log') {
        appendLog(msg.entry.level, msg.entry.message);
      } else if (msg.type === 'packet') {
        packets.push(msg.packet);
        if (packets.length > 1000) packets.shift();
        if (!tracePaused) appendPacketRow(msg.packet);
      } else if (msg.type === 'packetsCleared') {
        packets = [];
        selectedPacketSeq = null;
        renderPacketTable();
      } else if (msg.type === 'mockEcho') {
        mockLastEcho = msg;
        drawVirtualHUD();
      }
    };
  }

  function wsSend(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  function updateStatus(status) {
    if (!status) return;
    currentStatus = status;

    // State pill
    statePill.textContent = status.state;
    statePill.className = 'pill ' + (
      status.state === 'ACTIVE'
        ? 'pill-active'
        : status.state === 'DISCONNECTED'
        ? 'pill-idle'
        : 'pill-warn'
    );

    // Connect button state
    const connected = status.state !== 'DISCONNECTED';
    connectBtn.textContent = connected ? 'Disconnect' : 'Connect';
    connectBtn.className = connected ? 'btn btn-danger' : 'btn btn-primary';

    // Latency badge
    latencyBadge.textContent =
      status.stats.lastLatencyMs !== null
        ? `RTT: ${status.stats.lastLatencyMs} ms`
        : 'RTT: -- ms';

    // Overlay visibility
    if (status.state === 'ACTIVE') {
      screenOverlay.classList.add('hidden');
      drawVirtualHUD();
    } else {
      hasRealVideo = false;
      screenOverlay.classList.remove('hidden');
      overlayTitle.textContent =
        status.state === 'DISCONNECTED'
          ? 'Head Unit Standby'
          : `State: ${status.state}`;
      overlayMeta.textContent =
        status.state === 'LISTENING'
          ? `Waiting for Android phone on ${status.host}:${status.port}`
          : status.stats.tlsCipher
          ? `TLS: ${status.stats.tlsCipher}`
          : '';
      drawVirtualHUD();
    }

    // Sync sensors
    sensorNightCheck.checked = Boolean(status.sensors.nightMode);
    sensorBrakeCheck.checked = Boolean(status.sensors.parkingBrake);
    sensorDriveSelect.value = String(status.sensors.drivingStatus);
    sensorSpeedRange.value = String(status.sensors.speedKmh);
    speedVal.textContent = String(status.sensors.speedKmh);
    quickNightBtn.textContent = status.sensors.nightMode ? 'Night' : 'Day';
    quickNightBtn.classList.toggle('active-toggle', Boolean(status.sensors.nightMode));
    quickDriveBtn.textContent = status.sensors.drivingStatus === 0 ? 'Parked' : 'Moving';
    quickDriveBtn.classList.toggle('active-toggle', status.sensors.drivingStatus !== 0);

    // Cert info
    if (status.certs) {
      certInfoBox.textContent = `Cert: ${status.certs.certPath}\nKey:  ${status.certs.keyPath}\nMode: ${status.certs.custom ? 'Loaded existing PEM' : 'Auto-generated RSA-2048'}`;
    }

    renderChannelsAndStats(status);
  }

  function renderChannelsAndStats(status) {
    const s = status.stats;
    const cards = [
      ['Protocol Version', s.protocolVersion || '--'],
      ['TLS Cipher', s.tlsCipher || '--'],
      ['Avg / Last RTT', s.avgLatencyMs !== null ? `${s.avgLatencyMs} / ${s.lastLatencyMs} ms` : '--'],
      ['RX / TX Frames', `${s.rxFrames} / ${s.txFrames}`],
      ['RX / TX Bytes', `${formatBytes(s.rxBytes)} / ${formatBytes(s.txBytes)}`],
      ['Video / Audio Frames', `${s.videoFrames} / ${s.audioFrames}`],
    ];
    statsGrid.innerHTML = cards
      .map(([k, v]) => `<div class="stat-card"><div class="stat-label">${k}</div><div class="stat-value">${escapeHtml(String(v))}</div></div>`)
      .join('');

    channelTableBody.innerHTML = (status.channels || [])
      .map(
        (ch) => `<tr>
          <td>${ch.id}</td>
          <td>${escapeHtml(ch.name)}</td>
          <td class="${ch.open ? 'badge-ok' : 'badge-no'}">${ch.open ? 'OPEN' : '—'}</td>
          <td class="${ch.setupComplete ? 'badge-ok' : 'badge-no'}">${ch.setupComplete ? 'READY' : '—'}</td>
          <td class="${ch.streaming ? 'badge-ok' : 'badge-no'}">${ch.streaming ? 'LIVE' : '—'}</td>
          <td>${ch.rxCount}</td>
          <td>${ch.txCount}</td>
          <td>${formatBytes(ch.rxBytes)}</td>
        </tr>`
      )
      .join('');
  }

  // Packet Trace Table
  function packetMatchesFilter(pkt) {
    const df = dirFilter.value;
    if (df !== 'ALL' && pkt.direction !== df) return false;
    const cf = chFilter.value;
    if (cf !== 'ALL' && String(pkt.channelId) !== cf) return false;
    const q = filterInput.value.trim().toLowerCase();
    if (q) {
      const hay = `${pkt.msgName} ${pkt.msgIdHex} ${pkt.channelName} ${pkt.summary} ${pkt.hex}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function createPacketRow(pkt) {
    const tr = document.createElement('tr');
    tr.dataset.seq = pkt.seq;
    if (pkt.seq === selectedPacketSeq) tr.classList.add('selected');
    const t = new Date(pkt.timestamp).toISOString().slice(11, 23);
    tr.innerHTML = `
      <td>${pkt.seq}</td>
      <td>${t}</td>
      <td class="${pkt.direction === 'TX' ? 'dir-tx' : 'dir-rx'}">${pkt.direction}</td>
      <td>${pkt.channelId}</td>
      <td>${escapeHtml(pkt.msgName)}</td>
      <td>${pkt.size}</td>
      <td>${escapeHtml(pkt.summary || '')}</td>
    `;
    tr.addEventListener('click', () => selectPacket(pkt, tr));
    return tr;
  }

  function appendPacketRow(pkt) {
    if (!packetMatchesFilter(pkt)) return;
    const wrap = packetTableBody.parentElement.parentElement;
    const atBottom = wrap.scrollTop + wrap.clientHeight >= wrap.scrollHeight - 25;
    packetTableBody.appendChild(createPacketRow(pkt));
    while (packetTableBody.children.length > 500) {
      packetTableBody.removeChild(packetTableBody.firstChild);
    }
    if (atBottom) wrap.scrollTop = wrap.scrollHeight;
  }

  function renderPacketTable() {
    packetTableBody.innerHTML = '';
    const filtered = packets.filter(packetMatchesFilter).slice(-500);
    const frag = document.createDocumentFragment();
    for (const pkt of filtered) frag.appendChild(createPacketRow(pkt));
    packetTableBody.appendChild(frag);
  }

  function selectPacket(pkt, rowEl) {
    selectedPacketSeq = pkt.seq;
    for (const el of packetTableBody.querySelectorAll('tr.selected')) el.classList.remove('selected');
    if (rowEl) rowEl.classList.add('selected');

    inspectorTitle.textContent = `#${pkt.seq} ${pkt.direction} Ch${pkt.channelId} (${pkt.channelName}) — ${pkt.msgName} [${pkt.msgIdHex}]`;
    const flagBits = [];
    if (pkt.isControl) flagBits.push('CTRL');
    if (pkt.isEncrypted) flagBits.push('ENC');
    flagBits.push(`flags=0x${(pkt.flags || 0).toString(16).padStart(2, '0')}`);
    inspectorFlags.textContent = flagBits.join(' | ');

    inspectorProto.textContent = pkt.decoded
      ? JSON.stringify(pkt.decoded, null, 2)
      : '(Binary / Non-Protobuf payload)';
    inspectorHex.textContent = pkt.hex ? formatHexDump(pkt.hex) + (pkt.truncatedHex ? '\n... (truncated)' : '') : '(Empty body)';
  }

  function formatHexDump(hex) {
    const lines = [];
    for (let i = 0; i < hex.length; i += 32) {
      const slice = hex.slice(i, i + 32);
      const bytes = slice.match(/.{1,2}/g) || [];
      const hexPart = bytes.join(' ').padEnd(47, ' ');
      const ascii = bytes
        .map((b) => {
          const code = parseInt(b, 16);
          return code >= 32 && code <= 126 ? String.fromCharCode(code) : '.';
        })
        .join('');
      const off = (i / 2).toString(16).padStart(4, '0');
      lines.push(`${off}  ${hexPart}  ${ascii}`);
    }
    return lines.join('\n');
  }

  function appendLog(level, message) {
    const div = document.createElement('div');
    div.className = `log-${level || 'info'}`;
    const t = new Date().toLocaleTimeString([], { hour12: false });
    div.textContent = `[${t}] ${message}`;
    syslogList.appendChild(div);
    while (syslogList.children.length > 150) syslogList.removeChild(syslogList.firstChild);
    syslogList.scrollTop = syslogList.scrollHeight;
  }

  function formatBytes(n) {
    if (!n) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1048576).toFixed(2)} MB`;
  }

  function escapeHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // ==========================================================================
  // Event Listeners
  // ==========================================================================

  modeSelect.addEventListener('change', () => {
    const m = modeSelect.value;
    hostInput.disabled = m === 'mock';
    portInput.disabled = m === 'mock';
    if (m === 'server' && hostInput.value === '127.0.0.1') hostInput.value = '0.0.0.0';
    if (m === 'client' && hostInput.value === '0.0.0.0') hostInput.value = '127.0.0.1';
  });

  connectBtn.addEventListener('click', async () => {
    const isConnected = currentStatus && currentStatus.state !== 'DISCONNECTED';
    if (isConnected) {
      await fetch('/api/disconnect', { method: 'POST' });
      return;
    }
    const mode = modeSelect.value;
    const host = hostInput.value.trim() || '127.0.0.1';
    const port = Number(portInput.value) || 5277;
    try {
      const resp = await fetch('/api/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, host, port }),
      });
      const data = await resp.json();
      if (!data.ok) appendLog('error', `Connect failed: ${data.error}`);
    } catch (err) {
      appendLog('error', `Connect request failed: ${err.message}`);
    }
  });

  adbForwardBtn.addEventListener('click', async () => {
    const port = Number(portInput.value) || 5277;
    appendLog('info', `Running: adb forward tcp:${port} tcp:5277 ...`);
    const resp = await fetch('/api/adb/forward', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ port }),
    });
    const data = await resp.json();
    if (data.ok) {
      appendLog('info', `ADB forward succeeded (${data.adbPath}): ${data.stdout || `tcp:${port} -> tcp:5277`}`);
    } else {
      appendLog('error', `ADB forward failed: ${data.error || data.stderr}`);
    }
  });

  checkAdbBtn.addEventListener('click', async () => {
    const resp = await fetch('/api/adb/devices');
    const data = await resp.json();
    if (data.ok) appendLog('info', `ADB devices:\n${data.stdout}`);
    else appendLog('error', `ADB check failed: ${data.error}`);
  });

  exportBtn.addEventListener('click', () => {
    window.location.href = '/api/export-trace';
  });

  resSelect.addEventListener('change', () => {
    fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: resSelect.value }),
    });
  });

  fpsSelect.addEventListener('change', () => {
    fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fps: Number(fpsSelect.value) }),
    });
  });

  audioToggleBtn.addEventListener('click', () => {
    audioEnabled = !audioEnabled;
    audioToggleBtn.textContent = audioEnabled ? 'Audio: ON' : 'Audio: MUTED';
  });

  // Touchscreen input -> AAP InputEventIndication
  let pointerDown = false;
  function sendTouchFromEvent(e, action) {
    const rect = touchLayer.getBoundingClientRect();
    const dims = currentStatus?.config || { width: 1280, height: 720 };
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    const x = Math.round(nx * dims.width);
    const y = Math.round(ny * dims.height);

    wsSend({ type: 'touch', x, y, action, pointerId: 0 });

    if (action === 0) {
      const ripple = document.createElement('div');
      ripple.className = 'touch-ripple';
      ripple.style.left = `${e.clientX - rect.left}px`;
      ripple.style.top = `${e.clientY - rect.top}px`;
      touchLayer.appendChild(ripple);
      setTimeout(() => ripple.remove(), 460);
    }
  }

  touchLayer.addEventListener('pointerdown', (e) => {
    pointerDown = true;
    touchLayer.setPointerCapture(e.pointerId);
    sendTouchFromEvent(e, 0);
  });
  touchLayer.addEventListener('pointermove', (e) => {
    if (!pointerDown) return;
    sendTouchFromEvent(e, 2);
  });
  touchLayer.addEventListener('pointerup', (e) => {
    if (!pointerDown) return;
    pointerDown = false;
    sendTouchFromEvent(e, 1);
  });

  // Hardware buttons
  for (const btn of document.querySelectorAll('.hw-btn[data-keycode]')) {
    const scanCode = Number(btn.dataset.keycode);
    const label = btn.dataset.label;
    btn.addEventListener('pointerdown', () => wsSend({ type: 'button', scanCode, isPressed: true, label }));
    btn.addEventListener('pointerup', () => wsSend({ type: 'button', scanCode, isPressed: false, label }));
  }

  quickNightBtn.addEventListener('click', () => {
    const next = !(currentStatus?.sensors?.nightMode);
    wsSend({ type: 'sensor', kind: 'nightMode', value: next });
  });

  quickDriveBtn.addEventListener('click', () => {
    const next = currentStatus?.sensors?.drivingStatus === 0 ? 31 : 0;
    wsSend({ type: 'sensor', kind: 'drivingStatus', value: next });
  });

  manualPingBtn.addEventListener('click', () => wsSend({ type: 'ping' }));

  // Sensor Tab Controls
  sensorNightCheck.addEventListener('change', () => {
    wsSend({ type: 'sensor', kind: 'nightMode', value: sensorNightCheck.checked });
  });
  sensorBrakeCheck.addEventListener('change', () => {
    wsSend({ type: 'sensor', kind: 'parkingBrake', value: sensorBrakeCheck.checked });
  });
  sensorDriveSelect.addEventListener('change', () => {
    wsSend({ type: 'sensor', kind: 'drivingStatus', value: Number(sensorDriveSelect.value) });
  });
  sensorSpeedRange.addEventListener('input', () => {
    speedVal.textContent = sensorSpeedRange.value;
  });
  sensorSpeedRange.addEventListener('change', () => {
    wsSend({ type: 'sensor', kind: 'speed', value: Number(sensorSpeedRange.value) });
  });
  sendGpsBtn.addEventListener('click', () => {
    wsSend({ type: 'sensor', kind: 'location', lat: Number(gpsLat.value), lon: Number(gpsLon.value) });
  });

  // Raw Frame Injector
  injectFrameBtn.addEventListener('click', () => {
    const msgId = parseInt(injMsgId.value.trim(), 16);
    if (Number.isNaN(msgId)) {
      appendLog('error', 'Invalid hex Msg ID');
      return;
    }
    wsSend({
      type: 'rawFrame',
      channelId: Number(injChannel.value) || 0,
      msgId,
      isControl: injControl.checked,
      isEncrypted: injEncrypted.checked,
      hexBody: injHexBody.value.trim(),
    });
  });

  // Trace filters & tabs
  filterInput.addEventListener('input', renderPacketTable);
  dirFilter.addEventListener('change', renderPacketTable);
  chFilter.addEventListener('change', renderPacketTable);

  pauseTraceBtn.addEventListener('click', () => {
    tracePaused = !tracePaused;
    pauseTraceBtn.textContent = tracePaused ? 'Resume' : 'Pause';
    if (!tracePaused) renderPacketTable();
  });

  clearTraceBtn.addEventListener('click', () => {
    fetch('/api/clear-packets', { method: 'POST' });
  });

  for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => {
      for (const t of document.querySelectorAll('.tab')) t.classList.remove('active');
      for (const p of document.querySelectorAll('.tab-panel')) p.classList.remove('active');
      tab.classList.add('active');
      document.getElementById(`tab-${tab.dataset.tab}`).classList.add('active');
    });
  }

  // Boot
  initVideoDecoder();
  connectWS();
})();
