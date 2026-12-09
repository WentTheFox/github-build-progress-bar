/*
 * Builds the store-ready packages:
 *   dist/chrome/   unpacked Chrome extension
 *   dist/firefox/  unpacked Firefox extension
 *   dist/github-build-progress-bar-<version>-<browser>.zip
 *
 * Chrome and Firefox differ only in the manifest (service worker vs. event
 * page, plus the Gecko settings), so the shared sources are copied verbatim
 * and the manifest is rendered from src/manifest.<browser>.json.
 *
 * No dependencies; the zip writer lives at the bottom of this file.
 *
 * Usage:
 *   node scripts/build.mjs                 # version from package.json
 *   node scripts/build.mjs --version 1.2.3 # override (used by CI)
 */
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { deflateRawSync } from 'node:zlib';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = resolve(root, 'src');
const distDir = resolve(root, 'dist');
const BROWSERS = ['chrome', 'firefox'];

function parseArgs(argv) {
  const args = { version: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--version') args.version = argv[i + 1];
    else if (argv[i].startsWith('--version=')) args.version = argv[i].split('=')[1];
  }
  return args;
}

const packageJson = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const args = parseArgs(process.argv.slice(2));
const version = String(args.version || process.env.VERSION || packageJson.version || '').replace(/^v/, '');

if (!/^\d+(\.\d+){0,3}$/.test(version)) {
  throw new Error(`Invalid extension version "${version}". Use up to four dot-separated numbers.`);
}

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full)));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

async function renderManifest(browser) {
  const template = JSON.parse(await readFile(resolve(srcDir, `manifest.${browser}.json`), 'utf8'));
  template.version = version;

  if (template.manifest_version !== 3) throw new Error(`${browser} manifest must be MV3`);
  if (browser === 'chrome' && !template.background?.service_worker) {
    throw new Error('Chrome manifest is missing background.service_worker');
  }
  if (browser === 'firefox' && !template.background?.scripts) {
    throw new Error('Firefox manifest is missing background.scripts');
  }

  for (const size of Object.keys(template.icons || {})) {
    const icon = resolve(srcDir, template.icons[size]);
    const info = await stat(icon).catch(() => null);
    if (!info || !info.isFile()) {
      throw new Error(`Missing icon ${template.icons[size]}. Run "npm run icons" to regenerate them.`);
    }
  }

  return JSON.stringify(template, null, 2) + '\n';
}

async function buildBrowser(browser) {
  const outDir = resolve(distDir, browser);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  await cp(srcDir, outDir, {
    recursive: true,
    filter: (source) => !/manifest\.(chrome|firefox)\.json$/.test(source)
  });

  await writeFile(resolve(outDir, 'manifest.json'), await renderManifest(browser), 'utf8');

  // Copying src/ may have dragged the template manifests along on some
  // platforms; make sure only the rendered manifest.json survives.
  for (const other of BROWSERS) {
    await rm(resolve(outDir, `manifest.${other}.json`), { force: true });
  }

  const files = (await walk(outDir)).sort();
  for (const file of files) {
    const rel = relative(outDir, file).split(sep).join('/');
    if (rel.startsWith('manifest.') && rel !== 'manifest.json') {
      throw new Error(`Unexpected manifest file in build: ${rel}`);
    }
  }

  return outDir;
}

/* -------------------------------------------------------------- zip ---- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Deterministic zip (fixed timestamps) so builds are reproducible. */
function createZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuffer = Buffer.from(name, 'utf8');
    const compressed = deflateRawSync(data, { level: 9 });
    const useStore = compressed.length >= data.length;
    const payload = useStore ? data : compressed;
    const method = useStore ? 0 : 8;
    const checksum = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x21, 12); // date: 1980-01-01
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    local.writeUInt16LE(0, 28);

    locals.push(local, nameBuffer, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // made by: unix, 3.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);

    centrals.push(central, nameBuffer);
    offset += local.length + nameBuffer.length + payload.length;
  }

  const centralBuffer = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuffer, end]);
}

async function zipBrowser(browser) {
  const dir = resolve(distDir, browser);
  const files = (await walk(dir)).sort();
  const entries = [];
  for (const file of files) {
    const rel = relative(dir, file).split(sep).join('/');
    entries.push({ name: rel, data: await readFile(file) });
  }
  // Chrome and Firefox both read manifest.json from the archive root.
  const manifest = await stat(resolve(dir, 'manifest.json'));
  if (!manifest.isFile()) throw new Error('manifest.json missing from ' + browser + ' build');

  const zipPath = resolve(distDir, `github-build-progress-bar-${version}-${browser}.zip`);
  await writeFile(zipPath, createZip(entries));
  return { zipPath, files: entries.length };
}

/* ------------------------------------------------------------- main ---- */

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });

const summary = [];
for (const browser of BROWSERS) {
  const dir = await buildBrowser(browser);
  const { zipPath, files } = await zipBrowser(browser);
  summary.push({ browser, dir, zipPath, files });
}

console.log(`Built version ${version}`);
for (const item of summary) {
  console.log(`  ${item.browser.padEnd(8)} ${item.files} files -> ${relative(root, item.zipPath)}`);
}
