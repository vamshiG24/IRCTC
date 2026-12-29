import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Laptop,
  LogOut,
  Pencil,
  RefreshCw,
  ShieldCheck,
  Ticket,
  Trash2,
  UserRound,
  Users,
} from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { Button, ErrorNotice, Loading, Modal } from '../components/UI';
import { dateLabel } from '../lib/format';

// Shows how long a session has left.
function formatTtl(seconds) {
  if (!seconds || seconds <= 0) return 'Expiring soon';
  const days = Math.floor(seconds / 86400);
  if (days >= 1) return `${days}d remaining`;
  const hours = Math.floor(seconds / 3600);
  if (hours >= 1) return `${hours}h remaining`;
  return `${Math.max(1, Math.floor(seconds / 60))}m remaining`;
}

// The account page: profile, password, devices and account deletion.
export default function Account() {
  const { user, logout, setUser } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Profile edit state
  const [editing, setEditing] = useState(false);
  const [profile, setProfile] = useState({ firstName: user.firstName, lastName: user.lastName });
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileError, setProfileError] = useState('');
  const [profileNotice, setProfileNotice] = useState('');

  // Change password state
  const [passwords, setPasswords] = useState({
    currentPassword: '',
    newPassword: '',
    confirmPassword: '',
  });

  const [showPwd, setShowPwd] = useState(false);
  const [pwdBusy, setPwdBusy] = useState(false);
  const [pwdError, setPwdError] = useState('');
  const [pwdNotice, setPwdNotice] = useState('');

  // Sessions state
  const [sessions, setSessions] = useState(null);
  const [sessionsError, setSessionsError] = useState('');
  const [sessionBusyId, setSessionBusyId] = useState('');
  const [confirmLogoutAll, setConfirmLogoutAll] = useState(false);
  const [logoutAllBusy, setLogoutAllBusy] = useState(false);

  // Delete account modal state
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [googleDelete, setGoogleDelete] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [confirmText, setConfirmText] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  // Keeps the form in step when the saved profile changes.
  useEffect(() => {
    setProfile({ firstName: user.firstName, lastName: user.lastName });
  }, [user.firstName, user.lastName]);

  // Loads the devices on which the user is signed in.
  const loadSessions = useCallback(async () => {
    setSessionsError('');
    try {
      const result = await api('/users/me/sessions');
      setSessions(result.sessions || []);
    } catch (e) {
      setSessionsError(e.message);
    }
  }, []);

  // Loads the device list when the page opens.
  useEffect(() => {
    loadSessions();
  }, [loadSessions]);

  // Signs out on this device.
  async function signOut() {
    setBusy(true);
    setError('');
    try {
      await logout();
      window.location.assign('/');
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  // Saves the new name.
  async function saveProfile(event) {
    event.preventDefault();
    setProfileBusy(true);
    setProfileError('');
    setProfileNotice('');
    try {
      const result = await api('/users/me', {
        method: 'PATCH',
        body: { firstName: profile.firstName.trim(), lastName: profile.lastName.trim() },
      });

      setUser(result.user);
      setEditing(false);
      setProfileNotice('Your profile has been updated.');
    } catch (e) {
      setProfileError(e.message);
    } finally {
      setProfileBusy(false);
    }
  }

  // Changes the password.
  async function submitPassword(event) {
    event.preventDefault();
    setPwdError('');
    setPwdNotice('');
    if (passwords.newPassword !== passwords.confirmPassword) {
      setPwdError('New password and confirmation do not match.');
      return;
    }

    setPwdBusy(true);
    try {
      await api('/users/me/password', {
        method: 'POST',
        body: { currentPassword: passwords.currentPassword, newPassword: passwords.newPassword },
      });
      setPasswords({ currentPassword: '', newPassword: '', confirmPassword: '' });
      setPwdNotice('Password updated. All other devices have been signed out.');
      await loadSessions();
    } catch (e) {
      setPwdError(e.message);
    } finally {
      setPwdBusy(false);
    }
  }

  // Signs out one device. If it is this one, the user goes to the login page.
  async function revokeSession(sessionId, isCurrent) {
    setSessionBusyId(sessionId);
    setSessionsError('');
    try {
      await api(`/users/me/sessions/${sessionId}`, { method: 'DELETE' });
      if (isCurrent) {
        setUser(null);
        window.location.assign('/login');
        return;
      }

      await loadSessions();
    } catch (e) {
      setSessionsError(e.message);
    } finally {
      setSessionBusyId('');
    }
  }

  // Signs out every device.
  async function signOutAll() {
    setLogoutAllBusy(true);
    setSessionsError('');
    try {
      await api('/users/me/logout-all', { method: 'POST' });
      setUser(null);
      window.location.assign('/');
    } catch (e) {
      setSessionsError(e.message);
      setConfirmLogoutAll(false);
    } finally {
      setLogoutAllBusy(false);
    }
  }

  // Deletes the account. Google users type a confirmation, because they have no password.
  async function confirmDelete(event) {
    event.preventDefault();
    setDeleteBusy(true);
    setDeleteError('');
    try {
      await api('/users/me', {
        method: 'DELETE',
        body: googleDelete ? { confirmText: confirmText.trim() } : { password: deletePassword },
      });
      window.google?.accounts?.id?.disableAutoSelect();
      setUser(null);
      window.location.assign('/');
    } catch (e) {
      setDeleteError(e.message);
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <main className="container page-main account-page">
      <div className="page-title">
        <span className="eyebrow">YOUR ACCOUNT</span>
        <h1>
          Hello, {user.firstName}
          <span className="brand-dot">.</span>
        </h1>
        <p>Manage your profile, password, active devices, and account settings.</p>
      </div>

      <div className="account-layout">
        <section className="panel profile-card">
          <div className="profile-avatar">
            {user.firstName.charAt(0)}
            {user.lastName.charAt(0)}
          </div>
          <h2>
            {user.firstName} {user.lastName}
          </h2>
          <span className="subtle-tag">
            <CheckCircle2 size={13} />
            Verified traveller
          </span>
          <dl>
            <div>
              <dt>Email address</dt>
              <dd>{user.email}</dd>
            </div>
            <div>
              <dt>Member since</dt>
              <dd>{dateLabel(user.createdAt, { year: 'numeric' })}</dd>
            </div>
            <div>
              <dt>Account type</dt>
              <dd>{user.role === 'ADMIN' ? 'Administrator' : 'Traveller'}</dd>
            </div>
          </dl>
          <ErrorNotice>{error}</ErrorNotice>
          <div className="account-profile-actions">
            <Button
              type="button"
              className="button-outline"
              onClick={() => {
                setEditing((v) => !v);
                setProfileError('');
                setProfileNotice('');
                setProfile({ firstName: user.firstName, lastName: user.lastName });
              }}
            >
              <Pencil size={15} />
              {editing ? 'Cancel edit' : 'Edit profile'}
            </Button>
            <Button className="button-outline" loading={busy} onClick={signOut}>
              <LogOut size={16} />
              Sign out
            </Button>
          </div>
        </section>

        <div className="account-main-stack">
          <section className="panel account-section-card" aria-labelledby="profile-settings-title">
            <div className="account-section-header">
              <div>
                <h2 id="profile-settings-title">Profile details</h2>
                <p>Update the name shown on your account and bookings.</p>
              </div>
              {!editing && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    setEditing(true);
                    setProfileNotice('');
                  }}
                >
                  Edit
                </button>
              )}
            </div>
            {profileNotice && (
              <div className="notice success-notice" role="status">
                <CheckCircle2 size={18} />
                <span>{profileNotice}</span>
              </div>
            )}
            <ErrorNotice>{profileError}</ErrorNotice>
            {editing ? (
              <form className="account-form" onSubmit={saveProfile}>
                <div className="form-row">
                  <label>
                    First name
                    <input
                      name="firstName"
                      required
                      maxLength={100}
                      value={profile.firstName}
                      onChange={(e) => setProfile((p) => ({ ...p, firstName: e.target.value }))}
                    />
                  </label>
                  <label>
                    Last name
                    <input
                      name="lastName"
                      required
                      maxLength={100}
                      value={profile.lastName}
                      onChange={(e) => setProfile((p) => ({ ...p, lastName: e.target.value }))}
                    />
                  </label>
                </div>
                <div className="account-form-actions">
                  <Button loading={profileBusy}>Save changes</Button>
                  <Button
                    type="button"
                    className="button-outline"
                    disabled={profileBusy}
                    onClick={() => {
                      setEditing(false);
                      setProfileError('');
                      setProfile({ firstName: user.firstName, lastName: user.lastName });
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </form>
            ) : (
              <div className="account-inline-summary">
                <span>
                  <strong>Full name:</strong> {user.firstName} {user.lastName}
                </span>
                <span>
                  <strong>Email:</strong> {user.email}
                </span>
              </div>
            )}
          </section>

          <section className="panel account-section-card" aria-labelledby="password-settings-title">
            <div className="account-section-header">
              <div>
                <h2 id="password-settings-title">
                  <KeyRound size={18} /> Change password
                </h2>
                <p>Updating your password signs out all other active devices.</p>
              </div>
            </div>
            {pwdNotice && (
              <div className="notice success-notice" role="status">
                <CheckCircle2 size={18} />
                <span>{pwdNotice}</span>
              </div>
            )}
            <ErrorNotice>{pwdError}</ErrorNotice>
            <form className="account-form" onSubmit={submitPassword}>
              <label>
                Current password
                <div className="input-icon">
                  <KeyRound size={16} />
                  <input
                    type={showPwd ? 'text' : 'password'}
                    autoComplete="current-password"
                    required
                    maxLength={128}
                    value={passwords.currentPassword}
                    onChange={(e) =>
                      setPasswords((p) => ({ ...p, currentPassword: e.target.value }))
                    }
                  />
                  <button
                    type="button"
                    className="password-toggle"
                    aria-label={showPwd ? 'Hide passwords' : 'Show passwords'}
                    onClick={() => setShowPwd((v) => !v)}
                  >
                    {showPwd ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
              </label>
              <div className="form-row">
                <label>
                  New password
                  <input
                    type={showPwd ? 'text' : 'password'}
                    autoComplete="new-password"
                    required
                    minLength={15}
                    maxLength={128}
                    placeholder="At least 15 characters"
                    value={passwords.newPassword}
                    onChange={(e) => setPasswords((p) => ({ ...p, newPassword: e.target.value }))}
                  />
                </label>
                <label>
                  Confirm new password
                  <input
                    type={showPwd ? 'text' : 'password'}
                    autoComplete="new-password"
                    required
                    minLength={15}
                    maxLength={128}
                    placeholder="Repeat new password"
                    value={passwords.confirmPassword}
                    onChange={(e) =>
                      setPasswords((p) => ({ ...p, confirmPassword: e.target.value }))
                    }
                  />
                </label>
              </div>
              <div className="account-form-actions">
                <Button loading={pwdBusy}>Update password</Button>
              </div>
            </form>
          </section>

          <section className="panel account-section-card" aria-labelledby="sessions-title">
            <div className="account-section-header">
              <div>
                <h2 id="sessions-title">
                  <Laptop size={18} /> Active sessions
                </h2>
                <p>Review signed-in devices or sign out everywhere.</p>
              </div>
              <div className="account-header-buttons">
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Refresh sessions"
                  onClick={loadSessions}
                >
                  <RefreshCw size={15} />
                </button>
                <Button
                  type="button"
                  className="button-outline"
                  onClick={() => setConfirmLogoutAll(true)}
                >
                  <LogOut size={15} /> Log out all
                </Button>
              </div>
            </div>
            <ErrorNotice>{sessionsError}</ErrorNotice>
            {!sessions && !sessionsError && <Loading>Loading active sessions…</Loading>}
            {sessions && !sessions.length && (
              <p className="small-muted">No tracked active sessions found.</p>
            )}
            {sessions && !!sessions.length && (
              <ul className="session-list">
                {sessions.map((item) => (
                  <li key={item.id} className="session-row">
                    <div>
                      <strong>
                        Session {item.id.slice(0, 8)}…{' '}
                        {item.isCurrent && <span className="subtle-tag">Current device</span>}
                      </strong>
                      <small>{formatTtl(item.expiresInSeconds)}</small>
                    </div>
                    <Button
                      type="button"
                      className="button-outline"
                      loading={sessionBusyId === item.id}
                      onClick={() => revokeSession(item.id, item.isCurrent)}
                    >
                      {item.isCurrent ? 'Sign out' : 'Revoke'}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="account-links">
            <Link to="/journeys">
              <span className="panel-icon">
                <Ticket size={24} />
              </span>
              <div>
                <h2>All your journeys</h2>
                <p>Tickets, PNRs, payments, and cancellations.</p>
              </div>
              <ArrowRight size={20} />
            </Link>
            {user.role === 'ADMIN' && (
              <>
                <Link to="/admin">
                  <span className="panel-icon">
                    <ShieldCheck size={24} />
                  </span>
                  <div>
                    <h2>Railway studio</h2>
                    <p>Manage stations, trains, schedules, and fares.</p>
                  </div>
                  <ArrowRight size={20} />
                </Link>
                <Link to="/admin/users">
                  <span className="panel-icon">
                    <Users size={24} />
                  </span>
                  <div>
                    <h2>Manage users</h2>
                    <p>Search registered accounts and remove inactive users.</p>
                  </div>
                  <ArrowRight size={20} />
                </Link>
              </>
            )}
            <Link to="/help">
              <span className="panel-icon">
                <UserRound size={24} />
              </span>
              <div>
                <h2>Help &amp; FAQ</h2>
                <p>Answers to booking, payment, and account questions.</p>
              </div>
              <ArrowRight size={20} />
            </Link>
          </section>

          <section
            className="panel account-section-card account-danger-zone"
            aria-labelledby="danger-title"
          >
            <div className="account-section-header">
              <div>
                <h2 id="danger-title">
                  <Trash2 size={18} /> Delete account
                </h2>
                <p>
                  Permanently remove your profile, cancel your upcoming bookings and sign out all
                  devices. This cannot be undone.
                </p>
              </div>
              <Button
                type="button"
                className="button-danger"
                onClick={() => {
                  setDeleteOpen(true);
                  setDeleteError('');
                  setDeletePassword('');
                  setConfirmText('');
                }}
              >
                <Trash2 size={15} /> Delete account
              </Button>
            </div>
          </section>
        </div>
      </div>

      {confirmLogoutAll && (
        <Modal title="Log out from all devices?" onClose={() => setConfirmLogoutAll(false)}>
          <p>This will immediately invalidate every active session, including this browser.</p>
          <div className="account-form-actions">
            <Button className="button-danger" loading={logoutAllBusy} onClick={signOutAll}>
              Log out everywhere
            </Button>
            <Button
              type="button"
              className="button-outline"
              disabled={logoutAllBusy}
              onClick={() => setConfirmLogoutAll(false)}
            >
              Cancel
            </Button>
          </div>
        </Modal>
      )}

      {deleteOpen && (
        <Modal title="Delete your account" onClose={() => setDeleteOpen(false)}>
          <p>
            This permanently deletes your account (<strong>{user.email}</strong>) and signs you out
            everywhere. Upcoming bookings are cancelled and paid ones are refunded. You will not
            receive a cancellation email.
          </p>
          <label className="radio-row account-google-toggle">
            <input
              type="checkbox"
              checked={googleDelete}
              onChange={(e) => {
                setGoogleDelete(e.target.checked);
                setDeleteError('');
              }}
            />
            I sign in with Google (no password)
          </label>
          <ErrorNotice>{deleteError}</ErrorNotice>
          <form className="account-form" onSubmit={confirmDelete}>
            {googleDelete ? (
              <label>
                Type <strong>DELETE</strong> to confirm
                <input
                  required
                  autoComplete="off"
                  placeholder="DELETE"
                  value={confirmText}
                  onChange={(e) => setConfirmText(e.target.value)}
                />
              </label>
            ) : (
              <label>
                Enter your current password
                <input
                  type="password"
                  required
                  autoComplete="current-password"
                  maxLength={128}
                  value={deletePassword}
                  onChange={(e) => setDeletePassword(e.target.value)}
                />
              </label>
            )}
            <div className="account-form-actions">
              <Button className="button-danger" loading={deleteBusy}>
                Permanently delete
              </Button>
              <Button
                type="button"
                className="button-outline"
                disabled={deleteBusy}
                onClick={() => setDeleteOpen(false)}
              >
                Cancel
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </main>
  );
}
