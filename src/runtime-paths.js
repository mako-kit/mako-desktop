'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

// dylib 的运行时定位：环境变量 → 打包资源目录 → 开发路径。
// 返回解析结果和全部尝试过的路径，供启动自检与 fatal 提示使用。

const LIBRARY_NAMES = Object.freeze({
  darwin: 'libmako_core.dylib',
  win32: 'mako_core.dll',
  linux: 'libmako_core.so',
});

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
    devRoots: resourcesPath ? [] : devRoots,
    exists,
  });
}

// 校验实际传给动态加载器的文件，源码版本来自同批交付清单。
function inspectCoreLibrary(libraryPath, {
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  resourcesPath = null,
} = {}) {
  const resolvedPath = fs.realpathSync(libraryPath);
  const library = fs.readFileSync(resolvedPath);
  const sha256 = createHash('sha256').update(library).digest('hex');
  const manifestPath = env.MAKO_CORE_MANIFEST
    ? path.resolve(env.MAKO_CORE_MANIFEST)
    : path.join(path.dirname(libraryPath), 'manifest.json');
  const info = { path: resolvedPath, sha256, sourceCommit: null, manifestPath: null };
  if (!resourcesPath && !env.MAKO_CORE_MANIFEST && !fs.existsSync(manifestPath)) {
    return info;
  }

  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const cpu = { arm64: 'aarch64', x64: 'x86_64' }[arch];
    const system = { darwin: 'apple-darwin', linux: 'unknown-linux-gnu', win32: 'pc-windows-msvc' }[platform];
    const matches = manifest.targets.filter((item) => item.target === `${cpu}-${system}`);
    const target = matches[0];
    if (matches.length !== 1 || path.posix.basename(target.library) !== libraryName(platform) ||
        target.bytes !== library.length || target.sha256 !== sha256 ||
        !/^[a-f0-9]{40}$/.test(manifest.production_source_commit ?? '')) {
      throw new Error('平台、源码提交、文件大小或 SHA-256 与制品不符');
    }
    return { ...info, sourceCommit: manifest.production_source_commit, manifestPath };
  } catch (err) {
    throw new Error(`Core 制品校验失败：${resolvedPath} (${sha256})，清单 ${manifestPath}：${err.message}`);
  }
}

module.exports = {
  defaultDevRoots,
  resolveCoreLibrary,
  inspectCoreLibrary,
};
