import { Link } from 'react-router-dom';
import { useState } from 'react';
import { ArrowRight, CheckCircle2, LogOut, ShieldCheck, Ticket, UserRound } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { Button, ErrorNotice } from '../components/UI';
import { dateLabel } from '../lib/format';
export default function Account() {
  const { user, logout } = useAuth();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  async function signOut() {
    setBusy(true);
    try {
      await logout();
      window.location.assign('/');
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="container page-main account-page">
      <div className="page-title">
        <span className="eyebrow">IRCTC ACCOUNT</span>
        <h1>
          Welcome, {user.firstName}
          <span className="brand-dot">.</span>
        </h1>
        <p>Manage your passenger profile, bookings, and support options.</p>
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
              <dt>Travelling with us since</dt>
              <dd>{dateLabel(user.createdAt, { year: 'numeric' })}</dd>
            </div>
            <div>
              <dt>Account type</dt>
              <dd>{user.role === 'ADMIN' ? 'Administrator' : 'Traveller'}</dd>
            </div>
          </dl>
          <ErrorNotice>{error}</ErrorNotice>
          <Button className="button-outline" loading={busy} onClick={signOut}>
            <LogOut size={17} />
            Sign out
          </Button>
        </section>
        <section className="account-links">
          <Link to="/journeys">
            <span className="panel-icon">
              <Ticket size={25} />
            </span>
            <div>
              <h2>All your journeys</h2>
              <p>Upcoming plans, tickets, and a few good memories.</p>
            </div>
            <ArrowRight size={21} />
          </Link>
          {user.role === 'ADMIN' && (
            <Link to="/admin">
              <span className="panel-icon">
                <ShieldCheck size={25} />
              </span>
              <div>
                <h2>Railway studio</h2>
                <p>Manage the catalogue and keep the journeys moving.</p>
              </div>
              <ArrowRight size={21} />
            </Link>
          )}
          <Link to="/help">
            <span className="panel-icon">
              <UserRound size={25} />
            </span>
            <div>
              <h2>A little help?</h2>
              <p>Answers to your booking and account questions.</p>
            </div>
            <ArrowRight size={21} />
          </Link>
        </section>
      </div>
    </main>
  );
}
