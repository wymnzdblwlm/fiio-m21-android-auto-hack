#!/system/bin/sh
LOGFILE="/data/adb/modules/androidauto_privapp/service.log"
exec > "$LOGFILE" 2>&1
echo "[$(date)] Starting androidauto_privapp service.sh"

# 1. Fix FiiO M21 USB Gadget descriptors
# /vendor/bin/init.qcom.usb.sh unconditionally overwrites serialnumber with "?",
# which breaks USB host tracking / AOA handshakes on head units like Ford SYNC 4.
fix_usb_strings() {
    if [ -d /config/usb_gadget/g1/strings/0x409 ]; then
        SERIAL="$(getprop ro.serialno)"
        if [ -z "$SERIAL" ] || [ "$SERIAL" = "?" ]; then
            SERIAL="$(getprop ro.boot.serialno)"
        fi
        if [ -z "$SERIAL" ] || [ "$SERIAL" = "?" ]; then
            SERIAL="FIIOM21001"
        fi
        printf '%s' "$SERIAL" > /config/usb_gadget/g1/strings/0x409/serialnumber
        printf '%s' "FiiO" > /config/usb_gadget/g1/strings/0x409/manufacturer
        printf '%s' "FiiO M21" > /config/usb_gadget/g1/strings/0x409/product
        echo "[$(date)] USB strings set: manufacturer=$(cat /config/usb_gadget/g1/strings/0x409/manufacturer) product=$(cat /config/usb_gadget/g1/strings/0x409/product) serial=$(cat /config/usb_gadget/g1/strings/0x409/serialnumber)"
    fi
}

# Apply USB string fix early (before user plugs into car)
fix_usb_strings

# 2. Wait for boot completion so RoleManagerService is ready
until [ "$(getprop sys.boot_completed)" = "1" ]; do
    sleep 2
done

# Re-apply USB strings after boot_completed in case init.qcom.usb.sh ran late
fix_usb_strings

# 3. Assign SYSTEM_AUTOMOTIVE_PROJECTION role with retries until verified
# Grants TOGGLE_AUTOMOTIVE_PROJECTION, REQUEST_COMPANION_PROFILE_AUTOMOTIVE_PROJECTION,
# ADD_ALWAYS_UNLOCKED_DISPLAY, and CREATE_VIRTUAL_DEVICE.
# IMPORTANT: Keep bypassing-role-qualification enabled (do NOT set back to false),
# otherwise Android 13 RoleController revokes the role during later reconciliations.
ROLE="android.app.role.SYSTEM_AUTOMOTIVE_PROJECTION"
PKG="com.google.android.projection.gearhead"

ATTEMPT=0
while [ "$ATTEMPT" -lt 30 ]; do
    ATTEMPT=$((ATTEMPT + 1))
    cmd role set-bypassing-role-qualification true >/dev/null 2>&1
    cmd role add-role-holder --user 0 "$ROLE" "$PKG" >/dev/null 2>&1

    if dumpsys role | grep -A 2 "$ROLE" | grep -q "$PKG"; then
        echo "[$(date)] Assigned $ROLE to $PKG on attempt $ATTEMPT"
        break
    fi
    sleep 2
done

# 4. Keep Android Auto exempted from Doze / battery optimization
cmd deviceidle whitelist +com.google.android.projection.gearhead >/dev/null 2>&1
echo "[$(date)] Finished androidauto_privapp service.sh"
