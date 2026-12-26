# AutoLab — Windows Android Auto Head Unit & Protocol Debugger

A zero-dependency Windows desktop application that acts as an **Android Auto Head Unit (Car Unit)** to test, inspect, and debug Android Auto connections from your personal Android device.

## Features

- **Full Android Auto Protocol (AAP / GAL) Stack**:
  - Binary framing & multi-frame reassembly (`src/protocol/framer.js`)
  - TLS 1.2 tunnel over AAP `SSL_HANDSHAKE` (`0x0003`) frames using Memory BIO (`src/protocol/tls-session.js`)
  - Pure-JS Protobuf encoder & generic wire-format decoder (`src/protocol/protobuf.js`)
  - Full control, video sink, audio sinks (media/speech/system), input, and sensor channel state machine (`src/protocol/headunit.js`)
- **Three Connection Modes**:
  1. **ADB / TCP Client (DHU Mode)**: Connects to your Android phone's built-in Android Auto Head Unit Server (`127.0.0.1:5277` via `adb forward tcp:5277 tcp:5277`) with a built-in **ADB Forward** button.
  2. **TCP Server (Listen Mode)**: Listens on TCP port `5277` for incoming wireless or reverse-forwarded connections.
  3. **Built-in Mock Phone**: Runs a simulated Android Auto phone over TCP + TLS 1.2 so you can verify the full handshake, touch/button events, sensors, and protocol inspector immediately.
- **Virtual Car Display**:
  - Hardware-accelerated H.264 video decoding via Chromium WebCodecs (`VideoDecoder`)
  - WebAudio PCM playback for Media (48 kHz stereo) & Speech/System (16 kHz mono)
  - Full touchscreen input (`PRESS`, `DRAG`, `RELEASE`) and car hardware buttons (Home, Back, Voice, Media, Call)
- **Live Protocol Debugger**:
  - Real-time TX/RX packet trace with channel/direction/text filters
  - Click any frame to inspect decoded Protobuf fields and raw Hex/ASCII dump
  - Vehicle sensor simulator (Night Mode, Driving Status, Parking Brake, Speed, GPS)
  - Raw AAP frame injector & JSON trace export

## Quick Start (Windows)

Double-click **`launch.bat`** (or run `Start-AndroidAutoHeadUnit.ps1`).  
It starts the local Node.js Head Unit backend and opens AutoLab in a dedicated desktop app window (via Microsoft Edge / Chrome App Mode).

Or run from a terminal:

```powershell
npm start
# Open http://127.0.0.1:38450
```

## Connecting Your Personal Android Phone

1. On your Android phone, open **Android Auto Settings** and tap **Version** 10 times to enable **Developer settings**.
2. Open **⋮ → Developer settings → Start head unit server**.
3. Connect your phone via USB (with USB Debugging enabled).
4. In AutoLab, click **ADB Forward** (runs `adb forward tcp:5277 tcp:5277`), select **ADB / TCP Client (DHU)**, and click **Connect**.

## Running Tests

```powershell
npm test
```
