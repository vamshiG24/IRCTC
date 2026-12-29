import { useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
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
import { useAuth } from '../context/AuthContext';
import { Button, ErrorNotice, Loading } from '../components/UI';
import GoogleSignIn from '../components/GoogleSignIn';

// The admin login page. A normal user is told that the account has no admin access.
export default function AdminLogin() {
  const { user, loading, login, logout, setUser } = useAuth();
  const [form, setForm] = useState({ email: '', password: '' });
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Signs in.
  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await login(form);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  // Signs out so that another account can be used.
  async function switchAccount() {
    setBusy(true);
    setError('');
    try {
      await logout();
      setForm({ email: '', password: '' });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <main className="container page-main">
        <Loading>Checking your account…</Loading>
      </main>
    );
  }

  if (user?.role === 'ADMIN') return <Navigate to="/admin" replace />;

  return (
    <main className="auth-page admin-login-page container">
      <section className="admin-login-story" aria-labelledby="studio-title">
        <span className="eyebrow">
          <ShieldCheck size={16} /> IRCTC ADMIN PORTAL
        </span>
        <h1 id="studio-title">
          Railway
          <br />
          Control <em>Studio.</em>
        </h1>
        <p>Manage stations, routes, trains, schedules, coach layouts, and fares.</p>
        <div className="admin-login-track" aria-hidden="true">
          <span />
          <TrainFront size={56} strokeWidth={1.3} />
          <span />
        </div>
        <ul>
          <li>
            <strong>01</strong>
            <span>Connect stations & routes</span>
          </li>
          <li>
            <strong>02</strong>
            <span>Manage trains & schedules</span>
          </li>
          <li>
            <strong>03</strong>
            <span>Publish journeys & fares</span>
          </li>
        </ul>
        <small>RAILWAY STUDIO · IRCTC DEMO</small>
      </section>
      <section className="auth-card" aria-labelledby="admin-login-title">
        <Link className="back-link" to="/">
          <ArrowLeft size={16} /> Back to the website
        </Link>
        <div className="auth-card-heading">
          <span className="eyebrow">RAILWAY STUDIO</span>
          <h2 id="admin-login-title">Admin sign in.</h2>
          <p>Sign in with your administrator account to manage the railway.</p>
        </div>
        <ErrorNotice>{error}</ErrorNotice>
        {user ? (
          <div className="admin-login-restricted">
            <ShieldCheck size={28} />
            <h3>Administrator access required</h3>
            <p>
              You're signed in as <strong>{user.email}</strong>. This account doesn't have admin
              access. Ask the project owner to assign the admin role, or switch to an administrator
              account.
            </p>
            <Button loading={busy} onClick={switchAccount}>
              Sign out & switch account <ArrowRight size={17} />
            </Button>
            <Link className="text-link" to="/journeys">
              Continue as a traveller
            </Link>
          </div>
        ) : (
          <>
            <GoogleSignIn onSuccess={setUser} />
            <div className="auth-divider">
              <span />
              or continue with email
              <span />
            </div>
            <form className="auth-form" onSubmit={submit}>
              <label htmlFor="admin-email">Email address</label>
              <div className="input-icon">
                <Mail size={17} />
                <input
                  id="admin-email"
                  name="email"
                  type="email"
                  autoComplete="username"
                  required
                  maxLength={254}
                  placeholder="you@example.com"
                  value={form.email}
                  onChange={(e) => setForm({ ...form, email: e.target.value })}
                />
              </div>
              <label htmlFor="admin-password">Password</label>
              <div className="input-icon">
                <KeyRound size={17} />
                <input
                  id="admin-password"
                  name="password"
                  type={visible ? 'text' : 'password'}
                  autoComplete="current-password"
                  required
                  maxLength={128}
                  placeholder="Your password"
                  value={form.password}
                  onChange={(e) => setForm({ ...form, password: e.target.value })}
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
              <Button className="auth-submit" loading={busy}>
                Sign in to Studio <ArrowRight size={17} />
              </Button>
            </form>
          </>
        )}
        <p className="auth-switch">
          Booking a trip? <Link to={user ? '/journeys' : '/login'}>Traveller sign in</Link>
        </p>
        {!user && (
          <div className="admin-signup-note">
            <p>
              New admin? <Link to="/admin/signup">Create admin account</Link>
            </p>
            <small>
              Use your admin invite code and verify your email to create an administrator account.
            </small>
          </div>
        )}
        <div className="auth-security">
          <ShieldCheck size={15} /> Access is limited to approved administrators.
        </div>
      </section>
    </main>
  );
}
