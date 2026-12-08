import { spawn } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const viteBin = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url));
const children = new Set();
let stopping = false;

function run(args) {
  const child = spawn(process.execPath, [viteBin, ...args], { stdio: 'inherit' });
  children.add(child);
  child.on('exit', (code, signal) => {
    children.delete(child);
    if (stopping) return;
    stopping = true;
    for (const other of children) other.kill();
    process.exit(signal ? 1 : code ?? 0);
  });
}

function stop() {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  setTimeout(() => process.exit(0), 200);
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);

run(['build', '--watch', '--config', 'vite.config.ts']);
run(['--config', 'vite.config.ts', '--host', '0.0.0.0']);
