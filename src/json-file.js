'use strict';

const fs = require('node:fs');
const path = require('node:path');

// 先写临时文件再 rename：进程中途退出也不会留下半截 JSON。
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, file);
}

module.exports = { writeJsonAtomic };
