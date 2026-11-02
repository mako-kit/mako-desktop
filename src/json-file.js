'use strict';

const fs = require('node:fs');
const path = require('node:path');

function fsyncDirectory(directory) {
  if (process.platform === 'win32') {
    return;
  }
  let fd;
  try {
    fd = fs.openSync(directory, 'r');
    fs.fsyncSync(fd);
  } catch (err) {
    // 某些文件系统不支持目录 fsync；数据文件本身已 fsync，不能因此破坏已成功的写入。
    if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'ENOSYS'].includes(err.code)) {
      throw err;
    }
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

// 先写唯一临时文件再 rename：进程中途退出也不会留下半截 JSON。
function writeJsonAtomic(file, value, { mode, fsync = false } = {}) {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', mode === undefined ? 0o666 : mode);
    if (mode !== undefined) {
      fs.fchmodSync(fd, mode);
    }
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    if (fsync) {
      fs.fsyncSync(fd);
    }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
    if (fsync) {
      fsyncDirectory(directory);
    }
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (_closeError) {}
    }
    try {
      fs.unlinkSync(temp);
    } catch (_cleanupError) {}
    throw err;
  }
}

module.exports = { writeJsonAtomic };
