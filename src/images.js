'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

// 图片附件的路径令牌：只有本进程选图框返回过的文件才能随消息提交。
// core 对宿主传入的图片路径不做 read_paths 检查（头文件："the host is responsible"），
// 所以 renderer 永远拿不到也传不进路径，只能传 token。

const IMAGE_EXTENSIONS = Object.freeze(['png', 'jpg', 'jpeg', 'gif', 'webp']);

const MIME_BY_EXTENSION = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
});

function mimeForPath(filePath) {
  const extension = path.extname(filePath).slice(1).toLowerCase();
  return MIME_BY_EXTENSION[extension] || '';
}

class ImageTokens {
  constructor({ randomId = () => crypto.randomUUID() } = {}) {
    this.randomId = randomId;
    this.entries = new Map();
  }

  register(filePath) {
    const token = this.randomId();
    this.entries.set(token, { path: filePath, mime: mimeForPath(filePath) });
    return { token, mime: this.entries.get(token).mime };
  }

  // 提交时一次性取出；任一 token 未知 → 整体拒绝，不发送部分图片。
  take(tokens) {
    if (tokens === undefined || tokens === null) {
      return [];
    }
    if (!Array.isArray(tokens)) {
      throw new Error('图片附件格式无效');
    }
    const images = tokens.map((token) => {
      const entry = typeof token === 'string' ? this.entries.get(token) : undefined;
      if (!entry) {
        throw new Error('图片附件无效或已过期，请重新选择');
      }
      return { kind: 'path', path: entry.path, mime: entry.mime };
    });
    for (const token of tokens) {
      this.entries.delete(token);
    }
    return images;
  }

  discard(token) {
    this.entries.delete(token);
  }
}

module.exports = {
  IMAGE_EXTENSIONS,
  ImageTokens,
  mimeForPath,
};
