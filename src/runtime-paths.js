'use strict';

const fs = require('node:fs');
const path = require('node:path');

// dylib / worker 的运行时定位：环境变量 → 打包资源目录 → 开发路径。
// 返回解析结果和全部尝试过的路径，供启动自检与 fatal 提示使用。

const LIBRARY_NAMES = Object.freeze({
  darwin: 'libmako_core.dylib',
  win32: 'mako_core.dll',
  linux: 'libmako_core.so',
});

function workerName(platform) {
  return platform === 'win32' ? 'mako-worker.exe' : 'mako-worker';
}

function libraryName(platform) {
  const name = LIBRARY_NAMES[platform];
  if (!name) {
    throw new Error(`unsupported platform for libmako_core: ${platform}`);
  }
  return name;
}

// 打包后资源放在 process.resourcesPath/mako/；开发时在 mako-core/target/release/。
function defaultDevRoots({ cwd = process.cwd(), moduleDir = __dirname } = {}) {
  return [
    path.resolve(cwd, '..', 'mako-core', 'target', 'release'),
    path.resolve(moduleDir, '..', '..', 'mako-core', 'target', 'release'),
  ];
}

function resolveFrom({ envValue, fileName, resourcesPath, devRoots, exists }) {
  const tried = [];
  const candidates = [];
  if (envValue) {
    candidates.push(path.resolve(envValue));
  }
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'mako', fileName));
  }
  for (const root of devRoots) {
    candidates.push(path.join(root, fileName));
  }
  for (const candidate of candidates) {
    if (tried.includes(candidate)) {
      continue;
    }
    tried.push(candidate);
    if (exists(candidate)) {
      return { path: candidate, tried };
    }
  }
  return { path: null, tried };
}

function resolveCoreLibrary({
  env = process.env,
  platform = process.platform,
  resourcesPath = null,
  devRoots = defaultDevRoots(),
  exists = fs.existsSync,
} = {}) {
  return resolveFrom({
    envValue: env.MAKO_CORE_LIB,
    fileName: libraryName(platform),
    resourcesPath,
    devRoots,
    exists,
  });
}

function resolveWorker({
  env = process.env,
  platform = process.platform,
  resourcesPath = null,
  devRoots = defaultDevRoots(),
  exists = fs.existsSync,
} = {}) {
  return resolveFrom({
    envValue: env.MAKO_WORKER_PATH,
    fileName: workerName(platform),
    resourcesPath,
    devRoots,
    exists,
  });
}

// worker 缺失诊断：工具执行依赖 worker 子进程（dogfood B1），core 只在第一次工具调用时才报错。
function workerDiagnostic(worker) {
  if (worker.path) {
    return null;
  }
  return {
    code: 'worker-missing',
    level: 'warn',
    message: '未找到 mako-worker：需要沙箱执行的工具（如写文件、命令）会失败。请设置 MAKO_WORKER_PATH，或重新构建 mako-core。',
    tried: worker.tried,
  };
}

module.exports = {
  defaultDevRoots,
  workerDiagnostic,
  resolveCoreLibrary,
  resolveWorker,
};
