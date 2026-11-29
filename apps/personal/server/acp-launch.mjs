// Keep the exact accepted executable and argv in a private process group.
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const [receiptPath, command, ...args] = process.argv.slice(2);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(command, args, { detached: process.platform !== 'win32', stdio: 'inherit', env });
function signalChild(signal) {
  if (!child.pid) return;
  try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, signal); } catch { /* The process group already exited. */ }
}
child.once('spawn', () => {
  try { appendFileSync(receiptPath, String(child.pid) + '\n', { mode: 0o600 }); }
  catch { signalChild('SIGKILL'); process.exitCode = 1; }
});
child.once('error', () => { process.exitCode = 1; });
child.once('exit', (code, signal) => {
  signalChild('SIGKILL');
  process.exitCode ||= code ?? (signal ? 1 : 0);
});
process.on('SIGTERM', () => signalChild('SIGTERM'));
process.on('SIGINT', () => signalChild('SIGINT'));
