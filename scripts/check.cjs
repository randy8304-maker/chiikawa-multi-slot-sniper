'use strict';

const { spawnSync } = require('node:child_process');
const files = ['main.js', 'preload.js', 'ai-assistant.js', 'ai-assistant.test.js', 'sound-pack.js', 'sound-pack.test.js', 'url-bookmarks.js', 'url-bookmarks.test.js', 'discord-error-reporter.js', 'discord-error-reporter.test.js', 'product-match.js', 'retry-policy.js', 'nagano-market.js', 'nagano-market.test.js', 'server.js', 'mock-store.e2e.cjs'];
files.push('runtime-log.js', 'zoom-popover.js', 'zoom-popover-preload.js');
files.push('pocket-cart.js', 'pocket-cart.test.js', 'store-interaction.js', 'store-interaction.test.js', 'scripts/verify-live-carts.cjs', 'scripts/verify-market-consent.cjs');
files.push('slot-safety.js', 'slot-manager.js', 'slot-windows.js', 'cart-clear.js', 'slot-panel.js', 'pocket-isolation.js', 'slot-safety.test.js', 'slot-window.test.js');
let failed = false;
for (const file of files) {
  process.stdout.write(`Checking ${file}...\n`);
  const result = spawnSync(process.execPath, ['--check', file], { cwd: process.cwd(), encoding: 'utf8' });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) failed = true;
  else process.stdout.write(`OK ${file}\n`);
}
process.exitCode = failed ? 1 : 0;
