import { useState } from "react";
import Link from "next/link";
import { Button } from "../../components/base/buttons/button";
import { Input } from "../../components/base/input/input";
import ObzusLogo from "../../components/common/ObzusLogo";
import { forgotPassword } from "../../services/publicApi";
import { getErrorMessage } from "../../utils/apiResponseValidator";

// Same copy whether or not the email exists, so the form can't be used to
// probe which addresses have accounts.
const SENT_MESSAGE = "If that email is registered, a reset link is on its way.";

export default function ForgotPassword() {
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      await forgotPassword(email.trim());
      setSent(true);
    } catch (err) {
      const message = getErrorMessage(err);
      // The backend answers "User not found" for unknown emails — show the
      // neutral confirmation instead of revealing that.
      if (/user not found/i.test(message)) setSent(true);
      else setError(message === "Operation failed" ? "Could not send the reset link. Please try again." : message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="boardui-signin">
      <div className="boardui-reset-card">
        <ObzusLogo className="boardui-signin-logo" height={28} />
        <h1>Forgot password</h1>
        {sent ? (
          <p role="status">{SENT_MESSAGE}</p>
        ) : (
          <>
            <p>Enter your email to request a password reset link.</p>
            <form onSubmit={handleSubmit} aria-busy={loading}>
              <Input
                label="Email address"
                type="email"
                value={email}
                onChange={setEmail}
                autoComplete="email"
                isRequired
                isDisabled={loading}
              />
              {error && <p className="boardui-signin-alert" role="alert">{error}</p>}
              <Button type="submit" disabled={loading}>{loading ? "Sending…" : "Send reset link"}</Button>
            </form>
          </>
        )}
        <Link href="/login" className="boardui-auth-link">Back to sign-in</Link>
      </div>
    </main>
  );
}
