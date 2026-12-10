# Shake to Find

Shake your mouse and the pointer grows so you can spot it, just like on macOS.
It keeps growing while you shake and shrinks back smoothly when you stop.

Works on GNOME Shell 45–51, Wayland.

## Install

```sh
./install.sh
# log out and back in (needed once on Wayland)
gnome-extensions enable shake-to-find@curllog
```

Settings: `gnome-extensions prefs shake-to-find@curllog`

- **Maximum size** – how big the pointer gets (default 4×)
- **Sensitivity** – 1 = needs a strong shake, 5 = triggers easily (default 3)
- **Ignore fullscreen apps** – on by default so games and videos never trigger it

## Test without logging out

Run a GNOME Shell in a window:

```sh
# GNOME 49 and newer (needs the mutter devkit package)
dbus-run-session gnome-shell --devkit --wayland

# GNOME 48 and older
dbus-run-session -- gnome-shell --nested --wayland
```

Watch for errors with: `journalctl -f -o cat /usr/bin/gnome-shell`

## Uninstall

```sh
gnome-extensions uninstall shake-to-find@curllog
```

## How it avoids the usual bugs

| Problem in other extensions | What this one does |
|---|---|
| Broken on GNOME 49+ (`set_pointer_visible` removed) | Uses `inhibit_cursor_visibility()` on 49+, old API only on 45–48 |
| Cursor stays hidden after locking the screen | Hide/show are paired behind one flag; `disable()` (also runs on lock) always restores it |
| Clicks or hover stop working while the cursor is big | Keeps Wayland pointer focus while the real cursor is hidden |
| Triggers in games | Skips fullscreen windows; ignores big pointer jumps (warps) |
| Wastes CPU polling the mouse | Reacts only to real motion events; per-frame updates run only while enlarged |
| Big cursor looks blurry | Loads the theme's own large image (up to 96 px in Yaru/Adwaita) instead of stretching the small one |
| Fights the accessibility zoom | Does nothing while the screen magnifier is on |

## Files

- `extension.js` – cursor hiding, drawing the big cursor, animation
- `detector.js` – shake detection (plain JS, testable with node)
- `cursortheme.js` – loads sharp, large cursor images from the cursor theme
- `prefs.js` – settings window
- `schemas/` – settings
