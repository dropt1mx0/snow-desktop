#!/usr/bin/env python3
"""Compact GTK3 control panel for Desktop Snow."""

import sys

import gi
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, GLib

from ipc import save_config, send_cmd


class SnowControlWindow(Gtk.Window):
    def __init__(self, initial_cfg, initial_thermal):
        super().__init__(title='Панель управления снегом')
        self.set_default_size(360, -1)
        self.set_resizable(False)
        self.set_border_width(14)
        self.set_position(Gtk.WindowPosition.CENTER)

        self.cfg = dict(initial_cfg)
        self._syncing = False

        root = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=10)
        self.add(root)

        header = Gtk.Label()
        header.set_markup('<b>Снег на рабочем столе</b>')
        header.set_xalign(0)
        root.pack_start(header, False, False, 0)

        hint = Gtk.Label(
            label='Проводите курсором по сугробам внизу экрана и на окнах — снег разлетается комьями.'
        )
        hint.set_line_wrap(True)
        hint.set_max_width_chars(44)
        hint.set_xalign(0)
        hint.get_style_context().add_class('dim-label')
        root.pack_start(hint, False, False, 2)

        # Toggle snowfall
        self.pause_switch = self._add_switch_row(
            root, 'Снегопад активен', not self.cfg.get('paused', False), self._on_pause_toggled
        )

        # Toggle window piles
        self.win_switch = self._add_switch_row(
            root, 'Сугробы на окнах приложений', self.cfg.get('windowPiles', True), self._on_win_toggled
        )

        # Toggle laptop thermal melt
        self.melt_switch = self._add_switch_row(
            root, 'Таяние от нагрева ноутбука', self.cfg.get('thermalMelt', True), self._on_melt_toggled
        )
        self.therm_label = Gtk.Label()
        self.therm_label.set_xalign(0)
        self.therm_label.get_style_context().add_class('dim-label')
        self._update_thermal_label(initial_thermal)
        root.pack_start(self.therm_label, False, False, 0)

        # Sliders
        self.intensity_scale = self._add_slider(
            root, 'Интенсивность снегопада', 0.05, 1.0, 0.05, self.cfg.get('intensity', 0.60), 'intensity'
        )
        self.wind_scale = self._add_slider(
            root, 'Ветер (влево / вправо)', -1.0, 1.0, 0.05, self.cfg.get('wind', 0.12), 'wind'
        )
        self.heaviness_scale = self._add_slider(
            root, 'Плотность и вес снега', 0.20, 1.0, 0.05, self.cfg.get('heaviness', 0.72), 'heaviness'
        )
        self.depth_scale = self._add_slider(
            root, 'Макс. высота сугробов (px)', 24, 160, 4, self.cfg.get('maxDepth', 92), 'maxDepth', digits=0
        )

        # Action buttons row 1
        row1 = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
        root.pack_start(row1, False, False, 4)

        btn_blizzard = Gtk.Button(label='Залп метели')
        btn_blizzard.connect('clicked', lambda _b: self._safe_cmd({'cmd': 'blizzard'}))
        row1.pack_start(btn_blizzard, True, True, 0)

        btn_clear = Gtk.Button(label='Расчистить сугробы')
        btn_clear.connect('clicked', lambda _b: self._safe_cmd({'cmd': 'clear'}))
        row1.pack_start(btn_clear, True, True, 0)

        # Action buttons row 2
        row2 = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
        root.pack_start(row2, False, False, 0)

        btn_hide = Gtk.Button(label='Скрыть окно (снег идёт)')
        btn_hide.connect('clicked', lambda _b: Gtk.main_quit())
        row2.pack_start(btn_hide, True, True, 0)

        btn_quit = Gtk.Button(label='Выключить снег')
        btn_quit.get_style_context().add_class('destructive-action')
        btn_quit.connect('clicked', self._on_quit_snow)
        row2.pack_start(btn_quit, True, True, 0)

        self.connect('delete-event', lambda *_a: Gtk.main_quit() or False)
        self.show_all()
        GLib.timeout_add(1500, self._poll_thermal)

    def _add_switch_row(self, parent, title, active, callback):
        box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
        lbl = Gtk.Label(label=title)
        lbl.set_xalign(0)
        sw = Gtk.Switch()
        sw.set_active(bool(active))
        sw.connect('notify::active', callback)
        box.pack_start(lbl, True, True, 0)
        box.pack_end(sw, False, False, 0)
        parent.pack_start(box, False, False, 0)
        return sw

    def _add_slider(self, parent, title, lo, hi, step, val, key, digits=2):
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
        lbl = Gtk.Label(label=title)
        lbl.set_xalign(0)
        adj = Gtk.Adjustment(value=val, lower=lo, upper=hi, step_increment=step, page_increment=step * 2)
        scale = Gtk.Scale(orientation=Gtk.Orientation.HORIZONTAL, adjustment=adj)
        scale.set_digits(digits)
        scale.set_value_pos(Gtk.PositionType.RIGHT)
        scale.connect('value-changed', lambda s: self._on_value(key, int(s.get_value()) if digits == 0 else round(s.get_value(), 2)))
        box.pack_start(lbl, False, False, 0)
        box.pack_start(scale, False, False, 0)
        parent.pack_start(box, False, False, 0)
        return scale

    def _on_pause_toggled(self, sw, _pspec):
        self._on_value('paused', not sw.get_active())

    def _on_win_toggled(self, sw, _pspec):
        self._on_value('windowPiles', sw.get_active())

    def _on_melt_toggled(self, sw, _pspec):
        self._on_value('thermalMelt', sw.get_active())

    def _update_thermal_label(self, therm):
        pkg = therm.get('pkgC')
        fan = therm.get('fanRpm', 0)
        if pkg is not None:
            fan_txt = f' · вентилятор {fan} RPM' if fan else ''
            self.therm_label.set_text(f'Датчик CPU: {pkg:.0f}°C{fan_txt}')
        else:
            self.therm_label.set_text('Датчик CPU: чтение...')

    def _poll_thermal(self):
        try:
            res = send_cmd({'cmd': 'status'})
            if 'thermal' in res:
                self._update_thermal_label(res['thermal'])
        except OSError:
            return False
        return True

    def _on_value(self, key, val):
        if self._syncing:
            return
        self.cfg[key] = val
        save_config(self.cfg)
        self._safe_cmd({'cmd': 'set', 'cfg': {key: val}})

    def _safe_cmd(self, payload):
        try:
            send_cmd(payload)
        except OSError:
            pass

    def _on_quit_snow(self, _btn):
        self._safe_cmd({'cmd': 'quit'})
        Gtk.main_quit()


def main():
    try:
        res = send_cmd({'cmd': 'status'})
    except OSError:
        sys.stderr.write('Snow overlay is not running.\n')
        sys.exit(1)

    cfg = res.get('cfg', {})
    therm = res.get('thermal', {})
    SnowControlWindow(cfg, therm)
    Gtk.main()


if __name__ == '__main__':
    main()
