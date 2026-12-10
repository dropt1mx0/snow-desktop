#!/usr/bin/env -S GDK_BACKEND=x11 gjs -m
import Gtk from 'gi://Gtk?version=3.0';
import Gdk from 'gi://Gdk?version=3.0';
import GLib from 'gi://GLib';
import GLibUnix from 'gi://GLibUnix';
import Gio from 'gi://Gio';
import Cairo from 'gi://cairo';
import System from 'system';

const BIN = 2; // 2px heightfield column resolution
const MAX_SCATTER_PARTICLES = 450;
const MAX_FALLING_FLAKES = 220;
const MAX_STEAM = 32;
const EMPTY_REGION = new Cairo.Region();

const scriptDir = GLib.path_get_dirname(
    Gio.File.new_for_path(import.meta.url.replace(/^file:\/\//, '')).get_path()
);
const runtimeDir = GLib.get_user_runtime_dir() || GLib.get_tmp_dir();
const SOCKET_PATH = GLib.build_filenamev([runtimeDir, 'snow-desktop.sock']);

function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
}

function randRange(lo, hi) {
    return lo + Math.random() * (hi - lo);
}

class SnowSurface {
    constructor(id, x, y, w, maxDepth, isFloor) {
        this.id = id;
        this.x = x;
        this.y = y;
        this.w = w;
        this.maxDepth = maxDepth;
        this.isFloor = isFloor;
        this.numBins = Math.max(1, Math.ceil(w / BIN));
        this.bins = new Float32Array(this.numBins);
        this.wetness = isFloor ? new Float32Array(this.numBins) : null;
    }

    binIndexAt(px) {
        return Math.floor((px - this.x) / BIN);
    }

    heightAt(px) {
        const idx = this.binIndexAt(px);
        if (idx < 0 || idx >= this.numBins) return 0;
        return this.bins[idx];
    }

    deposit(px, volume, spreadBins = 2) {
        const center = this.binIndexAt(px);
        if (center < -spreadBins || center >= this.numBins + spreadBins) return;
        let weightSum = 0;
        for (let d = -spreadBins; d <= spreadBins; d++) {
            const idx = center + d;
            if (idx >= 0 && idx < this.numBins) {
                weightSum += spreadBins + 1 - Math.abs(d);
            }
        }
        if (weightSum <= 0) return;
        for (let d = -spreadBins; d <= spreadBins; d++) {
            const idx = center + d;
            if (idx >= 0 && idx < this.numBins) {
                const w = (spreadBins + 1 - Math.abs(d)) / weightSum;
                this.bins[idx] = Math.min(this.maxDepth, this.bins[idx] + volume * w);
            }
        }
    }

    relax(heaviness, dirToggle) {
        const maxDiff = BIN * (0.72 + 0.30 * heaviness);
        const n = this.numBins;
        const b = this.bins;

        if (dirToggle) {
            for (let i = 0; i < n - 1; i++) {
                const diff = b[i] - b[i + 1];
                if (diff > maxDiff) {
                    const move = (diff - maxDiff) * 0.32;
                    b[i] -= move;
                    b[i + 1] = Math.min(this.maxDepth, b[i + 1] + move);
                } else if (-diff > maxDiff) {
                    const move = (-diff - maxDiff) * 0.32;
                    b[i + 1] -= move;
                    b[i] = Math.min(this.maxDepth, b[i] + move);
                }
            }
        } else {
            for (let i = n - 2; i >= 0; i--) {
                const diff = b[i] - b[i + 1];
                if (diff > maxDiff) {
                    const move = (diff - maxDiff) * 0.32;
                    b[i] -= move;
                    b[i + 1] = Math.min(this.maxDepth, b[i + 1] + move);
                } else if (-diff > maxDiff) {
                    const move = (-diff - maxDiff) * 0.32;
                    b[i + 1] -= move;
                    b[i] = Math.min(this.maxDepth, b[i] + move);
                }
            }
        }
        if (n > 2) {
            b[0] *= 0.94;
            b[n - 1] *= 0.94;
        }
    }

    clear() {
        this.bins.fill(0);
        if (this.wetness) this.wetness.fill(0);
    }
}

class SnowApp {
    constructor() {
        Gtk.init(null);

        this.display = Gdk.Display.get_default();
        this.seat = this.display.get_default_seat();
        this.pointer = this.seat.get_pointer();
        this._decoder = new TextDecoder();

        const monitor = this.display.get_primary_monitor() || this.display.get_monitor(0);
        const geom = monitor.get_geometry();
        const screen = Gdk.Screen.get_default();
        this.screenW = screen ? screen.get_width() : geom.width;
        this.screenH = screen ? screen.get_height() : geom.height;

        this.cfg = {
            paused: false,
            intensity: 0.60,
            wind: 0.12,
            heaviness: 0.72,
            maxDepth: 92,
            windowPiles: true,
            thermalMelt: true,
        };

        this.thermal = {
            pkgC: 60.0,
            core0C: 60.0,
            core1C: 58.0,
            fanRpm: 0,
        };

        // Laptop thermal hotspots along bottom edge (ThinkPad exhaust vent + CPU/VRM + warm bay)
        this.heatZones = [
            { cx: this.screenW * 0.21, radius: 92, thresholdC: 48, weight: 1.15 },
            { cx: this.screenW * 0.43, radius: 68, thresholdC: 55, weight: 0.80 },
            { cx: this.screenW * 0.77, radius: 56, thresholdC: 64, weight: 0.55 },
        ];

        this.floor = new SnowSurface('__floor__', 0, this.screenH, this.screenW, this.cfg.maxDepth, true);
        this.floorGrad = this._makeFloorGradient();
        this.windowSurfaces = new Map();

        this.flakes = [];
        this.scatter = [];
        this.steam = [];
        this.blizzardTimer = 0;

        const [, gx, gy] = this.pointer.get_position();
        this.lastGdkX = gx;
        this.lastGdkY = gy;
        this.pendingEvDx = 0;
        this.pendingEvDy = 0;
        this.cursorX = gx;
        this.cursorY = gy;
        this.prevCursorX = gx;
        this.prevCursorY = gy;
        this.cursorVx = 0;
        this.cursorVy = 0;

        this.frameCount = 0;
        this.lastTickUs = GLib.get_monotonic_time();
        this.sensorProc = null;
        this.socketService = null;

        this._buildWindow();
        this._startSensor();
        this._startControlSocket();
        this._seedInitialFlakes();

        GLibUnix.signal_add(GLib.PRIORITY_DEFAULT, 15, () => {
            this.quit();
            return GLib.SOURCE_REMOVE;
        });
        GLibUnix.signal_add(GLib.PRIORITY_DEFAULT, 2, () => {
            this.quit();
            return GLib.SOURCE_REMOVE;
        });

        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 22, () => this._tick());
    }

    _makeFloorGradient() {
        const grad = new Cairo.LinearGradient(0, this.screenH - this.cfg.maxDepth, 0, this.screenH);
        grad.addColorStopRGBA(0.0, 1.0, 1.0, 1.0, 0.97);
        grad.addColorStopRGBA(0.55, 0.91, 0.95, 0.99, 0.96);
        grad.addColorStopRGBA(1.0, 0.74, 0.84, 0.95, 0.95);
        return grad;
    }

    _applyClickThrough() {
        this.win.input_shape_combine_region(EMPTY_REGION);
        const gdkWin = this.win.get_window();
        if (gdkWin) {
            gdkWin.input_shape_combine_region(EMPTY_REGION, 0, 0);
        }
    }

    _buildWindow() {
        this.win = new Gtk.Window({ type: Gtk.WindowType.POPUP });
        this.win.set_title('snow-desktop-overlay');
        this.win.set_app_paintable(true);
        this.win.set_decorated(false);
        this.win.set_skip_taskbar_hint(true);
        this.win.set_skip_pager_hint(true);
        this.win.set_accept_focus(false);
        this.win.set_sensitive(false);

        const visual = this.win.get_screen().get_rgba_visual();
        if (visual) {
            this.win.set_visual(visual);
        }

        this.win.set_default_size(this.screenW, this.screenH);
        this.win.move(0, 0);
        this.win.set_keep_above(true);

        this.win.connect('realize', () => this._applyClickThrough());
        this.win.connect('map', () => this._applyClickThrough());
        this.win.connect('size-allocate', () => this._applyClickThrough());

        this.win.connect('draw', (_w, cr) => {
            this._draw(cr);
            return false;
        });

        this.win.show_all();
        this._applyClickThrough();
    }

    _startSensor() {
        const sensorPath = GLib.build_filenamev([scriptDir, 'sensor.py']);
        try {
            this.sensorProc = Gio.Subprocess.new(
                ['python3', sensorPath, String(this.screenW), String(this.screenH)],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            const stdout = this.sensorProc.get_stdout_pipe();
            this.sensorStream = new Gio.DataInputStream({ base_stream: stdout });
            this._readSensorLine();
        } catch (e) {
            printerr(`[snow-desktop] sensor launch failed: ${e.message}`);
        }
    }

    _readSensorLine() {
        if (!this.sensorStream) return;
        this.sensorStream.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, res) => {
            try {
                const [lineBytes] = stream.read_line_finish(res);
                if (lineBytes === null) return;
                const line = this._decoder.decode(lineBytes);
                this._handleSensorMessage(line);
                this._readSensorLine();
            } catch (_e) {
                // Pipe closed on shutdown
            }
        });
    }

    _handleSensorMessage(line) {
        if (line.startsWith('M ')) {
            const parts = line.split(' ');
            const dx = parseFloat(parts[1]);
            const dy = parseFloat(parts[2]);
            if (Number.isFinite(dx) && Number.isFinite(dy)) {
                this.pendingEvDx += dx;
                this.pendingEvDy += dy;
            }
        } else if (line.startsWith('W ')) {
            try {
                const wins = JSON.parse(line.slice(2));
                this._syncWindowSurfaces(wins);
            } catch (_e) {
                // Ignore malformed payload
            }
        } else if (line.startsWith('T ')) {
            const parts = line.split(' ');
            const pkg = parseFloat(parts[1]);
            const c0 = parseFloat(parts[2]);
            const c1 = parseFloat(parts[3]);
            const fan = parseInt(parts[4], 10);
            if (Number.isFinite(pkg)) this.thermal.pkgC = pkg;
            if (Number.isFinite(c0)) this.thermal.core0C = c0;
            if (Number.isFinite(c1)) this.thermal.core1C = c1;
            if (Number.isFinite(fan)) this.thermal.fanRpm = fan;
        }
    }

    _syncWindowSurfaces(wins) {
        if (!this.cfg.windowPiles) {
            for (const surf of this.windowSurfaces.values()) {
                this._releaseSurfaceSnow(surf);
            }
            this.windowSurfaces.clear();
            return;
        }

        const nextMap = new Map();
        const seen = new Set();

        for (const w of wins) {
            if (seen.has(w.id)) continue;
            seen.add(w.id);

            const maxWinDepth = Math.max(10, Math.min(28, w.y - 4, this.cfg.maxDepth * 0.34));
            const old = this.windowSurfaces.get(w.id);

            if (old) {
                const dx = w.x - old.x;
                const dy = w.y - old.y;
                if (Math.abs(dx) <= 60 && Math.abs(dy) <= 60 && Math.abs(w.w - old.w) <= 80) {
                    const surf = new SnowSurface(w.id, w.x, w.y, w.w, maxWinDepth, false);
                    const binShift = Math.round(dx / BIN);
                    for (let i = 0; i < surf.numBins; i++) {
                        const srcIdx = i - binShift;
                        if (srcIdx >= 0 && srcIdx < old.numBins) {
                            surf.bins[i] = Math.min(maxWinDepth, old.bins[srcIdx]);
                        }
                    }
                    if (Math.abs(dx) > 8 || dy > 6) {
                        this._shakeSurface(surf, dx, dy);
                    }
                    nextMap.set(w.id, surf);
                    this.windowSurfaces.delete(w.id);
                    continue;
                }
                this._releaseSurfaceSnow(old);
                this.windowSurfaces.delete(w.id);
            }

            nextMap.set(w.id, new SnowSurface(w.id, w.x, w.y, w.w, maxWinDepth, false));
        }

        for (const vanished of this.windowSurfaces.values()) {
            this._releaseSurfaceSnow(vanished);
        }

        this.windowSurfaces = nextMap;
    }

    _shakeSurface(surf, winDx, winDy) {
        for (let i = 0; i < surf.numBins; i += 4) {
            if (surf.bins[i] > 5 && Math.random() < 0.35) {
                const shed = surf.bins[i] * 0.35;
                surf.bins[i] -= shed;
                const px = surf.x + i * BIN;
                this._spawnScatter(
                    px,
                    surf.y - surf.bins[i] - 2,
                    -winDx * 4 + randRange(-40, 40),
                    Math.max(20, winDy * 4 + randRange(-20, 40)),
                    shed * BIN * 1.4,
                    0
                );
            }
        }
    }

    _releaseSurfaceSnow(surf) {
        for (let i = 0; i < surf.numBins; i += 3) {
            const h = surf.bins[i];
            if (h > 1.2) {
                const px = surf.x + i * BIN;
                this._spawnScatter(
                    px,
                    surf.y - h * 0.5,
                    randRange(-35, 35),
                    randRange(10, 65),
                    h * BIN * 2.2,
                    h > 5 ? 0 : 1
                );
            }
        }
    }

    _startControlSocket() {
        try {
            GLib.unlink(SOCKET_PATH);
        } catch (_e) {
            // Not present
        }
        try {
            this.socketService = new Gio.SocketService();
            const addr = new Gio.UnixSocketAddress({ path: SOCKET_PATH });
            this.socketService.add_address(addr, Gio.SocketType.STREAM, Gio.SocketProtocol.DEFAULT, null);
            this.socketService.connect('incoming', (_svc, conn) => {
                const dis = new Gio.DataInputStream({ base_stream: conn.get_input_stream() });
                dis.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, res) => {
                    let reply = '{"ok":false}\n';
                    try {
                        const [bytes] = stream.read_line_finish(res);
                        if (bytes !== null) {
                            const msg = JSON.parse(this._decoder.decode(bytes));
                            reply = JSON.stringify(this._handleControlCommand(msg)) + '\n';
                        }
                    } catch (e) {
                        reply = JSON.stringify({ ok: false, error: e.message }) + '\n';
                    }
                    try {
                        conn.get_output_stream().write_all(reply, null);
                        conn.close(null);
                    } catch (_e) {
                        // Ignore client disconnect
                    }
                });
                return false;
            });
            this.socketService.start();
        } catch (e) {
            printerr(`[snow-desktop] control socket failed: ${e.message}`);
        }
    }

    _handleControlCommand(msg) {
        const cmd = msg.cmd;
        if (cmd === 'status') {
            return { ok: true, cfg: this.cfg, thermal: this.thermal };
        }
        if (cmd === 'set' && msg.cfg) {
            for (const [k, v] of Object.entries(msg.cfg)) {
                if (k in this.cfg) this.cfg[k] = v;
            }
            this.floor.maxDepth = this.cfg.maxDepth;
            this.floorGrad = this._makeFloorGradient();
            for (let i = 0; i < this.floor.numBins; i++) {
                if (this.floor.bins[i] > this.cfg.maxDepth) {
                    this.floor.bins[i] = this.cfg.maxDepth;
                }
            }
            if (!this.cfg.windowPiles) {
                for (const surf of this.windowSurfaces.values()) {
                    this._releaseSurfaceSnow(surf);
                }
                this.windowSurfaces.clear();
            }
            return { ok: true, cfg: this.cfg };
        }
        if (cmd === 'clear') {
            this.floor.clear();
            for (const surf of this.windowSurfaces.values()) surf.clear();
            this.scatter.length = 0;
            this.steam.length = 0;
            return { ok: true };
        }
        if (cmd === 'blizzard') {
            this.blizzardTimer = 3.5;
            return { ok: true };
        }
        if (cmd === 'quit') {
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this.quit();
                return GLib.SOURCE_REMOVE;
            });
            return { ok: true };
        }
        return { ok: false, error: 'unknown command' };
    }

    _seedInitialFlakes() {
        const count = Math.floor(MAX_FALLING_FLAKES * this.cfg.intensity * 0.65);
        for (let i = 0; i < count; i++) {
            this.flakes.push(this._makeFlake(randRange(0, this.screenH * 0.9)));
        }
    }

    _makeFlake(startY = -6) {
        const r = randRange(1.4, 3.6);
        const speedBase = 55 + r * 26 + this.cfg.heaviness * 45;
        return {
            x: randRange(-40, this.screenW + 40),
            y: startY,
            r,
            vy: speedBase * randRange(0.85, 1.25),
            vx: randRange(-12, 12),
            phase: randRange(0, Math.PI * 2),
            swayAmp: randRange(6, 18) * (1.15 - this.cfg.heaviness * 0.45),
            swayFreq: randRange(1.2, 2.4),
            alpha: randRange(0.68, 0.96),
            mass: 0.75 + r * 0.42,
        };
    }

    _spawnScatter(x, y, vx, vy, mass, kind, bounced = false) {
        if (this.scatter.length >= MAX_SCATTER_PARTICLES) {
            let victim = 0;
            for (let i = 0; i < this.scatter.length; i++) {
                if (this.scatter[i].kind === 2) {
                    victim = i;
                    break;
                }
            }
            this.scatter.splice(victim, 1);
        }

        let r, gMul, drag, vxOff = null, vyOff = null;
        if (kind === 0) {
            r = clamp(2.8 + Math.sqrt(mass) * 0.52, 2.8, 6.4);
            gMul = 1.18;
            drag = 0.34;
            vxOff = new Float32Array(5);
            vyOff = new Float32Array(5);
            for (let k = 0; k < 5; k++) {
                const a = (k / 5) * Math.PI * 2 + randRange(-0.22, 0.22);
                const rad = r * randRange(0.68, 1.18);
                vxOff[k] = Math.cos(a) * rad;
                vyOff[k] = Math.sin(a) * rad;
            }
        } else if (kind === 1) {
            r = randRange(1.6, 2.8);
            gMul = 1.04;
            drag = 0.62;
        } else {
            r = randRange(1.0, 1.6);
            gMul = 0.88;
            drag = 1.15;
        }

        this.scatter.push({
            x,
            y,
            vx,
            vy,
            r,
            mass,
            kind,
            gMul,
            drag,
            bounced,
            angle: randRange(0, Math.PI * 2),
            omega: randRange(-11, 11),
            vxOff,
            vyOff,
            alpha: kind === 2 ? randRange(0.75, 0.92) : randRange(0.90, 1.0),
        });
    }

    _updateCursor(dt) {
        const [, gx, gy] = this.pointer.get_position();
        if (gx !== this.lastGdkX || gy !== this.lastGdkY) {
            this.cursorX = gx;
            this.cursorY = gy;
            this.lastGdkX = gx;
            this.lastGdkY = gy;
            this.pendingEvDx = 0;
            this.pendingEvDy = 0;
        } else if (this.pendingEvDx !== 0 || this.pendingEvDy !== 0) {
            this.cursorX = clamp(this.cursorX + this.pendingEvDx, 0, this.screenW - 1);
            this.cursorY = clamp(this.cursorY + this.pendingEvDy, 0, this.screenH - 1);
            this.pendingEvDx = 0;
            this.pendingEvDy = 0;
        }

        const instVx = (this.cursorX - this.prevCursorX) / dt;
        const instVy = (this.cursorY - this.prevCursorY) / dt;
        this.cursorVx = this.cursorVx * 0.52 + instVx * 0.48;
        this.cursorVy = this.cursorVy * 0.52 + instVy * 0.48;
    }

    _allSurfaces() {
        const list = [this.floor];
        for (const s of this.windowSurfaces.values()) {
            list.push(s);
        }
        return list;
    }

    _plowDrifts(surfaces) {
        const dx = this.cursorX - this.prevCursorX;
        const dy = this.cursorY - this.prevCursorY;
        const dist = Math.hypot(dx, dy);
        const speed = Math.hypot(this.cursorVx, this.cursorVy);

        if (dist < 1.2 || speed < 40) return;

        const steps = Math.max(1, Math.min(12, Math.ceil(dist / 14)));
        const plowR = 18 + Math.min(20, speed * 0.011);
        const dirX = this.cursorVx >= 0 ? 1 : -1;

        for (const surf of surfaces) {
            if (this.cursorY < surf.y - surf.maxDepth - plowR && this.prevCursorY < surf.y - surf.maxDepth - plowR) {
                continue;
            }
            if (this.cursorY > surf.y + plowR + 10 && this.prevCursorY > surf.y + plowR + 10) {
                continue;
            }

            let totalCarved = 0;
            let avgImpactX = 0;
            let avgImpactY = 0;
            let hitCount = 0;

            for (let s = 1; s <= steps; s++) {
                const t = s / steps;
                const sx = this.prevCursorX + dx * t;
                const sy = this.prevCursorY + dy * t;

                if (sx + plowR < surf.x || sx - plowR > surf.x + surf.w) continue;
                if (sy > surf.y + 16) continue;

                const minBin = Math.max(0, Math.floor((sx - plowR - surf.x) / BIN));
                const maxBin = Math.min(surf.numBins - 1, Math.ceil((sx + plowR - surf.x) / BIN));

                for (let i = minBin; i <= maxBin; i++) {
                    const bx = surf.x + i * BIN + BIN * 0.5;
                    const offX = bx - sx;
                    const norm = Math.abs(offX) / plowR;
                    if (norm >= 1) continue;

                    const curH = surf.bins[i];
                    if (curH <= 0.4) continue;

                    const topY = surf.y - curH;
                    const bowlReach = Math.sqrt(1 - norm * norm) * plowR * 0.85;
                    if (sy + bowlReach < topY) continue;

                    const targetTop = Math.min(surf.y, sy + bowlReach);
                    const targetH = Math.max(0, surf.y - targetTop);
                    const carveFrac = clamp(speed / 420, 0.35, 1.0);
                    const newH = Math.min(curH, curH - (curH - targetH) * carveFrac);
                    const removed = curH - newH;

                    if (removed > 0.15) {
                        surf.bins[i] = newH;
                        totalCarved += removed * BIN;
                        avgImpactX += bx * removed;
                        avgImpactY += (topY + removed * 0.4) * removed;
                        hitCount += removed;
                    }
                }
            }

            if (totalCarved > 1.0 && hitCount > 0) {
                const ix = avgImpactX / hitCount;
                const iy = avgImpactY / hitCount;

                const spawnBudget = clamp(Math.round(totalCarved / 14), 2, 22);
                const massPer = totalCarved / spawnBudget;

                for (let k = 0; k < spawnBudget; k++) {
                    const roll = Math.random();
                    const kind = roll < 0.48 ? 0 : roll < 0.85 ? 1 : 2;
                    const sideSpray = (Math.random() < 0.72 ? dirX : -dirX) * randRange(45, 175);
                    const vx = this.cursorVx * randRange(0.38, 0.78) + sideSpray + randRange(-35, 35);
                    const upKick = randRange(120, 290) + Math.min(280, speed * 0.24);
                    const vy = -upKick + clamp(this.cursorVy * 0.25, -80, 90);

                    this._spawnScatter(
                        ix + randRange(-plowR * 0.45, plowR * 0.45),
                        Math.min(surf.y - 2, iy + randRange(-4, 4)),
                        vx,
                        vy,
                        massPer * (kind === 0 ? 1.35 : kind === 1 ? 0.85 : 0.45),
                        kind
                    );
                }
            }
        }
    }

    _tick() {
        const nowUs = GLib.get_monotonic_time();
        const dt = clamp((nowUs - this.lastTickUs) / 1e6, 0.005, 0.05);
        this.lastTickUs = nowUs;
        this.frameCount++;

        // Periodically run GC to prevent Cairo/GJS wrapper heap accumulation
        if (this.frameCount % 60 === 0) {
            System.gc();
        }
        if (this.frameCount % 120 === 0) {
            const gdkWin = this.win.get_window();
            if (gdkWin) gdkWin.raise();
            this._applyClickThrough();
        }

        this._updateCursor(dt);

        const surfaces = this._allSurfaces();
        this._plowDrifts(surfaces);

        if (this.blizzardTimer > 0) {
            this.blizzardTimer = Math.max(0, this.blizzardTimer - dt);
        }

        const effectiveIntensity = this.blizzardTimer > 0
            ? Math.min(1.0, this.cfg.intensity + 0.45)
            : this.cfg.intensity;
        const effectiveWind = this.blizzardTimer > 0
            ? this.cfg.wind + 0.55
            : this.cfg.wind;

        if (!this.cfg.paused) {
            const targetFlakes = Math.round(MAX_FALLING_FLAKES * effectiveIntensity);
            const spawnRate = Math.max(0, targetFlakes - this.flakes.length);
            const toSpawn = Math.min(8, Math.ceil(spawnRate * dt * 4.5));
            for (let i = 0; i < toSpawn; i++) {
                this.flakes.push(this._makeFlake(randRange(-16, -2)));
            }
        }

        const windPx = effectiveWind * 145;
        const cursorSpeed = Math.hypot(this.cursorVx, this.cursorVy);

        for (let i = this.flakes.length - 1; i >= 0; i--) {
            const f = this.flakes[i];
            f.phase += f.swayFreq * dt;
            const sway = Math.sin(f.phase) * f.swayAmp;

            if (cursorSpeed > 180) {
                const dx = f.x - this.cursorX;
                const dy = f.y - this.cursorY;
                const d2 = dx * dx + dy * dy;
                if (d2 < 900 && d2 > 1) {
                    const inv = 1 / Math.sqrt(d2);
                    f.vx += (this.cursorVx * 0.12 + dx * inv * 65) * dt * 10;
                    f.vy += (this.cursorVy * 0.08 + dy * inv * 40) * dt * 10;
                }
            }

            f.vx *= Math.exp(-3.0 * dt);
            f.x += (windPx + sway + f.vx) * dt;
            f.y += f.vy * dt;

            if (f.x < -45) f.x += this.screenW + 90;
            else if (f.x > this.screenW + 45) f.x -= this.screenW + 90;

            let landed = false;
            for (let s = surfaces.length - 1; s >= 1; s--) {
                const surf = surfaces[s];
                if (f.x >= surf.x && f.x <= surf.x + surf.w) {
                    const topY = surf.y - surf.heightAt(f.x);
                    if (f.y >= topY && f.y - f.vy * dt <= topY + 10) {
                        surf.deposit(f.x, f.mass * 0.85, 2);
                        landed = true;
                        break;
                    }
                }
            }

            if (!landed) {
                const floorTop = this.floor.y - this.floor.heightAt(f.x);
                if (f.y >= floorTop) {
                    this.floor.deposit(f.x, f.mass * 1.1, 2);
                    landed = true;
                }
            }

            if (landed) {
                this.flakes.splice(i, 1);
            }
        }

        const gravity = 1160 + 360 * this.cfg.heaviness;
        for (let i = this.scatter.length - 1; i >= 0; i--) {
            const p = this.scatter[i];
            const prevY = p.y;

            const damp = Math.exp(-p.drag * dt);
            p.vx *= damp;
            p.vx += windPx * 0.15 * dt;
            p.vy = p.vy * damp + gravity * p.gMul * dt;

            p.x += p.vx * dt;
            p.y += p.vy * dt;
            p.angle += p.omega * dt;

            if (p.x < -30 || p.x > this.screenW + 30 || p.y > this.screenH + 30) {
                this.scatter.splice(i, 1);
                continue;
            }

            if (p.vy > 0) {
                let hitSurf = null;
                let hitTopY = this.screenH;

                for (let s = surfaces.length - 1; s >= 1; s--) {
                    const surf = surfaces[s];
                    if (p.x >= surf.x && p.x <= surf.x + surf.w) {
                        const topY = surf.y - surf.heightAt(p.x);
                        if (p.y >= topY && prevY <= topY + 14) {
                            hitSurf = surf;
                            hitTopY = topY;
                            break;
                        }
                    }
                }

                if (!hitSurf) {
                    const floorTop = this.floor.y - this.floor.heightAt(p.x);
                    if (p.y >= floorTop) {
                        hitSurf = this.floor;
                        hitTopY = floorTop;
                    }
                }

                if (hitSurf) {
                    if (p.kind === 0 && p.vy > 210 && !p.bounced) {
                        hitSurf.deposit(p.x, (p.mass * 0.58) / BIN, 2);
                        const pieces = p.r > 4.2 ? 3 : 2;
                        for (let c = 0; c < pieces; c++) {
                            this._spawnScatter(
                                p.x + randRange(-3, 3),
                                hitTopY - 2,
                                p.vx * 0.42 + randRange(-95, 95),
                                -p.vy * randRange(0.14, 0.24),
                                (p.mass * 0.42) / pieces,
                                1,
                                true
                            );
                        }
                        this.scatter.splice(i, 1);
                    } else if (!p.bounced && p.vy > 170 && p.kind <= 1) {
                        p.y = hitTopY - 1;
                        p.vy = -p.vy * randRange(0.12, 0.20);
                        p.vx *= 0.54;
                        p.omega *= 0.4;
                        p.bounced = true;
                    } else {
                        hitSurf.deposit(p.x, clamp(p.mass / BIN, 0.45, 4.0), p.kind === 0 ? 3 : 2);
                        this.scatter.splice(i, 1);
                    }
                }
            }
        }

        const dirToggle = (this.frameCount & 1) === 0;
        for (const surf of surfaces) {
            surf.relax(this.cfg.heaviness, dirToggle);
            surf.relax(this.cfg.heaviness, !dirToggle);
        }

        this._applyThermalMelt(dt);

        this.prevCursorX = this.cursorX;
        this.prevCursorY = this.cursorY;

        this.win.queue_draw();
        return GLib.SOURCE_CONTINUE;
    }

    _applyThermalMelt(dt) {
        const wet = this.floor.wetness;
        const b = this.floor.bins;
        const n = this.floor.numBins;

        // Gradually evaporate existing meltwater puddles
        if (wet) {
            const evap = Math.exp(-0.22 * dt);
            for (let i = 0; i < n; i++) {
                if (wet[i] > 0.005) wet[i] *= evap;
                else wet[i] = 0;
            }
        }

        if (this.cfg.thermalMelt) {
            const baseTemp = Math.max(this.thermal.pkgC, this.thermal.core0C);
            for (let z = 0; z < this.heatZones.length; z++) {
                const zone = this.heatZones[z];
                const zoneTemp = z === 0 ? baseTemp : z === 1 ? this.thermal.core1C : (this.thermal.pkgC * 0.92);
                const excess = zoneTemp - zone.thresholdC;
                if (excess <= 0) continue;

                // Melt rate in px/sec at hotspot center (e.g. at 68C -> ~3-5 px/s)
                const power = clamp(excess / 28.0, 0.05, 1.8) * zone.weight;
                const minBin = Math.max(0, Math.floor((zone.cx - zone.radius) / BIN));
                const maxBin = Math.min(n - 1, Math.ceil((zone.cx + zone.radius) / BIN));
                let meltedHere = 0;

                for (let i = minBin; i <= maxBin; i++) {
                    const bx = i * BIN + BIN * 0.5;
                    const norm = Math.abs(bx - zone.cx) / zone.radius;
                    if (norm >= 1) continue;
                    // Smooth bell curve falloff
                    const falloff = (1 - norm * norm);
                    const kernel = falloff * falloff;
                    const meltAmt = power * kernel * 4.8 * dt;

                    if (b[i] > 0.05) {
                        const actual = Math.min(b[i], meltAmt);
                        b[i] -= actual;
                        meltedHere += actual;
                        if (wet) {
                            wet[i] = Math.min(1.0, wet[i] + actual * 0.32 + kernel * 0.06 * dt);
                        }
                    } else if (wet && power > 0.35) {
                        // Warm bare spot dries up slowly / retains faint damp ring near snow edge
                        wet[i] = Math.max(wet[i], kernel * 0.18 * clamp(power, 0, 1));
                    }
                }

                // Subtle steam wisps rising where snow is actively melting
                if (meltedHere > 0.35 && this.steam.length < MAX_STEAM && Math.random() < 0.28 * power) {
                    const sx = zone.cx + randRange(-zone.radius * 0.45, zone.radius * 0.45);
                    const sh = this.floor.heightAt(sx);
                    this.steam.push({
                        x: sx,
                        y: this.screenH - sh - 2,
                        vx: this.cfg.wind * 25 + randRange(-8, 8),
                        vy: -randRange(18, 36),
                        r: randRange(2.5, 5.5),
                        life: 0,
                        maxLife: randRange(0.7, 1.3),
                    });
                }
            }
        }

        // Update steam wisps
        for (let i = this.steam.length - 1; i >= 0; i--) {
            const st = this.steam[i];
            st.life += dt;
            if (st.life >= st.maxLife) {
                this.steam.splice(i, 1);
                continue;
            }
            st.x += (st.vx + Math.sin(st.life * 5.0) * 6) * dt;
            st.y += st.vy * dt;
            st.r += 4.5 * dt;
        }
    }

    _drawSurfaceDrift(cr, surf) {
        const b = surf.bins;
        const n = surf.numBins;
        let i = 0;

        while (i < n) {
            if (b[i] <= 0.35) {
                i++;
                continue;
            }
            const start = i;
            while (i < n && b[i] > 0.35) {
                i++;
            }
            const end = i - 1;
            if (end <= start) continue;

            const baseY = surf.isFloor ? surf.y : surf.y + 1.5;

            // Main packed snow body (zero per-frame gradient allocation)
            cr.newPath();
            cr.moveTo(surf.x + start * BIN, baseY);
            for (let k = start; k <= end; k++) {
                cr.lineTo(surf.x + k * BIN + BIN * 0.5, surf.y - b[k]);
            }
            cr.lineTo(surf.x + end * BIN + BIN, baseY);
            cr.closePath();

            if (surf.isFloor) {
                cr.setSource(this.floorGrad);
            } else {
                cr.setSourceRGBA(0.86, 0.92, 0.98, 0.95);
            }
            cr.fill();

            // Upper sunlit snow layer for non-floor drifts
            if (!surf.isFloor) {
                cr.newPath();
                cr.moveTo(surf.x + start * BIN, surf.y - b[start] * 0.42);
                for (let k = start; k <= end; k++) {
                    cr.lineTo(surf.x + k * BIN + BIN * 0.5, surf.y - b[k]);
                }
                for (let k = end; k >= start; k--) {
                    cr.lineTo(surf.x + k * BIN + BIN * 0.5, surf.y - b[k] * 0.38);
                }
                cr.closePath();
                cr.setSourceRGBA(0.98, 0.99, 1.0, 0.94);
                cr.fill();
            }

            // Crisp crest rim
            cr.newPath();
            for (let k = start; k <= end; k++) {
                const px = surf.x + k * BIN + BIN * 0.5;
                const py = surf.y - b[k];
                if (k === start) cr.moveTo(px, py);
                else cr.lineTo(px, py);
            }
            cr.setSourceRGBA(1.0, 1.0, 1.0, 0.98);
            cr.setLineWidth(1.5);
            cr.stroke();
        }
    }

    _drawMeltPuddles(cr) {
        const wet = this.floor.wetness;
        if (!wet) return;
        const b = this.floor.bins;
        const n = this.floor.numBins;
        let i = 0;

        while (i < n) {
            if (wet[i] <= 0.08 || b[i] > 5.0) {
                i++;
                continue;
            }
            const start = i;
            let maxW = 0;
            while (i < n && wet[i] > 0.08 && b[i] <= 5.0) {
                if (wet[i] > maxW) maxW = wet[i];
                i++;
            }
            const end = i - 1;
            if (end <= start) continue;

            const x1 = start * BIN;
            const w = (end - start + 1) * BIN;
            const h = 2.5 + maxW * 2.5;
            cr.setSourceRGBA(0.42, 0.64, 0.84, Math.min(0.45, maxW * 0.48));
            cr.rectangle(x1, this.screenH - h, w, h);
            cr.fill();
            cr.setSourceRGBA(0.75, 0.88, 0.98, Math.min(0.35, maxW * 0.35));
            cr.rectangle(x1 + 2, this.screenH - h, Math.max(1, w - 4), 1.0);
            cr.fill();
        }
    }

    _drawSteam(cr) {
        for (let i = 0; i < this.steam.length; i++) {
            const st = this.steam[i];
            const t = st.life / st.maxLife;
            const alpha = Math.sin(t * Math.PI) * 0.16;
            if (alpha <= 0.005) continue;
            cr.setSourceRGBA(0.88, 0.94, 1.0, alpha);
            cr.arc(st.x, st.y, st.r, 0, Math.PI * 2);
            cr.fill();
        }
    }

    _draw(cr) {
        cr.setOperator(Cairo.Operator.SOURCE);
        cr.setSourceRGBA(0, 0, 0, 0);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        for (const surf of this.windowSurfaces.values()) {
            this._drawSurfaceDrift(cr, surf);
        }
        this._drawMeltPuddles(cr);
        this._drawSurfaceDrift(cr, this.floor);
        this._drawSteam(cr);

        cr.setSourceRGBA(0.95, 0.98, 1.0, 0.90);
        for (let i = 0; i < this.flakes.length; i++) {
            const f = this.flakes[i];
            cr.arc(f.x, f.y, f.r, 0, Math.PI * 2);
            cr.fill();
        }

        for (let i = 0; i < this.scatter.length; i++) {
            const p = this.scatter[i];
            if (p.kind === 0 && p.vxOff) {
                const cosA = Math.cos(p.angle);
                const sinA = Math.sin(p.angle);

                // Under-shadow chunk
                cr.newPath();
                for (let k = 0; k < 5; k++) {
                    const rx = p.vxOff[k] * cosA - p.vyOff[k] * sinA;
                    const ry = p.vxOff[k] * sinA + p.vyOff[k] * cosA;
                    if (k === 0) cr.moveTo(p.x + rx + 0.9, p.y + ry + 1.2);
                    else cr.lineTo(p.x + rx + 0.9, p.y + ry + 1.2);
                }
                cr.closePath();
                cr.setSourceRGBA(0.68, 0.80, 0.93, 0.85);
                cr.fill();

                // Bright packed snow clump
                cr.newPath();
                for (let k = 0; k < 5; k++) {
                    const rx = p.vxOff[k] * cosA - p.vyOff[k] * sinA;
                    const ry = p.vxOff[k] * sinA + p.vyOff[k] * cosA;
                    if (k === 0) cr.moveTo(p.x + rx, p.y + ry);
                    else cr.lineTo(p.x + rx, p.y + ry);
                }
                cr.closePath();
                cr.setSourceRGBA(0.99, 0.995, 1.0, p.alpha);
                cr.fill();
            } else if (p.kind === 1) {
                cr.setSourceRGBA(0.90, 0.95, 1.0, p.alpha);
                cr.arc(p.x, p.y, p.r, 0, Math.PI * 2);
                cr.fill();
            } else {
                cr.setSourceRGBA(0.97, 0.99, 1.0, p.alpha);
                cr.rectangle(p.x - p.r * 0.5, p.y - p.r * 0.5, p.r * 1.1, p.r * 1.1);
                cr.fill();
            }
        }
    }

    quit() {
        try {
            if (this.sensorProc) this.sensorProc.force_exit();
        } catch (_e) {
            // Ignore
        }
        try {
            if (this.socketService) this.socketService.stop();
        } catch (_e) {
            // Ignore
        }
        try {
            GLib.unlink(SOCKET_PATH);
        } catch (_e) {
            // Ignore
        }
        Gtk.main_quit();
    }
}

new SnowApp();
Gtk.main();
