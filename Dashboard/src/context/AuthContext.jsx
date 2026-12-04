import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { userService, authService } from '../services';
import { fbAdvancedMatching } from '../utils/fbAdvancedMatching';
import { loginUser, registerUser, getCurrentUser as getPublicCurrentUser, logout as publicLogout } from '../services/publicApi';
import { getAuthToken, setAuthToken, clearAuthToken, syncStoredAuthToken, isSessionRejected, resetAuthSessionCache } from '../utils/authToken';
import { 
  showLoginSuccessToast, 
  showLoginErrorToast, 
  showRegisterSuccessToast, 
  showRegisterErrorToast, 
  showLogoutSuccessToast 
} from '../utils/toast';

const AuthContext = globalThis.__AUTH_CONTEXT__ || (globalThis.__AUTH_CONTEXT__ = createContext(null));

// All non-consumer staff roles
export const STAFF_ROLES = ['admin', 'product_manager', 'order_manager', 'whatsapp_manager'];

// A user's effective role set = primary `role` ∪ additional `roles` (array).
// Everything that gates on role should use this so a multi-role user gets the
// union of their access.
export const getEffectiveRoles = (user) => {
  if (!user) return [];
  const set = new Set();
  if (user.role) set.add(user.role);
  if (Array.isArray(user.roles)) user.roles.forEach((r) => r && set.add(r));
  return [...set];
};

// Role display labels
export const ROLE_LABELS = {
  admin:             'Admin',
  product_manager:   'Product Manager',
  order_manager:     'Order Manager',
  whatsapp_manager:  'WhatsApp Manager',
  consumer:          'Consumer',
};

// Allowed views for each staff role. Both the page guard and navigation
// use canAccessView so they agree on which destinations are available.
export const ROLE_VIEWS = {
  admin: null, // null = all views (incl. admin-only ones like 'system-health')
  product_manager: [
    'main', 'products', 'categories', 'attributes', 'media-gallery',
    'slider', 'blogs',
    // Every SEO tab, store details included (the server only lets them
    // change the SEO_* settings, not the rest of the store settings).
    'seo', 'seo-health', 'seo-bulk', 'seo-pages', 'faqs', 'seo-global',
  ],
  order_manager: [
    'main', 'orders', 'ndr', 'returns', 'payments', 'reports', 'coupons',
    'reports-sales', 'reports-marketing', 'report-location', 'report-products', 'report-customers', 'report-inventory', 'report-coupons',
    'reviews', 'consumers', 'customer', 'loyalty',
  ],
  whatsapp_manager: [
    'main', 'whatsapp', 'whatsapp-chat',
  ],
};

