import { createContext, useContext, useEffect, useState } from 'react';

const AdminThemeContext = createContext(null);
const STORAGE_KEY = 'obzus-theme';

function resolveTheme(mode) {
  if (mode !== 'auto') return mode;
  const hour = new Date(Date.now() + 19_800_000).getUTCHours();
  return hour >= 18 || hour < 6 ? 'dark' : 'light';
}

export function AdminThemeProvider({ active, children }) {
  const [themeMode, setThemeMode] = useState(null);
  const [theme, setTheme] = useState('light');

  useEffect(() => {
    if (!active) return;
    let saved;
    try { saved = localStorage.getItem(STORAGE_KEY); } catch {}
    const root = document.documentElement;
    root.dataset.boarduiAdmin = '';
    setThemeMode(saved === 'light' || saved === 'dark' ? saved : 'auto');
    return () => {
      delete root.dataset.boarduiAdmin;
      delete root.dataset.theme;
    };
  }, [active]);

  useEffect(() => {
    if (!active) return;
    if (!themeMode) return;
    const sync = () => {
      const next = resolveTheme(themeMode);
      document.documentElement.dataset.theme = next;
      setTheme(next);
    };
    sync();
    if (themeMode !== 'auto') return;
    const interval = window.setInterval(sync, 60_000);
    return () => window.clearInterval(interval);
  }, [active, themeMode]);

  const toggleTheme = () => {
    const next = themeMode === 'auto' ? 'light' : themeMode === 'light' ? 'dark' : 'auto';
    setThemeMode(next);
    try { localStorage.setItem(STORAGE_KEY, next); } catch {}
  };

  return (
    <AdminThemeContext.Provider value={{ theme, themeMode, toggleTheme }}>
      {children}
    </AdminThemeContext.Provider>
  );
}

export function useAdminTheme() {
  return useContext(AdminThemeContext);
}
