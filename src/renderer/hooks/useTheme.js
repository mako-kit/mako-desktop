import { useEffect, useState } from 'react';

const THEME_STORAGE_KEY = 'mako.theme';
const themeValues = new Set(['auto', 'light', 'dark']);
const lightSchemeQuery = '(prefers-color-scheme: light)';

export function readStoredTheme() {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return themeValues.has(stored) ? stored : 'auto';
  } catch (_err) {
    return 'auto';
  }
}

export function resolveTheme(preference, systemLight) {
  return preference === 'auto' ? (systemLight ? 'light' : 'dark') : preference;
}

export function bootstrapTheme() {
  const preference = readStoredTheme();
  const media = window.matchMedia(lightSchemeQuery);
  const resolved = resolveTheme(preference, media.matches);
  document.documentElement.dataset.theme = resolved;
  try {
    window.mako?.setWindowTheme(resolved);
  } catch (_err) {}
  return { preference, systemLight: media.matches };
}

export function useTheme(initialTheme) {
  const [preference, setPreferenceState] = useState(initialTheme.preference);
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

  function setPreference(next) {
    const value = themeValues.has(next) ? next : 'auto';
    setPreferenceState(value);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, value);
    } catch (_err) {}
  }

  return { preference, setPreference };
}
