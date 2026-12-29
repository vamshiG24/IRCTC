import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, ArrowRight, CheckCircle2, Eye, EyeOff, KeyRound, Mail } from 'lucide-react';
import { api } from '../lib/api';
import { Button, ErrorNotice } from '../components/UI';

// Resets a password in two steps: ask for a code, then choose a new password.
export default function ForgotPassword() {
  const [step, setStep] = useState('email');
  const [email, setEmail] = useState('');
  const [otp, setOtp] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [visible, setVisible] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Counts down until another code can be sent.
  useEffect(() => {
    if (!cooldown) return;
    const timer = setTimeout(() => setCooldown((v) => v - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  // Emails a code and starts the 60-second wait before another can be sent.
  async function sendCode() {
    setBusy(true);
    setError('');
    try {
      await api('/auth/password/reset/otp', {
        method: 'POST',
        body: { email },
        refresh: false,
      });
      setStep('reset');
      setCooldown(60);
    } catch (e) {
      setError(e.message);
      if (e.retryAfter) setCooldown(e.retryAfter);
    } finally {
      setBusy(false);
    }
  }

  // Sends the code first, then the new password.
  async function submit(event) {
    event.preventDefault();
    if (step === 'email') return sendCode();
    if (newPassword !== confirmPassword) {
      setError('New password and confirmation do not match.');
      return;
    }

    setBusy(true);
    setError('');
    try {
      await api('/auth/password/reset', {
        method: 'POST',
        body: { email, otp, newPassword },
        refresh: false,
      });
      setStep('done');
      setOtp('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="container page-main forgot-password-page">
      <section className="auth-card forgot-password-card">
        <Link className="back-link" to="/login">
          <ArrowLeft size={16} /> Back to sign in
        </Link>
        <div className="auth-card-heading">
          <span className="eyebrow">ACCOUNT RECOVERY</span>
          <h2>
            {step === 'done'
              ? 'Password updated.'
              : step === 'reset'
                ? 'Enter reset code.'
                : 'Reset your password.'}
          </h2>
          <p>
            {step === 'done'
              ? 'All previous sessions were signed out. Log in with your new password.'
              : step === 'reset'
                ? `If an account exists for ${email}, we queued a 6-digit verification code.`
                : 'Enter your registered email address to receive a 6-digit reset code.'}
          </p>
        </div>
        <ErrorNotice>{error}</ErrorNotice>
        {step === 'done' ? (
          <div className="notice success-notice" role="status">
            <CheckCircle2 size={19} />
            <span>Your password has been reset successfully.</span>
          </div>
        ) : null}
        {step === 'done' ? (
          <Link className="button auth-submit" to="/login">
            Continue to sign in <ArrowRight size={17} />
          </Link>
        ) : (
          <form className="auth-form" onSubmit={submit}>
            {step === 'email' ? (
              <label>
                Email address
                <div className="input-icon">
                  <Mail size={17} />
                  <input
                    type="email"
                    autoComplete="email"
                    required
                    maxLength={254}
                    placeholder="you@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </div>
              </label>
            ) : (
              <>
                <label>
                  6-digit reset code
                  <input
                    className="otp-input"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9]{6}"
                    maxLength={6}
                    required
                    autoFocus
                    placeholder="000000"
                    value={otp}
                    onChange={(e) => setOtp(e.target.value)}
                  />
                </label>
                <label>
                  New password
                  <div className="input-icon">
                    <KeyRound size={17} />
                    <input
                      type={visible ? 'text' : 'password'}
                      autoComplete="new-password"
                      required
                      minLength={15}
                      maxLength={128}
                      placeholder="At least 15 characters"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                    />
                    <button
                      type="button"
                      className="password-toggle"
                      aria-label={visible ? 'Hide password' : 'Show password'}
                      onClick={() => setVisible((v) => !v)}
                    >
                      {visible ? <EyeOff size={17} /> : <Eye size={17} />}
                    </button>
                  </div>
                </label>
                <label>
                  Confirm new password
                  <input
                    type={visible ? 'text' : 'password'}
                    autoComplete="new-password"
                    required
                    minLength={15}
                    maxLength={128}
                    placeholder="Repeat new password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                  />
                </label>
              </>
            )}
            <Button className="auth-submit" loading={busy}>
              {step === 'email' ? 'Send reset code' : 'Reset password'}
              <ArrowRight size={17} />
            </Button>
            {step === 'reset' && (
              <p className="resend-code">
                Code not arrived?{' '}
                <button
                  type="button"
                  className="text-button"
                  disabled={busy || cooldown > 0}
                  onClick={sendCode}
                >
                  {cooldown ? `Resend in ${cooldown}s` : 'Resend code'}
                </button>
                {' · '}
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    setStep('email');
                    setError('');
                  }}
                >
                  Change email
                </button>
              </p>
            )}
          </form>
        )}
      </section>
    </main>
  );
}
