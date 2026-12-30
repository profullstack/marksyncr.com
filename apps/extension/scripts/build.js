#!/usr/bin/env node

/**
 * Build script for MarkSyncr browser extension
 *
 * Builds the extension for Chrome (MV3), Firefox (MV3), and Safari (MV3)
 * Usage: node scripts/build.js [chrome|firefox|safari|all]
 */

import { execSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  createWriteStream,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT_DIR = join(__dirname, '..');

// Build configuration
const BUILD_DIR = join(ROOT_DIR, 'dist');
const CHROME_DIR = join(BUILD_DIR, 'chrome');
const FIREFOX_DIR = join(BUILD_DIR, 'firefox');
const SAFARI_DIR = join(BUILD_DIR, 'safari');

/**
 * Clean build directories
 */
function clean() {
  console.log('🧹 Cleaning build directories...');

  if (existsSync(BUILD_DIR)) {
    rmSync(BUILD_DIR, { recursive: true });
  }

  mkdirSync(BUILD_DIR, { recursive: true });
  mkdirSync(CHROME_DIR, { recursive: true });
  mkdirSync(FIREFOX_DIR, { recursive: true });
  mkdirSync(SAFARI_DIR, { recursive: true });
}

/**
 * Regenerate declarativeNetRequest rulesets from the vendored filter lists.
 * Reads filters/*.txt and writes public/rules/*.json (no network access).
 */
function buildFilters() {
  console.log('🛡️  Building adblock rulesets...');

  execSync('node scripts/build-filters.js', {
    cwd: ROOT_DIR,
    stdio: 'inherit',
  });
}

/**
 * Run Vite build
 */
function buildVite() {
  console.log('📦 Building with Vite...');

  // Vite writes to dist/<EXT_BROWSER>; pass it explicitly so an ambient
  // BROWSER env var can never redirect the output (see vite.config.js).
  execSync('bunx vite build', {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    env: { ...process.env, EXT_BROWSER: 'chrome' },
  });
}

/**
 * Content scripts are classic scripts: an `import` in the bundle makes the
 * script throw on every page and autofill silently stops working. Rollup only
 * emits one when a module is shared with another entry, so fail loudly if that
 * ever happens instead of shipping it.
 */
function assertContentScriptStandalone() {
  for (const name of ['autofill', 'passkey-page', 'passkey-bridge']) {
    const file = join(CHROME_DIR, name, 'index.js');
    if (!existsSync(file)) {
      throw new Error(`${name}/index.js missing from the build`);
    }
    const code = readFileSync(file, 'utf-8');
    if (/^\s*(import\s|export\s)/m.test(code) || /\bimport\(/.test(code)) {
      throw new Error(
        `${name}/index.js contains import/export: the content script shares a module with another entry`
      );
    }
  }
}

/**
 * Copy adblock rulesets and their label index (public/rules/*) into a target
 * build dir. The whole directory is copied, so the generated *.labels.txt and
 * index.json the popup uses to name blocked domains travel with the rules.
 */
function copyRules(targetDir) {
  const rulesDir = join(ROOT_DIR, 'public/rules');
  const targetRulesDir = join(targetDir, 'rules');

  if (!existsSync(rulesDir)) {
    console.log('   ⚠️  No rules directory found, skipping adblock rules copy');
    return;
  }

  copyDirectorySync(rulesDir, targetRulesDir);
}

/**
 * Copy directory recursively (sync version)
 */
function copyDirectorySync(src, dest) {
  if (!existsSync(src)) {
    return;
  }

  if (!existsSync(dest)) {
    mkdirSync(dest, { recursive: true });
  }

  const entries = readdirSync(src, { withFileTypes: true });

  for (const entry of entries) {
    const srcPath = join(src, entry.name);
    const destPath = join(dest, entry.name);

    if (entry.isDirectory()) {
      copyDirectorySync(srcPath, destPath);
    } else {
      copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Read a source manifest and prepare it for distribution.
 *
 * `http://localhost:*` host permissions are needed when running against a local
 * web app, but shipping them is a standing "unnecessary permissions" rejection
 * risk on the Chrome Web Store and AMO. Keep them in the source manifests and
 * strip them from release builds; set EXT_DEV=1 to keep them.
 */
function readManifestForRelease(browser) {
  const manifest = JSON.parse(
    readFileSync(join(ROOT_DIR, `src/manifest.${browser}.json`), 'utf-8')
  );

  if (!process.env.EXT_DEV && Array.isArray(manifest.host_permissions)) {
    const before = manifest.host_permissions.length;
    manifest.host_permissions = manifest.host_permissions.filter(
      (h) => !/^https?:\/\/(localhost|127\.0\.0\.1)([:/]|$)/.test(h)
    );
    const dropped = before - manifest.host_permissions.length;
    if (dropped > 0) {
      console.log(`   Stripped ${dropped} localhost host permission(s) (EXT_DEV=1 to keep)`);
    }
  }

  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/**
 * Copy manifest and assets for Chrome
 */
function buildChrome() {
  console.log('🌐 Building Chrome extension (MV3)...');

  // Vite outputs to dist/chrome by default, so we need to copy from there
  // The clean() function already created the CHROME_DIR, but Vite may have populated it
  // We need to ensure the manifest and icons are correct

  // Copy Chrome manifest as manifest.json
  writeFileSync(join(CHROME_DIR, 'manifest.json'), readManifestForRelease('chrome'));

  // Copy icons
  copyIcons(CHROME_DIR);

  // Copy adblock rulesets
  copyRules(CHROME_DIR);

  console.log('✅ Chrome build complete');
}

/**
 * Copy manifest and assets for Firefox
 */
function buildFirefox() {
  console.log('🦊 Building Firefox extension (MV3)...');

  // Copy built files from Chrome build (Vite outputs to dist/chrome)
  const viteOutput = CHROME_DIR;
  if (existsSync(viteOutput)) {
    copyDirectorySync(viteOutput, FIREFOX_DIR);
  }

  // Copy Firefox manifest as manifest.json (overwrite Chrome manifest)
  writeFileSync(join(FIREFOX_DIR, 'manifest.json'), readManifestForRelease('firefox'));

  // Copy icons
  copyIcons(FIREFOX_DIR);

  // Copy adblock rulesets
  copyRules(FIREFOX_DIR);

  console.log('✅ Firefox build complete');
}

/**
 * Copy manifest and assets for Safari
 */
function buildSafari() {
  console.log('🧭 Building Safari extension (MV3)...');

  // Copy built files from Chrome build (Vite outputs to dist/chrome)
  const viteOutput = CHROME_DIR;
  if (existsSync(viteOutput)) {
    copyDirectorySync(viteOutput, SAFARI_DIR);
  }

  // Copy Safari manifest as manifest.json (overwrite Chrome manifest)
  writeFileSync(join(SAFARI_DIR, 'manifest.json'), readManifestForRelease('safari'));

  // Copy icons
  copyIcons(SAFARI_DIR);

  // Copy adblock rulesets
  copyRules(SAFARI_DIR);

  console.log('✅ Safari build complete');
  console.log('');
  console.log('📝 Note: Safari requires additional steps:');
  console.log('   1. Use Xcode to create a Safari Web Extension project');
  console.log('   2. Copy the contents of dist/safari into the extension folder');
  console.log('   3. Build and sign with Xcode');
  console.log(
    '   See: https://developer.apple.com/documentation/safariservices/safari_web_extensions'
  );
}

/**
 * Copy icons to target directory
 */
function copyIcons(targetDir) {
  const iconsDir = join(ROOT_DIR, 'public/icons');
  const targetIconsDir = join(targetDir, 'icons');

  if (!existsSync(iconsDir)) {
    console.log('   ⚠️  No icons directory found, skipping icon copy');
    return;
  }

  if (!existsSync(targetIconsDir)) {
    mkdirSync(targetIconsDir, { recursive: true });
  }

  // Copy icon files if they exist (PNG or SVG)
  const iconSizes = ['16', '32', '48', '128'];
  for (const size of iconSizes) {
    // Try PNG first, then SVG
    const pngFile = join(iconsDir, `icon-${size}.png`);
    const svgFile = join(iconsDir, `icon-${size}.svg`);

    if (existsSync(pngFile)) {
      copyFileSync(pngFile, join(targetIconsDir, `icon-${size}.png`));
    }
    if (existsSync(svgFile)) {
      copyFileSync(svgFile, join(targetIconsDir, `icon-${size}.svg`));
    }
  }

  // Also copy the base icon.svg if it exists
  const baseIcon = join(iconsDir, 'icon.svg');
  if (existsSync(baseIcon)) {
    copyFileSync(baseIcon, join(targetIconsDir, 'icon.svg'));
  }
}

/**
 * Create ZIP packages for distribution
 */
async function createPackages(targets) {
  console.log('📦 Creating distribution packages...');

  let archiver;
  try {
    // archiver 8 is ESM with one class per format instead of a factory.
    const { ZipArchive } = await import('archiver');
    archiver = (_format, options) => new ZipArchive(options);
  } catch {
    console.log('⚠️  archiver not installed, skipping ZIP creation');
    console.log('   Run: bun add -d archiver');
    return;
  }

  // Create Chrome ZIP
  if (targets.includes('chrome')) {
    await createZip(archiver, CHROME_DIR, join(BUILD_DIR, 'marksyncr-chrome.zip'));
  }

  // Create Firefox ZIP
  if (targets.includes('firefox')) {
    await createZip(archiver, FIREFOX_DIR, join(BUILD_DIR, 'marksyncr-firefox.zip'));
  }

  // Create Safari ZIP
  if (targets.includes('safari')) {
    await createZip(archiver, SAFARI_DIR, join(BUILD_DIR, 'marksyncr-safari.zip'));
  }

  console.log('✅ Packages created');
}

/**
 * Create a ZIP file from a directory
 */
function createZip(archiver, sourceDir, outputPath) {
  return new Promise((resolve, reject) => {
    const output = createWriteStream(outputPath);
    const archive = archiver('zip', { zlib: { level: 9 } });

    output.on('close', () => {
      console.log(`   Created: ${outputPath} (${archive.pointer()} bytes)`);
      resolve();
    });

    archive.on('error', reject);

    archive.pipe(output);
    archive.directory(sourceDir, false);
    archive.finalize();
  });
}

/**
 * Main build function
 */
async function main() {
  const target = process.argv[2] || 'all';

  console.log('🚀 MarkSyncr Extension Build');
  console.log(`   Target: ${target}`);
  console.log('');

  try {
    clean();
    buildFilters();
    buildVite();
    assertContentScriptStandalone();

    const targets = [];

    switch (target) {
      case 'chrome':
        buildChrome();
        targets.push('chrome');
        break;
      case 'firefox':
        buildFirefox();
        targets.push('firefox');
        break;
      case 'safari':
        buildSafari();
        targets.push('safari');
        break;
      case 'all':
      default:
        buildChrome();
        buildFirefox();
        buildSafari();
        targets.push('chrome', 'firefox', 'safari');
        break;
    }

    await createPackages(targets);

    console.log('');
    console.log('🎉 Build complete!');
    console.log('');
    console.log('Output:');
    if (targets.includes('chrome')) {
      console.log(`   Chrome:  ${CHROME_DIR}`);
    }
    if (targets.includes('firefox')) {
      console.log(`   Firefox: ${FIREFOX_DIR}`);
    }
    if (targets.includes('safari')) {
      console.log(`   Safari:  ${SAFARI_DIR}`);
    }
    console.log('');
    console.log('To load in Chrome:');
    console.log('   1. Go to chrome://extensions');
    console.log('   2. Enable "Developer mode"');
    console.log('   3. Click "Load unpacked"');
    console.log(`   4. Select: ${CHROME_DIR}`);
    console.log('');
    console.log('To load in Firefox:');
    console.log('   1. Go to about:debugging');
    console.log('   2. Click "This Firefox"');
    console.log('   3. Click "Load Temporary Add-on"');
    console.log(`   4. Select: ${FIREFOX_DIR}/manifest.json`);
    console.log('');
    console.log('To load in Safari:');
    console.log('   1. Open Xcode and create a Safari Web Extension project');
    console.log('   2. Copy dist/safari contents to the extension folder');
    console.log('   3. Build and run from Xcode');
    console.log('   4. Enable in Safari > Preferences > Extensions');
  } catch (error) {
    console.error('❌ Build failed:', error.message);
    process.exit(1);
  }
}

main();
