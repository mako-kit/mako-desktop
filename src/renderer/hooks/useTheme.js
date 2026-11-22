import { useEffect, useState } from 'react';

const THEME_STORAGE_KEY = 'mako.theme';
const LEGACY_ACCENT_STORAGE_KEY = 'mako.accent';
const ACCENT_STORAGE_KEYS = Object.freeze({
  light: 'mako.accent.light',
  dark: 'mako.accent.dark',
});
const DEFAULT_ACCENT = 'laser';
const themeValues = new Set(['auto', 'light', 'dark']);
const lightSchemeQuery = '(prefers-color-scheme: light)';

export const ACCENT_OPTIONS = Object.freeze([
  { value: 'laser', label: '蓝紫激光渐变 · 默认' },
  { value: 'gradient', label: '蓝紫红激光渐变' },
  { value: 'lavender', label: '柔紫' },
  { value: 'tiffany', label: '蒂芙尼蓝' },
  { value: 'orange', label: '亮暖橙' },
  { value: 'apricot', label: '透亮杏橙' },
  { value: 'yellow', label: '琥珀黄' },
  { value: 'cabernet', label: '赤霞珠红' },
  { value: 'glacier', label: '冰川蓝 · V1' },
  { value: 'blue', label: '清蓝' },
  { value: 'teal', label: '湖青' },
  { value: 'green', label: '松绿' },
  { value: 'coral', label: '莓红' },
]);

const accentValues = new Set(ACCENT_OPTIONS.map((option) => option.value));
const legacyAccentAliases = Object.freeze({
  rose: 'coral',
  warm: 'coral',
  pine: 'green',
});

function normalizeAccent(value) {
  const normalized = legacyAccentAliases[value] || value;
  return accentValues.has(normalized) ? normalized : null;
}

function persistMigratedAccent(mode, value) {
  try {
    window.localStorage.setItem(ACCENT_STORAGE_KEYS[mode], value);
  } catch (_err) {}
}

export function readStoredTheme() {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return themeValues.has(stored) ? stored : 'auto';
  } catch (_err) {
    return 'auto';
  }
}

export function storeTheme(next) {
  const value = themeValues.has(next) ? next : 'auto';
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, value);
  } catch (_err) {}
  return value;
}

export function readStoredAccents() {
  try {
    const legacyStored = window.localStorage.getItem(LEGACY_ACCENT_STORAGE_KEY);
    const legacyAccent = legacyStored === null ? null : normalizeAccent(legacyStored);
    const colors = {};

    for (const mode of ['light', 'dark']) {
      const stored = window.localStorage.getItem(ACCENT_STORAGE_KEYS[mode]);
      const storedAccent = stored === null ? null : normalizeAccent(stored);
      const value = storedAccent || legacyAccent || DEFAULT_ACCENT;
      colors[mode] = value;

      // Only materialize a migration when a real legacy preference exists.
      if (storedAccent === null && legacyAccent !== null) {
        persistMigratedAccent(mode, legacyAccent);
      } else if (stored !== null && storedAccent !== null && stored !== storedAccent) {
        persistMigratedAccent(mode, storedAccent);
      }
    }
    return colors;
  } catch (_err) {
    return { light: DEFAULT_ACCENT, dark: DEFAULT_ACCENT };
  }
}

export function readStoredAccent(mode = 'light') {
  const colors = readStoredAccents();
  return colors[mode] || DEFAULT_ACCENT;
}

export function storeAccent(next, mode = 'light') {
  const value = normalizeAccent(next) || DEFAULT_ACCENT;
  const storageMode = mode === 'dark' ? 'dark' : 'light';
  try {
    window.localStorage.setItem(ACCENT_STORAGE_KEYS[storageMode], value);
  } catch (_err) {}
  return value;
}

export function resolveTheme(preference, systemLight) {
  return preference === 'auto' ? (systemLight ? 'light' : 'dark') : preference;
}

export function resolveAccent(accents, preference, systemLight) {
  return accents[resolveTheme(preference, systemLight)] || DEFAULT_ACCENT;
}

export function bootstrapTheme() {
  const preference = readStoredTheme();
  const accents = readStoredAccents();
  const media = window.matchMedia(lightSchemeQuery);
  const resolved = resolveTheme(preference, media.matches);
  const accent = resolveAccent(accents, preference, media.matches);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.accent = accent;
  try {
    window.mako?.setWindowTheme(resolved);
  } catch (_err) {}
  return { preference, accents, accent, systemLight: media.matches };
}

export function useTheme(initialTheme) {
  const initialAccent = initialTheme.accent || DEFAULT_ACCENT;
  const [preference, setPreferenceState] = useState(initialTheme.preference);
  const [accents, setAccents] = useState(initialTheme.accents || {
    light: initialAccent,
    dark: initialAccent,
  });
  const [systemLight, setSystemLight] = useState(initialTheme.systemLight);
  const resolved = resolveTheme(preference, systemLight);
  const accent = resolveAccent(accents, preference, systemLight);

  useEffect(() => {
    const media = window.matchMedia(lightSchemeQuery);
    const onChange = (event) => setSystemLight(event.matches);
    setSystemLight(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = resolved;
    try {
      window.mako?.setWindowTheme(resolved);
    } catch (_err) {}
  }, [resolved]);

  useEffect(() => {
    document.documentElement.dataset.accent = accent;
  }, [accent]);

  function setPreference(next) {
    const value = storeTheme(next);
    setPreferenceState(value);
  }

  function setAccent(next) {
    const value = storeAccent(next, resolved);
    setAccents((current) => ({ ...current, [resolved]: value }));
  }

  return { preference, setPreference, accent, setAccent };
}
