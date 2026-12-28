# Icon masters

Koda's icon: a faceted black bear bust on an ember ground.
Each master is 1024×1024 on Apple's grid: an 824px squircle with 100px margins and a soft shadow.

- `koda-icon.svg` / `.png`: Koda. Its set is `src-tauri/icons/`.
- `koda-dev-icon.svg` / `.png`: Koda Dev, with a yellow DEV ribbon. Its set is `src-tauri/icons/dev/`, named in `tauri.dev.conf.json`'s `bundle.icon` (in `tauri dev` on macOS the Dock icon is that list's `.icns`).

To change the icon, edit the SVG, export it to a 1024px PNG, then regenerate the sets from the repo root:

```sh
npx tauri icon src-tauri/icons/source/koda-icon.png
npx tauri icon src-tauri/icons/source/koda-dev-icon.png -o src-tauri/icons/dev
rm -rf src-tauri/icons/{android,ios} src-tauri/icons/dev/{android,ios}
```

Koda is desktop only, so the Android and iOS sets the command also writes aren't kept.
