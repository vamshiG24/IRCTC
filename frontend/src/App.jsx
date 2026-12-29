import { Component, Suspense, lazy, useEffect, useState } from 'react';
import { Link, NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import {
  ArrowRight,
  ChevronRight,
  Clock,
  HelpCircle,
  Menu,
  ShieldCheck,
  Ticket,
  TrainFront,
  Users,
  X,
} from 'lucide-react';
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
const AdminUsers = lazy(() => import('./pages/AdminUsers'));
const ForgotPassword = lazy(() => import('./pages/ForgotPassword'));

// Protects a page. Visitors are sent to sign in and return to the same page afterwards.
function RequireUser({ children, admin = false }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) {
    return (
      <main className="container page-main">
        <Loading>Checking your account session…</Loading>
      </main>
    );
  }

  if (!user) {
    return (
      <Navigate
        to={`${admin ? '/admin/login' : '/login'}?next=${encodeURIComponent(location.pathname + location.search)}`}
        replace
      />
    );
  }

  if (admin && user.role !== 'ADMIN') {
    return (
      <main className="container page-main">
        <EmptyState
          title="Administrator access required"
          action={
            <Link className="button" to="/admin/login">
              Admin Sign In
            </Link>
          }
        >
          Sign in with an administrator account to access Railway Control Studio.
        </EmptyState>
      </main>
    );
  }

  return children;
}

// Shows the current Indian time, updated every second.
function LiveClock() {
  const [now, setNow] = useState(() => new Date());
  // Updates the clock every second.
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  const date = new Intl.DateTimeFormat('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  })
    .format(now)
    .replaceAll(' ', '-');
  const time = new Intl.DateTimeFormat('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    timeZone: 'Asia/Kolkata',
  }).format(now);

  return (
    <span className="utility-clock" aria-label="Current Indian Standard Time">
      <Clock size={12} />
      {date} · {time} IST
    </span>
  );
}

