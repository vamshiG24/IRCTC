import { Component, Suspense, lazy, useEffect, useState } from 'react';
import { Link, NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { ArrowRight, Heart, Leaf, Menu, MoveUpRight, TrainFront, X } from 'lucide-react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { Brand, Button, EmptyState, Loading } from './components/UI';
import Home from './pages/Home';

const Results = lazy(() => import('./pages/Results'));
const Auth = lazy(() => import('./pages/Auth'));
const Book = lazy(() => import('./pages/Book'));
const Journeys = lazy(() => import('./pages/Journeys'));
const BookingDetail = lazy(() => import('./pages/BookingDetail'));
const Account = lazy(() => import('./pages/Account'));
const Help = lazy(() => import('./pages/Help'));
const Admin = lazy(() => import('./pages/Admin'));
const AdminLogin = lazy(() => import('./pages/AdminLogin'));

function RequireUser({ children, admin = false }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading)
    return (
      <main className="container page-main">
        <Loading>Checking your seat on board…</Loading>
      </main>
    );
  if (!user)
    return (
      <Navigate
        to={`${admin ? '/admin/login' : '/login'}?next=${encodeURIComponent(location.pathname + location.search)}`}
        replace
      />
    );
  if (admin && user.role !== 'ADMIN')
    return (
      <main className="container page-main">
        <EmptyState
          title="This part is for the railway team"
          action={
            <Link className="button" to="/admin/login">
              Admin sign in
            </Link>
          }
        >
          Sign in with an administrator account to open Railway studio.
        </EmptyState>
      </main>
    );
  return children;
}

function Header() {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const location = useLocation();
  useEffect(() => setOpen(false), [location.pathname, location.search]);
  return (
    <>
      <div className="top-ribbon">
        <span>
          <Leaf size={12} /> A little less rush. A little more wonder.
        </span>
        <span>
          IRCTC DEMO <i /> MADE FOR THE JOURNEY
        </span>
      </div>
      <header className="site-header container">
        <Brand />
        <nav aria-label="Main navigation" className={open ? 'nav-open' : ''}>
          <NavLink to="/trains">Find a train</NavLink>
          <Link to="/#explore" onClick={() => setOpen(false)}>
            Explore India
          </Link>
          <NavLink to="/journeys">My journeys</NavLink>
          <NavLink to="/help">Need a hand?</NavLink>
          {user?.role === 'ADMIN' ? (
            <NavLink to="/admin" end>
              Studio
            </NavLink>
          ) : (
            <NavLink to="/admin/login">Admin login</NavLink>
          )}
          {!user && (
            <NavLink className="mobile-signup" to="/signup">
              Create account
            </NavLink>
          )}
        </nav>
        <div className="header-actions">
          {user ? (
            <Link className="account-pill" to="/account">
              <span>{user.firstName.charAt(0)}</span>
              <strong>Hi, {user.firstName}</strong>
              <MoveUpRight size={15} />
            </Link>
          ) : (
            <>
              <Link className="header-signup" to="/signup">
                Create account
              </Link>
              <Link className="button header-signin" to="/login">
                Sign in <ArrowRight size={16} />
              </Link>
            </>
          )}
          <button
            aria-label={open ? 'Close navigation' : 'Open navigation'}
            aria-expanded={open}
            className="icon-button mobile-menu"
            onClick={() => setOpen(!open)}
          >
            {open ? <X /> : <Menu />}
          </button>
        </div>
      </header>
    </>
  );
}

function Footer() {
  return (
    <footer className="site-footer">
      <div className="container footer-main">
        <div className="footer-brand">
          <Brand light />
          <p>
            For the places you’ll go.
            <br />
            And the stories you’ll bring back.
          </p>
          <span>
            <Leaf size={15} /> Enjoy the journey.
          </span>
        </div>
        <div className="footer-links">
          <div>
            <h3>Go somewhere</h3>
            <Link to="/trains">Find a train</Link>
            <Link to="/#explore">Explore India</Link>
            <Link to="/journeys">My journeys</Link>
          </div>
          <div>
            <h3>A little help</h3>
            <Link to="/help">How booking works</Link>
            <Link to="/help#faq">Questions & answers</Link>
            <Link to="/account">Your account</Link>
            <Link to="/signup">Create account</Link>
            <Link to="/admin/login">Admin login</Link>
          </div>
        </div>
        <div className="footer-note">
          <span className="footer-note-mark">↗</span>
          <p>
            There’s always
            <br />a new <em>somewhere.</em>
          </p>
          <Link to="/trains">
            Let’s find yours <ArrowRight size={16} />
          </Link>
        </div>
      </div>
      <div className="container footer-bottom">
        <span>© {new Date().getFullYear()} IRCTC Demo. An independent college project.</span>
        <span>Demo tickets & payments. Not affiliated with IRCTC or Indian Railways.</span>
        <span>
          Made with curiosity <Heart size={12} />
        </span>
      </div>
    </footer>
  );
}

function ScrollManager() {
  const location = useLocation();
  useEffect(() => {
    if (location.hash) {
      const timer = setTimeout(
        () =>
          document.getElementById(location.hash.slice(1))?.scrollIntoView({
            behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
              ? 'instant'
              : 'smooth',
          }),
        180,
      );
      return () => clearTimeout(timer);
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [location.pathname, location.hash]);
  return null;
}

class AppBoundary extends Component {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <main className="container page-main">
        <EmptyState
          title="A little bump in the journey"
          action={<Button onClick={() => window.location.reload()}>Reload the page</Button>}
        >
          Please reload and try again. Your saved bookings are still in My journeys.
        </EmptyState>
      </main>
    ) : (
      this.props.children
    );
  }
}

export default function App() {
  return (
    <AuthProvider>
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <ScrollManager />
      <Header />
      <div id="main-content" tabIndex={-1}>
        <AppBoundary>
          <Suspense
            fallback={
              <main className="container page-main">
                <Loading />
              </main>
            }
          >
            <Routes>
              <Route path="/" element={<Home />} />
              <Route path="/trains" element={<Results />} />
              <Route path="/login" element={<Auth key="login" />} />
              <Route path="/signup" element={<Auth key="signup" signup />} />
              <Route path="/admin/login" element={<AdminLogin />} />
              <Route
                path="/admin/signup"
                element={<Auth key="admin-signup" signup adminSignup />}
              />
              <Route
                path="/book"
                element={
                  <RequireUser>
                    <Book />
                  </RequireUser>
                }
              />
              <Route
                path="/journeys"
                element={
                  <RequireUser>
                    <Journeys />
                  </RequireUser>
                }
              />
              <Route
                path="/journeys/:id"
                element={
                  <RequireUser>
                    <BookingDetail />
                  </RequireUser>
                }
              />
              <Route
                path="/account"
                element={
                  <RequireUser>
                    <Account />
                  </RequireUser>
                }
              />
              <Route
                path="/admin"
                element={
                  <RequireUser admin>
                    <Admin />
                  </RequireUser>
                }
              />
              <Route path="/help" element={<Help />} />
              <Route
                path="*"
                element={
                  <main className="container page-main">
                    <EmptyState
                      title="Looks like a little detour"
                      action={
                        <Link className="button" to="/">
                          Back to the good journeys <ArrowRight size={17} />
                        </Link>
                      }
                    >
                      We couldn’t find that page. Let’s get you back on track.
                    </EmptyState>
                  </main>
                }
              />
            </Routes>
          </Suspense>
        </AppBoundary>
      </div>
      <Footer />
    </AuthProvider>
  );
}
