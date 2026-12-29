import { useEffect, useState } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowRight,
  Eye,
  EyeOff,
  KeyRound,
  Mail,
  ShieldCheck,
  TrainFront,
} from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { Button, ErrorNotice } from '../components/UI';
import GoogleSignIn from '../components/GoogleSignIn';
import DestinationArt from '../components/DestinationArt';
import { safeReturnPath } from '../lib/format';

// The page for login, signup and admin signup.
export default function Auth({ signup = false, adminSignup = false }) {
  const { user, login, setUser } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = adminSignup ? '/admin/login' : safeReturnPath(params.get('next'));
  const loginPath = adminSignup ? '/admin/login' : `/login?next=${encodeURIComponent(next)}`;
  const signupPath = adminSignup ? '/admin/signup' : `/signup?next=${encodeURIComponent(next)}`;

  const [form, setForm] = useState({
    firstName: '',
    lastName: '',
    email: '',
    password: '',
    otp: '',
    inviteCode: '',
  });

  const [step, setStep] = useState('details');
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [cooldown, setCooldown] = useState(0);
  // Counts down until another code can be sent.
  useEffect(() => {
    if (!cooldown) return;
    const timer = setTimeout(() => setCooldown((value) => value - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);
  if (user) return <Navigate to={next} replace />;

  // Updates the field the user is typing in.
  const change = (event) =>
    setForm((value) => ({ ...value, [event.target.name]: event.target.value }));

  // Emails a code and starts the 60-second wait before another can be sent.
  async function sendCode() {
    setBusy(true);
    setError('');
    try {
      await api(adminSignup ? '/auth/admin/signup/otp' : '/auth/signup/otp', {
        method: 'POST',
        body: { email: form.email, ...(adminSignup ? { inviteCode: form.inviteCode } : {}) },
        refresh: false,
      });
      setStep('verify');
      setCooldown(60);
    } catch (e) {
      setError(e.message);
      if (e.retryAfter) setCooldown(e.retryAfter);
    } finally {
      setBusy(false);
    }
  }

  // Signup first sends a code, then creates the account and signs in. Login signs in directly.
  async function submit(event) {
    event.preventDefault();
    if (signup && step === 'details') return sendCode();
    setBusy(true);
    setError('');
    try {
      if (signup) {
        const { inviteCode, ...account } = form;
        await api(adminSignup ? '/auth/admin/signup' : '/auth/signup', {
          method: 'POST',
          body: { ...account, ...(adminSignup ? { inviteCode } : {}) },
          refresh: false,
        });
        setStep('created');
        if (adminSignup) {
          setForm((value) => ({ ...value, password: '', inviteCode: '', otp: '' }));
          return;
        }
      }

      await login({ email: form.email, password: form.password });
      navigate(next, { replace: true });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-page container">
      <section className="auth-story">
        <div className="eyebrow">
          <ShieldCheck size={15} />{' '}
          {adminSignup ? 'IRCTC ADMIN ONBOARDING' : 'IRCTC DEMO e-TICKETING ACCOUNT'}
        </div>
        <h1>
          {adminSignup ? 'Railway Admin' : 'Fast, secure'}
          <br />
          {adminSignup ? 'team ' : 'rail '}
          <span className="serif-word">{adminSignup ? 'access.' : 'booking.'}</span>
        </h1>
        <p>
          Manage passengers, hold preferred berths,
          <br />
          and keep all your PNRs in one place.
        </p>
        <div className="auth-art">
          <DestinationArt city="jaipur" />
          <div className="auth-art-note">
            <TrainFront size={20} />
            <span>Indian Railways e-Ticketing · Demo Portal</span>
          </div>
        </div>
        <span className="auth-story-bottom">
          Verified OTP signup · Instant PNR · Safe demo payments
        </span>
      </section>
      <section className="auth-card">
        <Link className="back-link" to="/">
          <ArrowLeft size={16} /> Back to home
        </Link>
        <nav className="auth-entry-links" aria-label="Account access">
          <Link aria-current={!signup ? 'page' : undefined} to={loginPath}>
            Login
          </Link>
          <Link aria-current={signup ? 'page' : undefined} to={signupPath}>
            {adminSignup ? 'Admin signup' : 'Register'}
          </Link>
        </nav>
        <div className="auth-card-heading">
          <span className="eyebrow">
            {adminSignup
              ? 'ADMIN PORTAL'
              : signup
                ? 'NEW TRAVELLER ACCOUNT'
                : 'IRCTC ACCOUNT LOGIN'}
          </span>
          <h2>
            {step === 'verify'
              ? 'Verify your email.'
              : step === 'created'
                ? 'Account created.'
                : signup
                  ? adminSignup
                    ? 'Create admin account.'
                    : 'Create your account.'
                  : 'Welcome back.'}
          </h2>
          <p>
            {step === 'verify' ? (
              <>
                Enter the six-digit code sent to <strong>{form.email}</strong>.
              </>
            ) : step === 'created' ? (
              adminSignup ? (
                'Your administrator account is ready. Continue to admin sign in.'
              ) : (
                'Your account is ready. Sign in to book train tickets.'
              )
            ) : signup ? (
              adminSignup ? (
                'Enter your details and the invite code from the project owner.'
              ) : (
                'Register with your email to book tickets and track PNRs.'
              )
            ) : (
              'Sign in to search trains, manage bookings, and view PNRs.'
            )}
          </p>
        </div>
        {step === 'details' && !adminSignup && (
          <>
            <GoogleSignIn
              onSuccess={(value) => {
                setUser(value);
                navigate(next, { replace: true });
              }}
            />
            <div className="auth-divider">
              <span />
              or continue with email
              <span />
            </div>
          </>
        )}
        <ErrorNotice>{error}</ErrorNotice>
        {step === 'created' ? (
          <Link className="button" to={loginPath}>
            {adminSignup ? 'Continue to admin sign in' : 'Continue to sign in'}{' '}
            <ArrowRight size={17} />
          </Link>
        ) : (
          <form onSubmit={submit} className="auth-form">
            {step === 'details' ? (
              <>
                {signup && (
                  <div className="form-row">
                    <label>
                      First name
                      <input
                        name="firstName"
                        autoComplete="given-name"
                        required
                        maxLength={100}
                        placeholder="Alex"
                        value={form.firstName}
                        onChange={change}
                      />
                    </label>
                    <label>
                      Last name
                      <input
                        name="lastName"
                        autoComplete="family-name"
                        required
                        maxLength={100}
                        placeholder="Kumar"
                        value={form.lastName}
                        onChange={change}
                      />
                    </label>
                  </div>
                )}
                {adminSignup && (
                  <label>
                    Admin invite code
                    <input
                      name="inviteCode"
                      type="password"
                      autoComplete="off"
                      required
                      minLength={32}
                      maxLength={256}
                      placeholder="Invite code from the project owner"
                      value={form.inviteCode}
                      onChange={change}
                    />
                  </label>
                )}
                <label>
                  Email address
                  <div className="input-icon">
                    <Mail size={17} />
                    <input
                      name="email"
                      type="email"
                      autoComplete="email"
                      required
                      maxLength={254}
                      placeholder="you@example.com"
                      value={form.email}
                      onChange={change}
                    />
                  </div>
                </label>
                <label>
                  Password
                  <div className="input-icon">
                    <KeyRound size={17} />
                    <input
                      name="password"
                      type={visible ? 'text' : 'password'}
                      autoComplete={signup ? 'new-password' : 'current-password'}
                      required
                      minLength={signup ? 15 : 1}
                      maxLength={128}
                      placeholder={signup ? 'At least 15 characters' : 'Your password'}
                      value={form.password}
                      onChange={change}
                    />
                    <button
                      className="password-toggle"
                      type="button"
                      aria-label={visible ? 'Hide password' : 'Show password'}
                      onClick={() => setVisible(!visible)}
                    >
                      {visible ? <EyeOff size={17} /> : <Eye size={17} />}
                    </button>
                  </div>
                </label>
                {signup ? (
                  <p className="small-muted">
                    Make it yours: choose a password with at least 15 characters.
                  </p>
                ) : (
                  <p className="forgot-link-row">
                    <Link to="/forgot-password" className="text-button">
                      Forgot password?
                    </Link>
                  </p>
                )}
              </>
            ) : (
              <>
                <label>
                  Verification code
                  <input
                    className="otp-input"
                    name="otp"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9]{6}"
                    maxLength={6}
                    autoFocus
                    required
                    placeholder="000000"
                    value={form.otp}
                    onChange={change}
                  />
                </label>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    setStep('details');
                    setError('');
                  }}
                >
                  Use a different email
                </button>
              </>
            )}
            <Button className="auth-submit" loading={busy}>
              {step === 'verify'
                ? adminSignup
                  ? 'Verify & create admin account'
                  : 'Verify & create account'
                : signup
                  ? adminSignup
                    ? 'Send admin verification code'
                    : 'Create your account'
                  : 'Sign in'}
              <ArrowRight size={17} />
            </Button>
            {step === 'verify' && (
              <p className="resend-code">
                Code not here yet?{' '}
                <button
                  type="button"
                  className="text-button"
                  disabled={busy || cooldown > 0}
                  onClick={sendCode}
                >
                  {cooldown ? `Resend in ${cooldown}s` : 'Resend code'}
                </button>
              </p>
            )}
          </form>
        )}
        <p className="auth-switch">
          {signup ? 'Already part of the journey?' : 'New around here?'}{' '}
          <Link to={signup ? loginPath : signupPath}>
            {signup ? 'Sign in' : 'Create an account'}
          </Link>
        </p>
        <div className="auth-security">
          <ShieldCheck size={15} /> Your account stays yours. Secure cookies, always.
        </div>
        <p className="auth-switch">
          Railway team? <Link to="/admin/login">Admin sign in</Link>
        </p>
      </section>
    </main>
  );
}
