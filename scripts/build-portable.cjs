'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { version } = require('../package.json');

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Build on Windows x64.');
const root = path.resolve(__dirname, '..');
const release = path.join(root, 'release');
fs.mkdirSync(release, { recursive: true });
const stage = fs.mkdtempSync(path.join(release, 'build-'));
const folder = 'ShoppingHelper-portable';
const appDir = path.join(stage, folder);
const filename = `ShoppingHelper-v${version}-windows-x64.zip`;
try {
  fs.mkdirSync(appDir);
  for (const file of ['start.bat', 'PORTABLE-README.txt', 'package.json', 'index.html', 'main.js', 'preload.js',
    'slot-manager.js', 'slot-windows.js', 'cart-clear.js', 'slot-safety.js', 'pocket-isolation.js', 'slot-panel.js', 'slot-panel.css',
    'server.js', 'ai-assistant.js', 'discord-error-reporter.js', 'runtime-log.js', 'sound-pack.js', 'url-bookmarks.js',
    'product-match.js', 'retry-policy.js', 'nagano-market.js', 'pocket-cart.js', 'store-interaction.js', 'zoom-popover.js', 'zoom-popover.html', 'zoom-popover-preload.js']) {
    fs.copyFileSync(path.join(root, file), path.join(appDir, file));
  }
  const assets = execFileSync('git', ['ls-files', '-z', '--', 'assets'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  for (const file of assets) {
    fs.mkdirSync(path.dirname(path.join(appDir, file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(appDir, file));
  }
  fs.cpSync(path.dirname(require('electron')), path.join(appDir, 'runtime', 'electron'), { recursive: true });
  execFileSync('tar.exe', ['-a', '-cf', filename, folder], { cwd: stage, stdio: 'inherit' });
  fs.renameSync(path.join(stage, filename), path.join(release, filename));
  console.log(path.join(release, filename));
} finally {
  if (path.dirname(stage) === release) fs.rmSync(stage, { recursive: true, force: true });
}
