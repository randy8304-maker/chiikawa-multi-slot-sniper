'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const separator = process.argv.indexOf('--');
const command = process.argv[separator + 1];
const args = process.argv.slice(separator + 2);
if (separator < 0 || !command) {
  process.stderr.write('Usage: node scripts/log-run.cjs -- <command> [args...]\n');
  process.exit(2);
}

const logDir = path.resolve(__dirname, '..', 'logs');
const preferredLogPath = path.join(logDir, 'latest-test.txt');
fs.mkdirSync(logDir, { recursive: true });
let logPath = preferredLogPath;
let logFd;
try {
  logFd = fs.openSync(logPath, 'w');
} catch (error) {
  // start.bat may still have the running Electron process writing to the
  // preferred log. Preserve that live output and record this test separately.
  logPath = path.join(logDir, 'latest-test-run.txt');
  logFd = fs.openSync(logPath, 'w');
  process.stderr.write(`Cannot overwrite ${preferredLogPath} (${error.code}); writing this run to ${logPath}.\n`);
}
const log = fs.createWriteStream(logPath, { fd: logFd, autoClose: true });
const write = (stream, chunk) => {
  process[stream].write(chunk);
  log.write(chunk);
};
log.write(`Command: ${command} ${args.join(' ')}\nStarted: ${new Date().toISOString()}\n\n`);

const child = spawn(command, args, { cwd: path.resolve(__dirname, '..'), env: process.env });
child.stdout?.on('data', (chunk) => write('stdout', chunk));
child.stderr?.on('data', (chunk) => write('stderr', chunk));
child.on('error', (error) => {
  const message = `\nFailed to start command: ${error.stack || error}\n`;
  process.stderr.write(message);
  log.write(message);
  finish(1);
});
let finished = false;
function finish(code) {
  if (finished) return;
  finished = true;
  log.end(`\nFinished: ${new Date().toISOString()}\nExit code: ${code}\n`);
  log.on('finish', () => process.exit(code));
}
child.on('close', (code, signal) => finish(code ?? (signal ? 1 : 0)));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}
