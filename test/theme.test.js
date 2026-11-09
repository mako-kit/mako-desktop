'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const themeModule = import(pathToFileURL(
  path.join(__dirname, '..', 'src', 'renderer', 'hooks', 'useTheme.js'),
).href);

function browserFixture(entries = {}, systemLight = false) {
  const values = new Map(Object.entries(entries));
  const appliedWindowThemes = [];
  globalThis.window = {
    localStorage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
    },
    matchMedia: () => ({ matches: systemLight }),
    mako: { setWindowTheme: (value) => appliedWindowThemes.push(value) },
  };
  globalThis.document = { documentElement: { dataset: {} } };
  return { values, appliedWindowThemes };
}

test.afterEach(() => {
  delete globalThis.window;
  delete globalThis.document;
});

test('appearance and accent preferences persist independently with safe fallbacks', async () => {
  const theme = await themeModule;
  const fixture = browserFixture();

  assert.equal(theme.storeTheme('light'), 'light');
  assert.equal(theme.storeAccent('blue'), 'blue');
  assert.equal(theme.readStoredTheme(), 'light');
  assert.equal(theme.readStoredAccent(), 'blue');
  assert.equal(fixture.values.get('mako.theme'), 'light');
  assert.equal(fixture.values.get('mako.accent'), 'blue');

  assert.equal(theme.storeTheme('invalid'), 'auto');
  assert.equal(theme.storeAccent('invalid'), 'orange');
  assert.equal(theme.readStoredTheme(), 'auto');
  assert.equal(theme.readStoredAccent(), 'orange');
});

test('the legacy warm choice keeps its warm-red meaning instead of being overwritten by the new default', async () => {
  const theme = await themeModule;
  browserFixture({ 'mako.accent': 'warm' });
  assert.equal(theme.readStoredAccent(), 'rose');
});

test('bootstrap restores the resolved surface and accent before React renders', async () => {
  const theme = await themeModule;
  const fixture = browserFixture({ 'mako.theme': 'auto', 'mako.accent': 'green' }, true);

  const initial = theme.bootstrapTheme();
  assert.deepEqual(initial, { preference: 'auto', accent: 'green', systemLight: true });
  assert.equal(document.documentElement.dataset.theme, 'light');
  assert.equal(document.documentElement.dataset.accent, 'green');
  assert.deepEqual(fixture.appliedWindowThemes, ['light']);
});

test('every accent keeps readable contrast against its theme surface', () => {
  function luminance(hex) {
    const channels = hex.slice(1).match(/../g).map((part) => parseInt(part, 16) / 255);
    return channels
      .map((channel) => channel <= 0.04045
        ? channel / 12.92
        : ((channel + 0.055) / 1.055) ** 2.4)
      .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
  }
  function contrast(first, second) {
    const values = [luminance(first), luminance(second)].sort((a, b) => b - a);
    return (values[0] + 0.05) / (values[1] + 0.05);
  }
  const accents = [
    ['#b94f22', '#ffffff'],
    ['#c44458', '#ffffff'],
    ['#3366ee', '#ffffff'],
    ['#087e8b', '#ffffff'],
    ['#16784b', '#ffffff'],
    ['#f3a06d', '#15181d'],
    ['#f07b8b', '#15181d'],
    ['#7f9dff', '#15181d'],
    ['#61c9d2', '#15181d'],
    ['#65c995', '#15181d'],
  ];
  for (const [accent, surface] of accents) {
    assert.ok(contrast(accent, surface) >= 4.5, `${accent} on ${surface}`);
  }
});
