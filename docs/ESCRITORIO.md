# App de escritorio (Tauri)

El visor puede distribuirse como aplicación de escritorio con [Tauri 2](https://v2.tauri.app/). La app carga el mismo visor y los mismos recursos que la versión web, sin servidor ni conexión a internet, dentro del webview del sistema (WebView2 en Windows, WebKit en macOS y Linux).

## Requisitos

- **Node.js** 20 o superior y npm.
- **Rust** estable (rustup). La versión mínima la fija `src-tauri/Cargo.toml` (`rust-version`).
- **Windows:** Microsoft Visual Studio Build Tools (cadena de herramientas MSVC) y WebView2, que ya viene con Windows 10/11 actualizado.
- **macOS:** Xcode Command Line Tools (`xcode-select --install`).
- **Linux:** las dependencias de WebKitGTK indicadas en la [guía de Tauri](https://v2.tauri.app/start/prerequisites/), por ejemplo en Debian/Ubuntu: `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf`.

## Comandos

```bash
npm ci                 # instala esbuild, three y la CLI de Tauri
npm run desktop:dev    # desarrollo con recarga (levanta el servidor local y Tauri)
npm run desktop:build  # instalador final
npm run desktop:run    # compila el ejecutable sin generar instalador (más rápido para probar)
npm run desktop:dist   # solo regenera dist/ (lo hacen antes los dos comandos anteriores)
```

`desktop:build` ejecuta antes `npm run build` (regenera `app.js` desde `src/visor.js`) y `npm run desktop:dist` (prepara `dist/`). `desktop:dev` también regenera `app.js`, pero sirve el repositorio con `npm run dev` y carga las mallas `.glb` a través del servidor local; no usa `dist/`.

## Dónde quedan los instaladores

Tras `npm run desktop:build`:

| Plataforma | Ruta |
|---|---|
| Windows | `src-tauri/target/release/bundle/nsis/*-setup.exe` y `src-tauri/target/release/bundle/msi/*.msi` |
| macOS | `src-tauri/target/release/bundle/dmg/*.dmg` y `.app` |
| Linux | `src-tauri/target/release/bundle/appimage/*.AppImage`, `deb/*.deb`, `rpm/*.rpm` |

El ejecutable suelto está en `src-tauri/target/release/`. `dist/` y `src-tauri/target/` están en `.gitignore`.

## Cómo está montado

- `scripts/prepare-desktop.mjs` genera `dist/` copiando solo lo necesario: `index.html`, `app.js`, `data/`, `models/`, `fonts/`, iconos, manifiesto y las licencias en `dist/licencias/`.
- Ese script inyecta en la copia de `index.html`:
  - `window.ANAT_EMBEDDED_MODELS = true`, para que el visor cargue las mallas desde `models/*.js` en lugar de pedir `models/*.glb` (no hay servidor Express en la app).
  - Un pequeño arranque de escritorio que abre los enlaces externos en el navegador del sistema, evita que arrastrar un archivo sustituya la interfaz y usa `F11` para pantalla completa.
  - Elimina `canonical`, Open Graph, Twitter Card y JSON-LD, que solo tienen sentido en la web publicada.
- `src-tauri/tauri.conf.json`: ventana inicial de 1280×820 (mínimo 900×600), tema oscuro, fondo `#090e13`, política CSP para los estilos y scripts en línea del visor, y configuración del instalador.
- `src-tauri/src/lib.rs`: registra `tauri-plugin-opener` (enlaces externos) y `tauri-plugin-window-state` (recuerda tamaño y posición de la ventana). En macOS añade el menú estándar.
- `src-tauri/capabilities/default.json`: permisos mínimos; `core:default`, pantalla completa (`core:window:allow-is-fullscreen` y `core:window:allow-set-fullscreen`) y `opener:default` para la ventana `main`.

La app no usa `@tauri-apps/api` desde JavaScript: `withGlobalTauri` expone `window.__TAURI__`, y el script de arranque llama a `window.__TAURI__.opener.openUrl()`.

## Iconos

Se generaron desde `icon-512.png`:

```bash
npx tauri icon icon-512.png --output src-tauri/icons
```

Si cambias el icono, vuelve a ejecutar ese comando. En este repositorio se borraron las carpetas `android/` e `ios/` porque solo se distribuye escritorio.

## Publicación y firma

- **Windows:** el instalador NSIS/MSI no está firmado. Sin certificado Authenticode, SmartScreen mostrará un aviso la primera vez. Para firmarlo, configura un certificado y las variables de Tauri (`TAURI_SIGNING_PRIVATE_KEY` solo es para actualizaciones automáticas; la firma de Windows usa las opciones de `bundle.windows`).
- **macOS:** sin certificado Apple Developer la app no está notarizada y Gatekeeper la bloqueará al abrirla desde Finder (se puede abrir con clic derecho → Abrir). Para distribuirla sin fricción hay que firmar y notarizar.
- **Linux:** los formatos AppImage/deb de Tauri funcionan sin firma; algunas distribuciones pueden pedir instalar dependencias de WebKitGTK.

El flujo de GitHub Actions `.github/workflows/escritorio.yml` compila en Windows, macOS y Linux. Se puede lanzar a mano (`workflow_dispatch`) o publicando una etiqueta `v*`, que crea un borrador de release con los instaladores.

## Notas

- `src-tauri/gen/` y `src-tauri/target/` son artefactos de compilación.
- La compilación release usa LTO y `opt-level = "s"` para reducir el tamaño del binario; la primera compilación tarda varios minutos porque descarga y compila todas las dependencias de Tauri. El primer empaquetado también descarga las herramientas de NSIS y WiX (unos pocos MB); después quedan en caché y no hace falta conexión.
- Si la ventana aparece en blanco, comprueba que `dist/index.html` existe (`npm run desktop:dist`) y que `dist/` incluye `data/` y `models/`.
- Para cambiar el título, el tamaño inicial o el identificador de la app, edita `src-tauri/tauri.conf.json`. El identificador debe ser único y no contener acentos.
