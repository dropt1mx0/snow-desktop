#!/usr/bin/env python3
"""Lightweight sensor streaming pointer deltas (evdev) and visible window tops (AT-SPI2)."""

import fcntl
import glob
import json
import math
import os
import selectors
import struct
import sys
import threading
import time

import gi
gi.require_version('Atspi', '2.0')
from gi.repository import Atspi

# Linux input_event: struct timeval (16 bytes on 64-bit) + type (H) + code (H) + value (i)
EVENT_FORMAT = 'llHHi'
EVENT_SIZE = struct.calcsize(EVENT_FORMAT)

EV_SYN = 0x00
EV_KEY = 0x01
EV_REL = 0x02
EV_ABS = 0x03

REL_X = 0x00
REL_Y = 0x01

BTN_TOUCH = 0x14A
ABS_X = 0x00
ABS_Y = 0x01
ABS_MT_SLOT = 0x2F
ABS_MT_TRACKING_ID = 0x39
ABS_MT_POSITION_X = 0x35
ABS_MT_POSITION_Y = 0x36

# ioctl constants for EVIOCGBIT / EVIOCGABS
IOC_READ = 2
EVIOCGBIT_BASE = 0x20  # _IOC(IOC_READ, 'E', 0x20 + ev, len)
EVIOCGABS_BASE = 0x40  # _IOC(IOC_READ, 'E', 0x40 + abs, 24)

IGNORED_APPS = {
    'gnome-shell',
    'mutter-x11-frames',
    'ibus-x11',
    'ibus-extension-gtk3',
    'xdg-desktop-portal-gtk',
    'xdg-desktop-portal-gnome',
    'snapd-desktop-integration',
    'snow-desktop',
    'controls.py',
}

IGNORED_TITLES = {
    'Desktop Icons 1',
    'Панель управления снегом',
}


def _ior(nr, size):
    return (IOC_READ << 30) | (size << 16) | (ord('E') << 8) | nr


def _get_ev_bits(fd, ev_type, num_bytes=16):
    buf = bytearray(num_bytes)
    try:
        fcntl.ioctl(fd, _ior(0x20 + ev_type, num_bytes), buf)
        return buf
    except OSError:
        return b''


def _has_bit(buf, bit):
    idx = bit // 8
    return idx < len(buf) and bool(buf[idx] & (1 << (bit % 8)))


def _get_abs_info(fd, code):
    # struct input_absinfo: value, minimum, maximum, fuzz, flat, resolution (6 x int32)
    buf = bytearray(24)
    try:
        fcntl.ioctl(fd, _ior(0x40 + code, 24), buf)
        return struct.unpack('6i', buf)
    except OSError:
        return None


def _emit(line):
    try:
        sys.stdout.write(line + '\n')
        sys.stdout.flush()
    except BrokenPipeError:
        os._exit(0)


class PointerDevice:
    """Tracks relative mouse/trackpoint or touchpad deltas from an evdev node."""

    def __init__(self, path, fd, is_touchpad, abs_scale_x=1.0, abs_scale_y=1.0):
        self.path = path
        self.fd = fd
        self.is_touchpad = is_touchpad
        self.abs_scale_x = abs_scale_x
        self.abs_scale_y = abs_scale_y
        self.dx = 0.0
        self.dy = 0.0
        self.touch_down = False
        self.slot = 0
        self.last_x = None
        self.last_y = None
        self.cur_x = None
        self.cur_y = None
        self.pending_reset = False

    def feed(self, ev_type, code, value):
        if ev_type == EV_REL:
            if code == REL_X:
                self.dx += value
            elif code == REL_Y:
                self.dy += value
        elif ev_type == EV_KEY and code == BTN_TOUCH:
            self.touch_down = bool(value)
            if not self.touch_down:
                self.last_x = None
                self.last_y = None
                self.cur_x = None
                self.cur_y = None
        elif ev_type == EV_ABS and self.is_touchpad:
            if code == ABS_MT_SLOT:
                self.slot = value
            elif code == ABS_MT_TRACKING_ID and self.slot == 0:
                if value == -1:
                    self.last_x = None
                    self.last_y = None
                    self.cur_x = None
                    self.cur_y = None
                else:
                    self.pending_reset = True
            elif code == ABS_MT_POSITION_X and self.slot == 0:
                self.cur_x = value
            elif code == ABS_MT_POSITION_Y and self.slot == 0:
                self.cur_y = value
            elif code == ABS_X and self.cur_x is None:
                self.cur_x = value
            elif code == ABS_Y and self.cur_y is None:
                self.cur_y = value
        elif ev_type == EV_SYN:
            if self.is_touchpad:
                if self.pending_reset:
                    self.last_x = self.cur_x
                    self.last_y = self.cur_y
                    self.pending_reset = False
                elif self.cur_x is not None and self.cur_y is not None:
                    if self.last_x is not None and self.last_y is not None:
                        ddx = (self.cur_x - self.last_x) * self.abs_scale_x
                        ddy = (self.cur_y - self.last_y) * self.abs_scale_y
                        if abs(ddx) < 160 and abs(ddy) < 160:
                            self.dx += ddx
                            self.dy += ddy
                    self.last_x = self.cur_x
                    self.last_y = self.cur_y

            if abs(self.dx) > 0.01 or abs(self.dy) > 0.01:
                raw_dx, raw_dy = self.dx, self.dy
                self.dx = 0.0
                self.dy = 0.0
                # Mild pointer acceleration approximating libinput feel
                mag = math.hypot(raw_dx, raw_dy)
                gain = 1.0 + min(1.35, mag * 0.045)
                if self.is_touchpad:
                    gain *= 1.15
                return raw_dx * gain, raw_dy * gain
        return None


