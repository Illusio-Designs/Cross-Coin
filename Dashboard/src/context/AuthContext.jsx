import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { userService, authService } from '../services';
import { fbAdvancedMatching } from '../utils/fbAdvancedMatching';
import { loginUser, registerUser, getCurrentUser as getPublicCurrentUser, logout as publicLogout } from '../services/publicApi';
import { getAuthToken, setAuthToken, clearAuthToken } from '../utils/authToken';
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

// Which views each role can open — kept identical to what the menu shows
// (components/Sidebar/menu.js), so a page that isn't in someone's menu can't be
// opened by typing its address either.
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
            if (token) {
                try {
                    const userData = await userService.getCurrentUser();
                    if (current()) setUser(userData);
                } catch {
                    // Staff dashboard sessions belong to the admin API. Trying
                    // the storefront API after an admin failure adds another
                    // full timeout to every hard refresh.
                    if (window.location.pathname.startsWith('/dashboard')) {
                        if (authEpochRef.current === epoch) {
                            if (getAuthToken() === token) setAuthError('Could not verify your session. Check your connection and retry.');
                            else setUser(null);
                        }
                        return;
                    }
                    try {
                        const userData = await getPublicCurrentUser();
                        if (current()) setUser(userData);
                    } catch {
                        if (current()) { clearAuthToken(); setUser(null); }
                    }
                }
            }
        } catch (error) {
            if (current()) setAuthError('Could not verify your session. Please retry.');
        } finally {
            if (authEpochRef.current === epoch) setLoading(false);
        }
    }, []);

    useEffect(() => {
        if (apiCalledRef.current) return;
        apiCalledRef.current = true;
        checkAuth();
    }, [checkAuth]);

    // Re-check auth when token is set externally (e.g. after guest checkout auto-creates user)
    useEffect(() => {
        const handleStorage = (event) => {
            if (event.key === 'token') {
                if (event.newValue) setAuthToken(event.newValue);
                else clearAuthToken();
            }
            const token = getAuthToken();
            if (token && !user) checkAuth();
            if (!token && user) { clearAuthToken(); setUser(null); }
        };
        window.addEventListener('storage', handleStorage);
        return () => window.removeEventListener('storage', handleStorage);
    }, [user, checkAuth]);

    const login = useCallback(async (credentials) => {
        ++authEpochRef.current;
        try {
            const response = await loginUser(credentials);
            if (response.user.role !== 'consumer' && response.user.role !== 'customer') {
                throw new Error('Only consumer accounts can log in here.');
            }
            setAuthToken(response.token);
            setUser(response.user);
            setAuthError(null);
            setLoading(false);
            showLoginSuccessToast();
            return response;
        } catch (error) {
            setLoading(false);
            showLoginErrorToast(error.message);
            throw error;
        }
    }, []);

    const adminLogin = useCallback(async (credentials) => {
        ++authEpochRef.current;
        try {
            const response = await authService.login(credentials);
            // Allow any staff role (primary role or any additional role)
            if (!getEffectiveRoles(response.user).some((r) => STAFF_ROLES.includes(r))) {
                throw new Error('Access denied. Staff accounts only.');
            }
            setAuthToken(response.token);
            setUser(response.user);
            setAuthError(null);
            setLoading(false);
            showLoginSuccessToast();
            return response;
        } catch (error) {
            setLoading(false);
            showLoginErrorToast(error.message);
            throw error;
        }
    }, []);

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
        try {
            await publicLogout();
        } catch (error) {
        } finally {
            clearAuthToken();
            setUser(null);
            setAuthError(null);
            showLogoutSuccessToast();
        }
    }, []);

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
