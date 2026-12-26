# FiiO M21 Android Auto Hack

Complete Magisk module, troubleshooting guide, and Windows desktop testing toolkit to get **Android Auto** working reliably on the **FiiO M21** (Android 13 DAP).

---

## Why Android Auto Fails on Stock FiiO M21

Because the FiiO M21 is a digital audio player (DAP) rather than an Android Auto–certified phone, three separate issues break Android Auto projection out of the box:

1. **Broken USB Gadget Serial Number (`?`)**: `/vendor/bin/init.qcom.usb.sh` overwrites `/config/usb_gadget/g1/strings/0x409/serialnumber` with `?`, which breaks USB host tracking and AOA handshakes on head units like Ford SYNC 4.
2. **Not a Privileged System App**: Sideloading or installing Android Auto from the Play Store leaves `com.google.android.projection.gearhead` as an unprivileged user app, lacking system permissions such as `MANAGE_USB`, `COMPANION_APPROVE_WIFI_CONNECTIONS`, and `ADD_TRUSTED_DISPLAY`.
3. **Missing Android 13 `internal|role` Permission (`REQUEST_COMPANION_PROFILE_AUTOMOTIVE_PROJECTION`)**:
   - Even after promoting Android Auto to `/system/priv-app` with a `privapp-permissions` XML, connecting to a head unit crashes `com.google.android.projection.gearhead:car` with:
     ```text
     java.lang.IllegalStateException: Failed to register vehicle with CDM
     Caused by: java.lang.SecurityException: Application must hold
       android.permission.REQUEST_COMPANION_PROFILE_AUTOMOTIVE_PROJECTION
       to associate with a device with
       android.app.role.SYSTEM_AUTOMOTIVE_PROJECTION profile.
     ```
   - On Android 13, `REQUEST_COMPANION_PROFILE_AUTOMOTIVE_PROJECTION` has protection level `prot=internal|role` (not `privileged`). It is **only** granted while the package holds `android.app.role.SYSTEM_AUTOMOTIVE_PROJECTION`.
   - **Critical Gotcha**: If `service.sh` calls `cmd role set-bypassing-role-qualification false` after assigning the role, Android's `RoleController` strips the role back off during later reconciliations or app updates because the FiiO M21 ROM's `config_systemAutomotiveProjection` is empty. Leaving `set-bypassing-role-qualification true` keeps the role and its permissions active across reboots.

---

## Repository Structure

```text
fiio-m21-android-auto-hack/
├── magisk-module/
│   └── androidauto_privapp/
│       ├── module.prop
│       ├── service.sh                              # USB serial fix + persistent role assignment
│       └── system/
│           ├── etc/permissions/
│           │   └── privapp-permissions-com.google.android.projection.gearhead.xml
│           └── priv-app/AndroidAuto/
│               └── PLACE_ANDROID_AUTO_APK_HERE.txt
├── autolab/                                        # Custom Windows Android Auto HU & Protocol Debugger
│   ├── launch.bat                                  # One-click AutoLab Windows desktop launcher
│   ├── launch-dhu.bat                              # One-click Google DHU launcher (runs adb forward + DHU)
│   ├── Start-AndroidAutoHeadUnit.ps1
│   ├── package.json
│   ├── src/                                        # AAP framer, Protobuf codec, TLS Memory-BIO, HU controller
│   ├── public/                                     # Car display UI (WebCodecs H.264) & live Packet Inspector
│   └── tests/                                      # Automated end-to-end AAP + TLS 1.2 test suite
└── scripts/
    └── setup-tools.ps1                             # Downloads official Google ADB & Desktop Head Unit (DHU v2.0)
```

---

## Step 1: Install the Magisk Module on FiiO M21

Prerequisites: Rooted FiiO M21 with Magisk (tested on Magisk 30.7, Android 13).

1. Obtain the `arm64-v8a` Android Auto APK (`com.google.android.projection.gearhead`) and copy it to:
   `magisk-module/androidauto_privapp/system/priv-app/AndroidAuto/AndroidAuto.apk`
2. Zip the contents of `magisk-module/androidauto_privapp/` (so `module.prop`, `service.sh`, and `system/` are at the root of the zip).
3. Flash the zip in **Magisk → Modules → Install from storage** and reboot.
4. Verify the role and permissions via ADB:
   ```powershell
   adb shell "su -c 'dumpsys role | grep -A 3 SYSTEM_AUTOMOTIVE_PROJECTION'"
   adb shell "su -c 'dumpsys package com.google.android.projection.gearhead | grep AUTOMOTIVE_PROJECTION'"
   ```
   You should see:
   ```text
   holders=com.google.android.projection.gearhead
   android.permission.TOGGLE_AUTOMOTIVE_PROJECTION: granted=true, flags=[ GRANTED_BY_ROLE]
   android.permission.REQUEST_COMPANION_PROFILE_AUTOMOTIVE_PROJECTION: granted=true, flags=[ GRANTED_BY_ROLE]
   ```

---

## Step 2: Set Up Windows Testing Tools (ADB + Google DHU)

Run the setup script once to download Google's official **Android Platform Tools (`adb`)** and **Desktop Head Unit (`desktop-head-unit.exe` v2.0)** into `autolab/tools/`:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup-tools.ps1
```

---

## Step 3: Test Android Auto Projection on Windows

### Enable Head Unit Server on FiiO M21
1. Open **Android Auto Settings** on the FiiO M21.
2. Scroll to **Version** and tap it **10 times** to unlock Developer Settings.
3. Tap **⋮ → Developer settings → Start head unit server**.
4. Connect the FiiO M21 to your Windows PC via USB with **USB Debugging** enabled.

### Option A — Full Projection Test with Google DHU (Recommended)
Double-click `autolab/launch-dhu.bat`. It automatically runs `adb forward tcp:5277 tcp:5277` and launches Google's official `desktop-head-unit.exe` in 720p mode (`config\default_720p.ini`), which includes Google's signed Head Unit TLS certificate.

In the DHU console, you can test vehicle states live:
- `day` / `night`
- `gear park` / `gear drive`
- `keycode home` / `keycode back`
- `help`

### Option B — Low-Level Protocol Debugging with AutoLab
Double-click `autolab/launch.bat` (or run `npm start` inside `autolab/`) to inspect raw AAP framing, version negotiation, TLS handshake behavior, and Protobuf payloads, or test against AutoLab's built-in **Mock Phone** mode.

*(Note: Real Android Auto validates the head unit's TLS client certificate against Android's trust store, so AutoLab's self-signed certificate will stop at `PROTOCOL_AUTH_FAILED (Error 7)` unless you supply a trusted PEM cert/key in `autolab/certs/headunit.crt` & `headunit.key`.)*

To run AutoLab's automated protocol test suite:
```powershell
cd autolab
npm test
```

---

## Useful Diagnostic Commands

```powershell
# Check connected ADB devices and port forwarding
.\autolab\tools\platform-tools\adb.exe devices -l
.\autolab\tools\platform-tools\adb.exe forward tcp:5277 tcp:5277

# Inspect live Android Auto / Head Unit Server / TLS logs
.\autolab\tools\platform-tools\adb.exe logcat -d -t 500 | Select-String -Pattern "CAR\.|GH\.DHU|AndroidRuntime"

# Check Magisk module boot log on the FiiO M21
.\autolab\tools\platform-tools\adb.exe shell "su -c 'cat /data/adb/modules/androidauto_privapp/service.log'"
```
