import { queryClient } from '../lib/queryClient';
import { dataCache } from './dataCache';

let sessionVersion = 0;

export function getAuthSessionVersion() {
  return sessionVersion;
}

export function resetAuthSessionCache() {
  sessionVersion += 1;
  queryClient.clear();
  dataCache.clearAll();
}

// Installed mobile browsers can deny persistent storage. Keep the session in
// sessionStorage in that case, and in memory for the current tab as a last resort.
let memoryToken = null;

function read(storage) {
  try { return storage?.getItem('token') || null; } catch { return null; }
}

export function getAuthToken() {
  if (memoryToken) return memoryToken;
  if (typeof window === 'undefined') return null;
  let persistent = null;
  let temporary = null;
  try { persistent = read(window.localStorage); } catch { /* storage blocked */ }
  try { temporary = read(window.sessionStorage); } catch { /* storage blocked */ }
  return temporary || persistent;
}

export function setAuthToken(token) {
  if (token !== getAuthToken()) resetAuthSessionCache();
  memoryToken = token;
  if (typeof window === 'undefined') return;
  try { window.localStorage.setItem('token', token); } catch { /* private browsing */ }
  try { window.sessionStorage.setItem('token', token); } catch { /* storage blocked */ }
}

export function clearAuthToken() {
  resetAuthSessionCache();
  memoryToken = null;
  if (typeof window === 'undefined') return;
  try { window.localStorage.removeItem('token'); } catch { /* storage blocked */ }
  try { window.sessionStorage.removeItem('token'); } catch { /* storage blocked */ }
}

// Apply changes made by another tab without writing the token back to it.
export function syncStoredAuthToken() {
  if (typeof window === 'undefined') return memoryToken;
  try {
    const token = window.localStorage.getItem('token');
    if (token !== getAuthToken()) resetAuthSessionCache();
    memoryToken = token;
  } catch {
    return getAuthToken();
  }
  try {
    if (memoryToken) window.sessionStorage.setItem('token', memoryToken);
    else window.sessionStorage.removeItem('token');
  } catch { /* storage blocked */ }
  return memoryToken;
}

const definitiveSessionErrors = new Set(['TOKEN_EXPIRED', 'TOKEN_REVOKED', 'INVALID_TOKEN', 'USER_NOT_FOUND']);

export function isSessionRejected(error) {
  const response = error?.response;
  return definitiveSessionErrors.has(response ? response.data?.code : error?.code)
    && (!response || response.status === 401);
}
