'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describeCapabilities, setCapabilityEnabled } = require('../src/capabilities');

test('the capability view lists configured servers with env names only', () => {
  const view = describeCapabilities(
    {
      image_support: true,
      mcp_servers: [
        { name: 'git', command: 'npx', args: ['-y', 'git'], env: ['GITHUB_TOKEN'], enabled: false },
        { name: 'fs', command: 'node' },
      ],
      skill_dir: '/skills/demo',
      skill_enabled: true,
      host_tools: {
        allowed_origins: ['https://example.com'],
        exec_allowlist: ['git'],
      },
    },
    { exists: (dir) => dir === '/skills/demo' },
  );
  assert.deepEqual(view, {
    imageSupport: true,
    hostTools: {
      files: true,
      allowedOrigins: ['https://example.com'],
      execAllowlist: ['git'],
    },
    mcpServers: [
      { name: 'git', command: 'npx', args: ['-y', 'git'], envNames: ['GITHUB_TOKEN'], effect: 'network', enabled: false },
      { name: 'fs', command: 'node', args: [], envNames: [], effect: 'network', enabled: true },
    ],
    skill: { dir: '/skills/demo', exists: true, enabled: true },
  });
  const empty = describeCapabilities({ mcp_servers: [] });
  assert.equal(empty.skill, null);
  assert.deepEqual(empty.hostTools, { files: true, allowedOrigins: [], execAllowlist: [] });
});

test('toggling rewrites only the target switch and keeps unknown fields', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mako-cap-'));
  const configPath = path.join(root, 'mako.config.json');
  const original = {
    model: 'm',
    custom_field: { keep: true },
    mcp_servers: [
      { name: 'git', command: 'npx', timeout_ms: 1000 },
      { name: 'fs', command: 'node' },
    ],
    skill_dir: '/skills/demo',
  };
  fs.writeFileSync(configPath, JSON.stringify(original));
  try {
    setCapabilityEnabled(configPath, { kind: 'mcp', name: 'git' }, false);
    setCapabilityEnabled(configPath, { kind: 'skill' }, false);
    let saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.deepEqual(saved.custom_field, { keep: true });
    assert.deepEqual(saved.mcp_servers[0], { name: 'git', command: 'npx', timeout_ms: 1000, enabled: false });
    assert.deepEqual(saved.mcp_servers[1], { name: 'fs', command: 'node' });
    assert.equal(saved.skill_enabled, false);

    setCapabilityEnabled(configPath, { kind: 'mcp', name: 'git' }, true);
    setCapabilityEnabled(configPath, { kind: 'skill' }, true);
    saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.deepEqual(saved, original);

    assert.throws(() => setCapabilityEnabled(configPath, { kind: 'mcp', name: 'nope' }, false), /没有名为 nope/);
    assert.throws(() => setCapabilityEnabled(configPath, { kind: 'mcp', name: 'git' }, 'off'), /boolean/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