def discover_pointer_devices(sel):
    devices = {}
    for path in sorted(glob.glob('/dev/input/event*')):
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
        except OSError:
            continue

        ev_bits = _get_ev_bits(fd, 0, 8)
        has_rel = _has_bit(ev_bits, EV_REL)
        has_abs = _has_bit(ev_bits, EV_ABS)
        has_key = _has_bit(ev_bits, EV_KEY)

        rel_bits = _get_ev_bits(fd, EV_REL, 4) if has_rel else b''
        abs_bits = _get_ev_bits(fd, EV_ABS, 12) if has_abs else b''
        key_bits = _get_ev_bits(fd, EV_KEY, 64) if has_key else b''

        is_rel_ptr = _has_bit(rel_bits, REL_X) and _has_bit(rel_bits, REL_Y)
        is_touchpad = (
            _has_bit(abs_bits, ABS_MT_POSITION_X)
            and _has_bit(abs_bits, ABS_MT_POSITION_Y)
            and _has_bit(key_bits, BTN_TOUCH)
        )

        if not is_rel_ptr and not is_touchpad:
            os.close(fd)
            continue

        scale_x = 1.0
        scale_y = 1.0
        if is_touchpad and not is_rel_ptr:
            info_x = _get_abs_info(fd, ABS_MT_POSITION_X)
            info_y = _get_abs_info(fd, ABS_MT_POSITION_Y)
            if info_x and info_x[2] > info_x[1]:
                scale_x = 1366.0 / float(info_x[2] - info_x[1]) * 0.85
            if info_y and info_y[2] > info_y[1]:
                scale_y = 768.0 / float(info_y[2] - info_y[1]) * 0.85

        dev = PointerDevice(path, fd, is_touchpad and not is_rel_ptr, scale_x, scale_y)
        sel.register(fd, selectors.EVENT_READ, data=dev)
        devices[fd] = dev
    return devices


def evdev_loop():
    sel = selectors.DefaultSelector()
    devices = discover_pointer_devices(sel)
    last_scan = time.monotonic()

    while True:
        events = sel.select(timeout=0.05)
        accum_dx = 0.0
        accum_dy = 0.0
        for key, _ in events:
            dev = key.data
            try:
                chunk = os.read(dev.fd, EVENT_SIZE * 64)
            except BlockingIOError:
                continue
            except OSError:
                sel.unregister(dev.fd)
                devices.pop(dev.fd, None)
                try:
                    os.close(dev.fd)
                except OSError:
                    pass
                continue

            for offset in range(0, len(chunk) - (len(chunk) % EVENT_SIZE), EVENT_SIZE):
                _, _, ev_type, code, value = struct.unpack_from(EVENT_FORMAT, chunk, offset)
                res = dev.feed(ev_type, code, value)
                if res:
                    accum_dx += res[0]
                    accum_dy += res[1]

        if accum_dx != 0.0 or accum_dy != 0.0:
            _emit(f'M {accum_dx:.2f} {accum_dy:.2f}')

        now = time.monotonic()
        if not devices and now - last_scan > 3.0:
            devices = discover_pointer_devices(sel)
            last_scan = now


