import { useRef, useState } from 'react';
import { useRouter } from 'next/router';
import Link from 'next/link';
import { AuthCard } from '../components/application/auth/auth-card';
import ObzusLogo from '../components/common/ObzusLogo';
import { useAuth } from '../context/AuthContext';
import { unlockNotificationSound } from '../utils/notificationSound';

export default function AdminLogin() {
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const submitting = useRef(false);
  const router = useRouter();
  const { adminLogin } = useAuth();

  async function handleLogin(fields) {
    if (submitting.current) return;
    submitting.current = true;
    unlockNotificationSound();
    setError('');
    setLoading(true);
    try {
      await adminLogin({
        email: String(fields.get('email') ?? '').trim().toLowerCase(),
        password: String(fields.get('password') ?? ''),
      });
      await router.replace('/dashboard');
    } catch (err) {
      setError(err?.message || (typeof err === 'string' ? err : 'Unable to sign in right now.'));
    } finally {
      submitting.current = false;
      setLoading(false);
    }
  }

  return (
    <main className="boardui-signin">
      <AuthCard
        logo={<ObzusLogo className="boardui-signin-logo" height={28} />}
        title="Sign in to Obzus"
        description="Use your staff account to open the dashboard."
        centered
        providers={[]}
        hideRemember
        hideSwitch
        forgotPassword={<Link href="/auth/forgot-password" className="boardui-auth-link">Forgot password?</Link>}
        error={error}
        pending={loading}
        onSubmit={handleLogin}
      />
    </main>
  );
}
