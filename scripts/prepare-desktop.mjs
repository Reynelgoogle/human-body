// Prepara la carpeta dist/ que empaqueta Tauri como aplicación de escritorio.
//
// El sitio web se sirve tal cual desde la raíz del repositorio, pero el
// instalador de escritorio no debe incluir el servidor, las herramientas ni
// node_modules. Este script copia solo los recursos que necesita el visor y
// activa la carga de mallas desde models/*.js (sin peticiones .glb), que es
// lo que funciona en cualquier protocolo interno de Tauri.
//
// Uso: npm run desktop:dist

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');

// Archivos y carpetas que forman el visor.
const ENTRIES = [
  'app.js',
  'favicon.ico',
  'favicon.svg',
  'apple-touch-icon.png',
  'icon-192.png',
  'icon-512.png',
  'site.webmanifest',
  'data',
  'models',
  'fonts',
];

// Licencias que deben acompañar a la distribución.
const LICENSES = [
  'LICENSE',
  'LICENSE-codigo.txt',
  'LICENSE-contenido.md',
  'LICENSE-three.js.txt',
  'LICENSE-meshoptimizer.txt',
];

function fail(message) {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

function copy(src, dest = src) {
  const from = join(ROOT, src);
  if (!existsSync(from)) fail(`Falta ${src}. Ejecuta "npm run build" antes de preparar el escritorio.`);
  cpSync(from, join(DIST, dest), { recursive: true });
}

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

for (const entry of ENTRIES) copy(entry);

for (const license of LICENSES) copy(license, join('licencias', license));

const fontsLicense = join(ROOT, 'fonts', 'LICENSE-IBM-Plex.txt');
if (existsSync(fontsLicense)) copy(join('fonts', 'LICENSE-IBM-Plex.txt'), join('licencias', 'LICENSE-IBM-Plex.txt'));
const newsreaderLicense = join(ROOT, 'fonts', 'LICENSE-Newsreader.txt');
if (existsSync(newsreaderLicense)) copy(join('fonts', 'LICENSE-Newsreader.txt'), join('licencias', 'LICENSE-Newsreader.txt'));

// Activa la carga de mallas empaquetadas (models/*.js) y añade el arranque
// específico de escritorio: abrir enlaces externos en el navegador del sistema
// y evitar que arrastrar un archivo sustituya la interfaz.
const DESKTOP_BOOT = `<script>
  window.ANAT_EMBEDDED_MODELS = true;
  (function () {
    // Enlaces externos: abrir en el navegador, no dentro de la app.
    document.addEventListener('click', function (ev) {
      var a = ev.target && ev.target.closest && ev.target.closest('a[href]');
      if (!a) return;
      var href = a.getAttribute('href') || '';
      if (!/^(?:https?:\\/\\/|mailto:|tel:)/i.test(href)) return;
      ev.preventDefault();
      try {
        if (window.__TAURI__ && window.__TAURI__.opener) {
          window.__TAURI__.opener.openUrl(href);
          return;
        }
      } catch (e) {}
      window.open(href, '_blank', 'noopener');
    }, true);
    // Evitar que soltar un archivo navegue fuera del visor.
    window.addEventListener('dragover', function (ev) { ev.preventDefault(); });
    window.addEventListener('drop', function (ev) { ev.preventDefault(); });
    // F11: pantalla completa (útil también en Windows, donde el webview no la trae).
    window.addEventListener('keydown', function (ev) {
      if (ev.key !== 'F11') return;
      ev.preventDefault();
      try {
        var win = window.__TAURI__.window.getCurrentWindow();
        win.isFullscreen().then(function (full) { win.setFullscreen(!full); });
      } catch (e) {}
    });
  })();
</script>`;

const htmlPath = join(DIST, 'index.html');
let html = readFileSync(join(ROOT, 'index.html'), 'utf8');
if (!html.includes('app.js')) fail('index.html no referencia app.js; revisa la plantilla del visor.');

// Quita metadatos de publicación web que no aportan nada dentro de la app
// (canonical, Open Graph, Twitter y datos estructurados) y enlaza el manifiesto
// solo si Tauri lo sirve por HTTP.
html = html.replace(/[ \t]*<link rel="canonical"[^>]*>\r?\n?/i, '');
html = html.replace(/[ \t]*<meta (?:property|name)="(?:og|twitter):[^"]*"[^>]*>\r?\n?/gi, '');
html = html.replace(/[ \t]*<script type="application\/ld\+json">[\s\S]*?<\/script>\r?\n?/i, '');

html = html.replace(
  /<script src="app\.js(\?[^"]*)?"([^>]*)><\/script>/i,
  `${DESKTOP_BOOT}\n<script src="app.js$1"$2></script>`,
);

if (!html.includes('ANAT_EMBEDDED_MODELS')) fail('No se pudo inyectar el arranque de escritorio en index.html.');

writeFileSync(htmlPath, html);

console.log(`✔ dist/ preparado (${(ENTRIES.length + LICENSES.length + 2)} recursos + index.html de escritorio).`);
