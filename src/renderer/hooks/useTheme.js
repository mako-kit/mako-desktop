import { useEffect, useState } from 'react';

const THEME_STORAGE_KEY = 'mako.theme';
const ACCENT_STORAGE_KEY = 'mako.accent';
const themeValues = new Set(['auto', 'light', 'dark']);
const accentValues = new Set(['blue', 'teal', 'green', 'rose', 'orange']);
const lightSchemeQuery = '(prefers-color-scheme: light)';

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

export function readStoredAccent() {
  try {
    const stored = window.localStorage.getItem(ACCENT_STORAGE_KEY);
    if (stored === 'warm') return 'rose';
    return accentValues.has(stored) ? stored : 'orange';
  } catch (_err) {
    return 'orange';
  }
}

export function storeAccent(next) {
  const value = next === 'warm' ? 'rose' : accentValues.has(next) ? next : 'orange';
  try {
    window.localStorage.setItem(ACCENT_STORAGE_KEY, value);
  } catch (_err) {}
  return value;
}

export function resolveTheme(preference, systemLight) {
  return preference === 'auto' ? (systemLight ? 'light' : 'dark') : preference;
}

export function bootstrapTheme() {
  const preference = readStoredTheme();
  const accent = readStoredAccent();
  const media = window.matchMedia(lightSchemeQuery);
  const resolved = resolveTheme(preference, media.matches);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.accent = accent;
  try {
    window.mako?.setWindowTheme(resolved);
  } catch (_err) {}
  return { preference, accent, systemLight: media.matches };
}

export function useTheme(initialTheme) {
  const [preference, setPreferenceState] = useState(initialTheme.preference);
  const [accent, setAccentState] = useState(initialTheme.accent || 'orange');
  const [systemLight, setSystemLight] = useState(initialTheme.systemLight);
  const resolved = resolveTheme(preference, systemLight);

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
    const value = storeAccent(next);
    setAccentState(value);
  }

  return { preference, setPreference, accent, setAccent };
}
