import { Fragment, useEffect } from "react";
import { useRouter } from "next/router";
import { useAuth } from "../../context/AuthContext";
import { getAuthSessionVersion } from "../../utils/authToken";

// allowedRoles: array of roles that can access this route
// if omitted, any authenticated staff can access
export default function ProtectedRoute({ children, allowedRoles }) {
  const { user, isStaff, hasAnyRole, loading, authError, checkAuth } = useAuth();
  const router = useRouter();
  const allowed = isStaff && (!allowedRoles || hasAnyRole(allowedRoles));

  useEffect(() => {
    if (loading || authError || allowed) return;
    if (!user) {
      if (router.pathname !== "/login") router.replace("/login");
    } else {
      router.replace(isStaff ? "/dashboard" : "/");
    }
  }, [loading, authError, allowed, isStaff, user, router]);

  if (allowed) return <Fragment key={getAuthSessionVersion()}>{children}</Fragment>;
  if (loading) return <main role="status" aria-busy="true" className="ds-sr-only">Verifying staff access…</main>;
  if (authError) return (
    <main role="alert" style={{ padding: 32, maxWidth: 480, margin: '15vh auto', textAlign: 'center' }}>
      <p>{authError}</p>
      <button type="button" onClick={checkAuth} style={{ padding: '10px 20px', cursor: 'pointer' }}>Retry</button>
    </main>
  );
  return null;
}