// The top bar with the menu, which collapses on small screens.
function Header() {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const location = useLocation();
  // Closes the mobile menu after moving to another page.
  useEffect(() => setOpen(false), [location.pathname, location.search]);
  // Watches scrolling, and stops when the header is removed.
  useEffect(() => {
    // Adds a shadow once the page has been scrolled.
    const onScroll = () => setScrolled(window.scrollY > 10);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  return (
    <div className={`header-shell ${scrolled ? 'is-scrolled' : ''}`}>
      <div className="top-ribbon">
        <div className="container top-ribbon-inner">
          <div className="ribbon-left">
            <span className="demo-badge">DEMO</span>
            <span className="ribbon-text">
              Indian Railways e-Ticketing Simulation · Not affiliated with IRCTC
            </span>
          </div>
          <div className="ribbon-right">
            <LiveClock />
            <Link to="/help" className="ribbon-link">
              <HelpCircle size={12} /> Help
            </Link>
            <Link to={user?.role === 'ADMIN' ? '/admin' : '/admin/login'} className="ribbon-link">
              <ShieldCheck size={12} /> {user?.role === 'ADMIN' ? 'Studio' : 'Admin Portal'}
            </Link>
          </div>
        </div>
      </div>
      <header className="site-header">
        <div className="container site-header-inner">
          <Brand />
          <nav aria-label="Main navigation" className={open ? 'nav-open' : ''}>
            <NavLink to="/" end>
              Home
            </NavLink>
            <NavLink to="/trains">Book Ticket</NavLink>
            <NavLink to="/journeys">My Bookings</NavLink>
            <Link to="/#explore" onClick={() => setOpen(false)}>
              Routes
            </Link>
            <NavLink to="/help">Help &amp; FAQ</NavLink>
            {user?.role === 'ADMIN' && (
              <>
                <NavLink to="/admin" end>
                  Studio
                </NavLink>
                <NavLink to="/admin/users">
                  <Users size={14} className="nav-inline-icon" /> Users
                </NavLink>
              </>
            )}
            <div className="mobile-nav-actions">
              {user ? (
                <Link className="button" to="/account">
                  My Account ({user.firstName}) <ArrowRight size={15} />
                </Link>
              ) : (
                <>
                  <Link className="button button-outline" to="/signup">
                    Register
                  </Link>
                  <Link className="button button-saffron" to="/login">
                    Login <ArrowRight size={15} />
                  </Link>
                </>
              )}
              <Link
                className="mobile-admin-link"
                to={user?.role === 'ADMIN' ? '/admin' : '/admin/login'}
              >
                <ShieldCheck size={14} /> {user?.role === 'ADMIN' ? 'Admin Studio' : 'Admin Portal'}
              </Link>
            </div>
          </nav>
          <div className="header-actions">
            {user ? (
              <Link className="account-pill" to="/account">
                <span className="account-avatar">{user.firstName.charAt(0).toUpperCase()}</span>
                <span className="account-meta">
                  <strong>{user.firstName}</strong>
                  <small>{user.role === 'ADMIN' ? 'Administrator' : 'My Account'}</small>
                </span>
                <ChevronRight size={15} />
              </Link>
            ) : (
              <>
                <Link className="header-register" to="/signup">
                  Register
                </Link>
                <Link className="button button-saffron header-signin" to="/login">
                  Login <ArrowRight size={15} />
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
        </div>
      </header>
    </div>
  );
}

// The links and notes at the bottom of every page.
function Footer() {
  return (
    <footer className="site-footer">
      <div className="container footer-main">
        <div className="footer-brand">
          <Brand light />
          <p>
            Next-generation rail booking simulation with real-time coach seat maps, Saga-backed
            reservations, Kafka notifications, and secure payments.
          </p>
          <div className="footer-trust">
            <span>
              <ShieldCheck size={14} /> Secure Sessions
            </span>
            <span>
              <Ticket size={14} /> Instant PNR
            </span>
            <span>
              <TrainFront size={14} /> 8 Travel Classes
            </span>
          </div>
        </div>
        <div className="footer-links">
          <div>
            <h3>Book &amp; Travel</h3>
            <Link to="/trains">Search Trains</Link>
            <Link to="/#explore">Popular Corridors</Link>
            <Link to="/journeys">My Bookings &amp; PNR</Link>
          </div>
          <div>
            <h3>Account &amp; Support</h3>
            <Link to="/account">Account Settings</Link>
            <Link to="/forgot-password">Forgot Password</Link>
            <Link to="/help">How Booking Works</Link>
            <Link to="/help#faq">FAQs</Link>
            <Link to="/admin/login">Admin Portal</Link>
          </div>
        </div>
        <div className="footer-note">
          <span className="footer-note-mark">
            <TrainFront size={22} />
          </span>
          <h3>Ready to travel?</h3>
          <p>
            Search published schedules, select your preferred berth, and download your demo
            e-ticket.
          </p>
          <Link to="/trains" className="button button-saffron">
            Search Trains <ArrowRight size={15} />
          </Link>
        </div>
      </div>
      <div className="container footer-bottom">
        <span>© {new Date().getFullYear()} IRCTC Demo. Independent learning project.</span>
        <span>
          Demo tickets &amp; test payments only — not affiliated with IRCTC or Indian Railways.
        </span>
        <span>Indian Rail e-Ticketing Simulation</span>
      </div>
    </footer>
  );
}

// Scrolls to the right place after navigation, which React Router does not do by itself.
function ScrollManager() {
  const location = useLocation();
  // Scrolls to the section named in the link, or to the top of a new page.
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

// Shows a friendly message if a page crashes, instead of a blank screen.
class AppBoundary extends Component {
  state = { failed: false };
  // React calls this after a crash.
  static getDerivedStateFromError() {
    return { failed: true };
  }
  // Shows the message after a crash, otherwise the page.
  render() {
    return this.state.failed ? (
      <main className="container page-main">
        <EmptyState
          title="Something interrupted this view"
          action={<Button onClick={() => window.location.reload()}>Reload page</Button>}
        >
          Please reload and try again. Your saved bookings remain available in My Bookings.
        </EmptyState>
      </main>
    ) : (
      this.props.children
    );
  }
}

// The root of the app: login state, layout and routes. Pages load only when they are opened.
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
              <Route path="/forgot-password" element={<ForgotPassword />} />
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
              <Route
                path="/admin/users"
                element={
                  <RequireUser admin>
                    <AdminUsers />
                  </RequireUser>
                }
              />
              <Route path="/help" element={<Help />} />
              <Route
                path="*"
                element={
                  <main className="container page-main">
                    <EmptyState
                      title="Page not found"
                      action={
                        <Link className="button" to="/">
                          Back to Home <ArrowRight size={17} />
                        </Link>
                      }
                    >
                      We couldn’t find that page. Return home to search trains or view bookings.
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
