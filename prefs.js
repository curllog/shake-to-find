// SPDX-License-Identifier: GPL-2.0-or-later
import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class ShakeToFindPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings; // keep alive while the window is open

        const page = new Adw.PreferencesPage();
        const group = new Adw.PreferencesGroup({title: 'Shake to Find'});
        page.add(group);

        const sizeRow = new Adw.SpinRow({
            title: 'Maximum size',
            subtitle: 'How many times bigger the pointer gets',
            digits: 1,
            adjustment: new Gtk.Adjustment({lower: 1.5, upper: 8, step_increment: 0.5}),
        });
        settings.bind('max-scale', sizeRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(sizeRow);

        const sensRow = new Adw.SpinRow({
            title: 'Sensitivity',
            subtitle: '1 = strong shake needed, 5 = triggers easily',
            adjustment: new Gtk.Adjustment({lower: 1, upper: 5, step_increment: 1}),
        });
        settings.bind('sensitivity', sensRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(sensRow);

        const fullRow = new Adw.SwitchRow({
            title: 'Ignore fullscreen apps',
            subtitle: 'Recommended for games and videos',
        });
        settings.bind('skip-fullscreen', fullRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(fullRow);

        window.add(page);
    }
}