def scan_windows(screen_w, screen_h):
    desktop = Atspi.get_desktop(0)
    if not desktop:
        return []
    windows = []
    app_count = desktop.get_child_count()
    for i in range(app_count):
        try:
            app = desktop.get_child_at_index(i)
            if not app:
                continue
            app_name = app.get_name() or ''
            if app_name in IGNORED_APPS:
                continue
            win_count = app.get_child_count()
            for j in range(win_count):
                win = app.get_child_at_index(j)
                if not win:
                    continue
                role = win.get_role_name()
                if role not in ('frame', 'window', 'dialog'):
                    continue
                title = (win.get_name() or '').strip()
                if not title or title in IGNORED_TITLES:
                    continue
                st = win.get_state_set()
                if not (st.contains(Atspi.StateType.VISIBLE) and st.contains(Atspi.StateType.SHOWING)):
                    continue
                if st.contains(Atspi.StateType.ICONIFIED):
                    continue
                comp = win.get_component_iface()
                if not comp:
                    continue
                r = comp.get_extents(Atspi.CoordType.SCREEN)
                if r.width < 140 or r.height < 80:
                    continue
                # Skip fullscreen / desktop-covering frames or windows tucked behind top bar
                if r.width >= screen_w - 20 and r.height >= screen_h - 40:
                    continue
                if r.y < 24 or r.y > screen_h - 36:
                    continue
                x1 = max(0, r.x)
                x2 = min(screen_w, r.x + r.width)
                if x2 - x1 < 120:
                    continue
                wid = f'{app_name}:{j}:{title[:40]}'
                windows.append({
                    'id': wid,
                    'x': int(x1),
                    'y': int(r.y),
                    'w': int(x2 - x1),
                    'h': int(r.height),
                    'active': bool(st.contains(Atspi.StateType.ACTIVE)),
                })
        except Exception:
            continue
    return windows


def find_thermal_sources():
    """Discover best CPU temperature and fan RPM sysfs paths on this laptop."""
    pkg_path = None
    core_paths = []
    fan_path = None

    for hw in sorted(glob.glob('/sys/class/hwmon/hwmon*')):
        try:
            with open(os.path.join(hw, 'name'), 'r', encoding='utf-8') as f:
                name = f.read().strip()
        except OSError:
            continue

        if name == 'coretemp':
            for tpath in sorted(glob.glob(os.path.join(hw, 'temp*_input'))):
                lbl_path = tpath.replace('_input', '_label')
                label = ''
                try:
                    with open(lbl_path, 'r', encoding='utf-8') as f:
                        label = f.read().strip()
                except OSError:
                    pass
                if 'Package' in label and pkg_path is None:
                    pkg_path = tpath
                else:
                    core_paths.append(tpath)
        elif name == 'thinkpad':
            cand_fan = os.path.join(hw, 'fan1_input')
            if os.path.exists(cand_fan):
                fan_path = cand_fan

    if pkg_path is None:
        for z in sorted(glob.glob('/sys/class/thermal/thermal_zone*')):
            try:
                with open(os.path.join(z, 'type'), 'r', encoding='utf-8') as f:
                    ztype = f.read().strip()
                if ztype in ('x86_pkg_temp', 'acpitz'):
                    pkg_path = os.path.join(z, 'temp')
                    if ztype == 'x86_pkg_temp':
                        break
            except OSError:
                continue

    return pkg_path, core_paths[:2], fan_path


def _read_int(path, default=0):
    if not path:
        return default
    try:
        with open(path, 'r', encoding='utf-8') as f:
            return int(f.read().strip())
    except (OSError, ValueError):
        return default


def main():
    screen_w = int(sys.argv[1]) if len(sys.argv) > 1 else 1366
    screen_h = int(sys.argv[2]) if len(sys.argv) > 2 else 768

    Atspi.init()

    ev_thread = threading.Thread(target=evdev_loop, daemon=True)
    ev_thread.start()

    pkg_path, core_paths, fan_path = find_thermal_sources()
    last_payload = None
    last_therm_emit = 0.0

    while True:
        wins = scan_windows(screen_w, screen_h)
        payload = json.dumps(wins, separators=(',', ':'))
        if payload != last_payload:
            _emit('W ' + payload)
            last_payload = payload

        now = time.monotonic()
        if now - last_therm_emit >= 1.5:
            pkg_c = _read_int(pkg_path, 55000) / 1000.0
            c0_c = _read_int(core_paths[0], int(pkg_c * 1000)) / 1000.0 if len(core_paths) > 0 else pkg_c
            c1_c = _read_int(core_paths[1], int(pkg_c * 1000)) / 1000.0 if len(core_paths) > 1 else pkg_c
            fan_rpm = _read_int(fan_path, 0)
            _emit(f'T {pkg_c:.1f} {c0_c:.1f} {c1_c:.1f} {fan_rpm}')
            last_therm_emit = now

        time.sleep(0.55)


if __name__ == '__main__':
    main()
