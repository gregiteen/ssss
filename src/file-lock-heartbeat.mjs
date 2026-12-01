/** Refresh held locks while the owner's JavaScript thread is in synchronous I/O. */
import fs from 'node:fs';
import { parentPort } from 'node:worker_threads';

const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW || 0);
const timers = new Map();

function refresh(file, token) {
  let fd;
  try {
    fd = fs.openSync(file, flags);
    if (!fs.fstatSync(fd).isFile()) return;
    if (JSON.parse(fs.readFileSync(fd, 'utf8')).token !== token) return;
    const now = Date.now() / 1000;
    // Use the verified inode even if the owner releases and someone else
    // creates a lock at the same path during this heartbeat.
    fs.futimesSync(fd, now, now);
  } catch { /* The owner may have released the lock, or the filesystem is unavailable. */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

parentPort.on('message', ({ file, token, interval }) => {
  if (!file) {
    clearInterval(timers.get(token));
    timers.delete(token);
  } else {
    timers.set(token, setInterval(() => refresh(file, token), interval));
  }
});
