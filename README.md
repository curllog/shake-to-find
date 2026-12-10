# Shake to Find

![The pointer growing while the mouse is shaken](screenshot-90s.png)

Shake your mouse and the pointer grows so you can spot it, just like on macOS.
The harder or longer you shake, the bigger it gets, and it shrinks back
smoothly as soon as you stop.

A shake is fast movement that doesn't get anywhere: the pointer travels a long
way but stays in a small area. That works side to side, up and down, diagonally
or in small circles, while normal fast moves across the screen are ignored.

Works on GNOME Shell 49–51, Wayland.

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
# needs the mutter devkit package (mutter-dev-bin on Ubuntu)
dbus-run-session gnome-shell --devkit --wayland
```

Watch for errors with: `journalctl -f -o cat /usr/bin/gnome-shell`

## Run the detector tests

No GNOME needed:

```sh
gjs -m tests/detector.test.js
```

## Uninstall

```sh
gnome-extensions uninstall shake-to-find@curllog
```

## How it avoids the usual bugs

| Problem in other extensions | What this one does |
|---|---|
| Broken on GNOME 49+ (`set_pointer_visible` removed) | Uses `inhibit_cursor_visibility()` |
| Cursor stays hidden after locking the screen | Hide/show are paired behind one flag; `disable()` (also runs on lock) always restores it |
| Clicks or hover stop working while the cursor is big | Keeps Wayland pointer focus while the real cursor is hidden |
| Triggers in games | Skips fullscreen windows; ignores big pointer jumps (warps) |
| Wastes CPU polling the mouse | Reacts only to real motion events; no per-frame work, just one short timer while enlarged |
| Big cursor looks blurry | Loads the theme's own large image (up to 96 px in Yaru/Adwaita) instead of stretching the small one, including every frame of animated cursors like the "wait" spinner |
| Fights the accessibility zoom | Does nothing while the screen magnifier is on |

## Files

- `extension.js` – cursor hiding, drawing the big cursor, animation
- `detector.js` – shake detection (plain JS, no GNOME imports)
- `tests/detector.test.js` – simulated mouse movements for the detector
- `cursortheme.js` – loads sharp, large cursor images from the cursor theme
- `prefs.js` – settings window
- `schemas/` – settings

## License

GPL-2.0-or-later. See `LICENSE`.
