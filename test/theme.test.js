'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const themeModule = import(pathToFileURL(
  path.join(root, 'src', 'renderer', 'hooks', 'useTheme.js'),
).href);

function browserFixture(entries = {}, systemLight = false, options = {}) {
  const values = new Map(Object.entries(entries));
  const appliedWindowThemes = [];
  globalThis.window = {
    localStorage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        if (options.setThrows) throw new Error('storage is read-only');
        values.set(key, value);
      },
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

test('no stored color defaults both appearance modes to laser without inventing a migration', async () => {
  const theme = await themeModule;
  const fixture = browserFixture();

  assert.deepEqual(theme.readStoredAccents(), { light: 'laser', dark: 'laser' });
  assert.equal(fixture.values.has('mako.accent.light'), false);
  assert.equal(fixture.values.has('mako.accent.dark'), false);
});

test('light and dark accent preferences persist and restore independently', async () => {
  const theme = await themeModule;
  const fixture = browserFixture();

  assert.equal(theme.storeTheme('light'), 'light');
  assert.equal(theme.storeAccent('blue', 'light'), 'blue');
  assert.equal(theme.storeAccent('cabernet', 'dark'), 'cabernet');
  assert.equal(theme.readStoredTheme(), 'light');
  assert.deepEqual(theme.readStoredAccents(), { light: 'blue', dark: 'cabernet' });
  assert.equal(fixture.values.get('mako.accent.light'), 'blue');
  assert.equal(fixture.values.get('mako.accent.dark'), 'cabernet');

  assert.equal(theme.storeTheme('invalid'), 'auto');
  assert.equal(theme.storeAccent('invalid', 'light'), 'laser');
});

test('valid mode-specific choices take priority over the legacy single accent', async () => {
  const theme = await themeModule;
  browserFixture({
    'mako.accent': 'orange',
    'mako.accent.light': 'teal',
    'mako.accent.dark': 'yellow',
  });

  assert.deepEqual(theme.readStoredAccents(), { light: 'teal', dark: 'yellow' });
});

test('a stored Tiffany preference remains selected after the default changes', async () => {
  const theme = await themeModule;
  browserFixture({
    'mako.accent.light': 'tiffany',
    'mako.accent.dark': 'tiffany',
  });

  assert.deepEqual(theme.readStoredAccents(), { light: 'tiffany', dark: 'tiffany' });
});

test('app and system mode changes restore the color selected for that mode', async () => {
  const theme = await themeModule;
  const accents = { light: 'apricot', dark: 'glacier' };

  assert.equal(theme.resolveAccent(accents, 'light', false), 'apricot');
  assert.equal(theme.resolveAccent(accents, 'dark', true), 'glacier');
  assert.equal(theme.resolveAccent(accents, 'auto', true), 'apricot');
  assert.equal(theme.resolveAccent(accents, 'auto', false), 'glacier');
});

test('a real legacy accent migrates to both modes and preserves stored orange', async () => {
  const theme = await themeModule;
  const fixture = browserFixture({ 'mako.accent': 'orange' });

  assert.deepEqual(theme.readStoredAccents(), { light: 'orange', dark: 'orange' });
  assert.equal(fixture.values.get('mako.accent.light'), 'orange');
  assert.equal(fixture.values.get('mako.accent.dark'), 'orange');
});

test('legacy rose and warm choices migrate to coral', async () => {
  const theme = await themeModule;

  for (const legacy of ['rose', 'warm']) {
    const fixture = browserFixture({ 'mako.accent': legacy });
    assert.deepEqual(theme.readStoredAccents(), { light: 'coral', dark: 'coral' });
    assert.equal(fixture.values.get('mako.accent.light'), 'coral');
    assert.equal(fixture.values.get('mako.accent.dark'), 'coral');
  }
});

test('readable preferences survive a failed migration write', async () => {
  const theme = await themeModule;
  browserFixture({ 'mako.accent': 'green' }, false, { setThrows: true });

  assert.deepEqual(theme.readStoredAccents(), { light: 'green', dark: 'green' });
});

test('bootstrap restores the resolved mode-specific accent before React renders', async () => {
  const theme = await themeModule;
  const fixture = browserFixture({
    'mako.theme': 'auto',
    'mako.accent.light': 'green',
    'mako.accent.dark': 'blue',
  }, true);

  const initial = theme.bootstrapTheme();
  assert.deepEqual(initial, {
    preference: 'auto',
    accents: { light: 'green', dark: 'blue' },
    accent: 'green',
    systemLight: true,
  });
  assert.equal(document.documentElement.dataset.theme, 'light');
  assert.equal(document.documentElement.dataset.accent, 'green');
  assert.deepEqual(fixture.appliedWindowThemes, ['light']);
});

test('the thirteen Cavo themes keep their fixed order and complete Light/Dark semantics', async () => {
  const theme = await themeModule;
  const expected = {
    laser: { light: ['#6c8cff', '#6c8cff', '#141827', '#4e57bd', '#eff0ff'], dark: ['#6c8cff', '#6c8cff', '#141827', '#9cafff', '#293249'] },
    gradient: { light: ['#6c8cff', '#6c8cff', '#141827', '#4e57bd', '#eff0ff'], dark: ['#6c8cff', '#6c8cff', '#141827', '#9cafff', '#293249'] },
    lavender: { light: ['#b18cff', '#b18cff', '#241735', '#7250b2', '#f3eefc'], dark: ['#b18cff', '#b18cff', '#241735', '#b18cff', '#322b43'] },
    tiffany: { light: ['#81d8d0', '#81d8d0', '#173f3c', '#146e69', '#e5f7f4'], dark: ['#81d8d0', '#81d8d0', '#173f3c', '#91e1d9', '#203e3c'] },
    orange: { light: ['#f28b61', '#f28b61', '#252a26', '#a8431b', '#fff0e8'], dark: ['#f28b61', '#f28b61', '#252a26', '#ffb58f', '#483126'] },
    apricot: { light: ['#f4a078', '#f4a078', '#252a26', '#994216', '#fff3e9'], dark: ['#f4a078', '#f4a078', '#252a26', '#ffd0b6', '#443129'] },
    yellow: { light: ['#e5be3a', '#e5be3a', '#252a26', '#786008', '#fbf3d8'], dark: ['#e5be3a', '#e5be3a', '#252a26', '#ebd16c', '#38321d'] },
    cabernet: { light: ['#75313e', '#7a3b42', '#ffffff', '#75313e', '#f6ecee'], dark: ['#e6abb6', '#d28d9a', '#2a171d', '#e6abb6', '#3e2b30'] },
    glacier: { light: ['#276678', '#4a9db0', '#04212a', '#276678', 'rgba(74,157,176,0.14)'], dark: ['#72d7ff', '#72d7ff', '#061016', '#72d7ff', 'rgba(114,215,255,0.14)'] },
    blue: { light: ['#3366ee', '#3366ee', '#ffffff', '#3366ee', '#edf2ff'], dark: ['#8baaff', '#3366ee', '#ffffff', '#8baaff', '#2a3758'] },
    teal: { light: ['#087e8b', '#087e8b', '#ffffff', '#087e8b', '#e7f4f5'], dark: ['#61c9d2', '#087e8b', '#ffffff', '#61c9d2', '#213f46'] },
    green: { light: ['#16784b', '#16784b', '#ffffff', '#16784b', '#eaf5ee'], dark: ['#72cda1', '#16784b', '#ffffff', '#72cda1', '#263e32'] },
    coral: { light: ['#c44458', '#c44458', '#ffffff', '#c44458', '#fceef1'], dark: ['#ff95a6', '#c44458', '#ffffff', '#ff95a6', '#492e38'] },
  };
  assert.deepEqual(
    theme.ACCENT_OPTIONS.map((option) => option.value),
    ['laser', 'gradient', 'lavender', 'tiffany', 'orange', 'apricot', 'yellow', 'cabernet', 'glacier', 'blue', 'teal', 'green', 'coral'],
  );

  const styles = fs.readFileSync(path.join(root, 'src', 'renderer', 'styles.css'), 'utf8');
  for (const mode of ['light', 'dark']) {
    for (const option of theme.ACCENT_OPTIONS) {
      const selector = `[data-theme='${mode}'][data-accent='${option.value}']`;
      const start = styles.indexOf(selector);
      assert.notEqual(start, -1, selector);
      const rule = styles.slice(start, styles.indexOf('}', start)).replace(/\s+/g, '');
      const names = ['--brand', '--button-bg', '--button-foreground', '--accent', '--accent-soft'];
      for (const [index, token] of names.entries()) {
        assert.ok(rule.includes(`${token}:${expected[option.value][mode][index]}`), `${selector} ${token}`);
      }
    }
  }

  assert.match(styles, /\[data-accent\] \{ --button-fill: var\(--button-bg\); \}/);
  assert.match(styles, /\[data-accent='laser'\] \{ --button-fill: linear-gradient\(90deg, #6c8cff 0%, #b18cff 100%\); \}/);
  assert.match(styles, /\[data-accent='gradient'\] \{ --button-fill: linear-gradient\(90deg, #6c8cff 0%, #b18cff 55%, #fb7185 100%\); \}/);
  assert.match(styles, /\.button\.primary \{[\s\S]*?background: var\(--button-fill\);/);
  assert.match(styles, /\.loading-brand \{[\s\S]*?color: var\(--brand\);/);
});