function AuthProvider({ children }) {
    const [user, setUser] = useState(null);
    const identity = useRef(null);
    const setSessionUser = useCallback((next) => {
        const key = next ? JSON.stringify([next.id, getEffectiveRoles(next).sort()]) : null;
        if (identity.current !== null && identity.current !== key) resetAuthSessionCache();
        identity.current = key;
        setUser(next);
    }, []);
    const [loading, setLoading] = useState(true);
    const [authError, setAuthError] = useState(null);
    const apiCalledRef = useRef(false);
    const authEpochRef = useRef(0);

    // Meta Pixel — feed the signed-in user's data into Advanced Matching.
    useEffect(() => { fbAdvancedMatching(user); }, [user]);

    const checkAuth = useCallback(async () => {
        const epoch = ++authEpochRef.current;
        const token = getAuthToken();
        const current = () => authEpochRef.current === epoch && getAuthToken() === token;
        setLoading(true);
        setAuthError(null);
        try {
            if (!token) {
                setSessionUser(null);
                return;
            }

            // The staff session is verified by its own API. A failed check
            // keeps both the token and any already-loaded staff profile.
            const staffPage = /^\/(?:dashboard|login)(?:\/|$)/.test(window.location.pathname);
            const userData = await userService.getCurrentUser().catch((error) => {
                if (staffPage) throw error;
                return getPublicCurrentUser();
            });
            if (current()) setSessionUser(userData);
        } catch (error) {
            if (!current()) return;
            if (isSessionRejected(error)) {
                clearAuthToken();
                setSessionUser(null);
            } else {
                setAuthError('Could not verify your session. Check your connection and retry.');
            }
        } finally {
            if (authEpochRef.current === epoch) setLoading(false);
        }
    }, [setSessionUser]);

    useEffect(() => {
        if (apiCalledRef.current) return;
        apiCalledRef.current = true;
        checkAuth();
    }, [checkAuth]);

    // Re-check auth when token is set externally (e.g. after guest checkout auto-creates user)
    useEffect(() => {
        const handleStorage = (event) => {
            // Guest checkout also dispatches a generic storage event in this tab.
            if (event.key != null && event.key !== 'token') return;
            if (event.storageArea && event.storageArea !== window.localStorage) return;
            const previous = getAuthToken();
            const token = syncStoredAuthToken();
            if (token !== previous) setSessionUser(null);
            if (token !== previous || (token && !user)) checkAuth();
        };
        window.addEventListener('storage', handleStorage);
        return () => window.removeEventListener('storage', handleStorage);
    }, [user, checkAuth, setSessionUser]);

    const login = useCallback(async (credentials) => {
        ++authEpochRef.current;
        try {
            const response = await loginUser(credentials);
            if (response.user.role !== 'consumer' && response.user.role !== 'customer') {
                throw new Error('Only consumer accounts can log in here.');
            }
            setAuthToken(response.token);
            setSessionUser(response.user);
            setAuthError(null);
            setLoading(false);
            showLoginSuccessToast();
            return response;
        } catch (error) {
            setLoading(false);
            showLoginErrorToast(error.message);
            throw error;
        }
    }, [setSessionUser]);

    const adminLogin = useCallback(async (credentials) => {
        ++authEpochRef.current;
        try {
            const response = await authService.login(credentials);
            // Allow any staff role (primary role or any additional role)
            if (!getEffectiveRoles(response.user).some((r) => STAFF_ROLES.includes(r))) {
                throw new Error('Access denied. Staff accounts only.');
            }
            setAuthToken(response.token);
            setSessionUser(response.user);
            setAuthError(null);
            setLoading(false);
            showLoginSuccessToast();
            return response;
        } catch (error) {
            setLoading(false);
            showLoginErrorToast(error.message);
            throw error;
        }
    }, [setSessionUser]);

    const register = useCallback(async (userData) => {
        try {
            const response = await registerUser(userData);
            showRegisterSuccessToast();
            return response;
        } catch (error) {
            showRegisterErrorToast(error.message);
            throw error;
        }
    }, []);

    const logout = useCallback(async () => {
        ++authEpochRef.current;
        const request = publicLogout();
        clearAuthToken();
        setSessionUser(null);
        setLoading(false);
        setAuthError(null);
        try { await request; } catch { /* local sign-out already completed */ }
        showLogoutSuccessToast();
    }, [setSessionUser]);

    // Helper: can this user access a given view? Union of every effective role's
    // allowed views (admin ⇒ all).
    const canAccessView = useCallback((view) => {
        if (!user) return false;
        const roles = getEffectiveRoles(user);
        if (roles.includes('admin')) return true;
        return roles.some((r) => ROLE_VIEWS[r]?.includes(view));
    }, [user]);

    const roles = getEffectiveRoles(user);

    const value = {
        user,
        loading,
        authError,
        login,
        adminLogin,
        logout,
        register,
        checkAuth,
        canAccessView,
        isAuthenticated: !!user,
        isAdmin: roles.includes('admin'),
        isStaff: roles.some((r) => STAFF_ROLES.includes(r)),
        role: user?.role ?? null,
        roles,
        hasRole: (r) => roles.includes(r),
        hasAnyRole: (list) => roles.some((r) => list.includes(r)),
    };

    return (
        <AuthContext.Provider value={value}>
            {children}
        </AuthContext.Provider>
    );
}

function useAuth() {
    const context = useContext(AuthContext);
    if (!context) {
        throw new Error('useAuth must be used within an AuthProvider');
    }
    return context;
}

export { AuthProvider, useAuth };
