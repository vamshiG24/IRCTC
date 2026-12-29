import { lazy, Suspense } from 'react';
import {
  ArrowRight,
  Armchair,
  Clock,
  Compass,
  CreditCard,
  HelpCircle,
  MapPin,
  MoveUpRight,
  ShieldCheck,
  Sparkles,
  Ticket,
  TrainFront,
  Zap,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import SearchForm from '../components/SearchForm';
import DestinationArt from '../components/DestinationArt';
import { localDate, travelClasses } from '../lib/format';
import { query } from '../lib/api';

const TrainScene = lazy(() => import('../components/TrainScene'));

const destinations = [
  {
    key: 'jaipur',
    name: 'Jaipur',
    tag: 'NORTHERN RAIL',
    from: 'NDLS',
    to: 'JP',
    fromLabel: 'New Delhi',
    toLabel: 'Jaipur',
    label: 'Direct express corridor to Rajasthan',
  },
  {
    key: 'mumbai',
    name: 'Mumbai',
    tag: 'CENTRAL RAIL',
    from: 'PUNE',
    to: 'CSMT',
    fromLabel: 'Pune',
    toLabel: 'Mumbai',
    label: 'Frequent intercity & superfast trains',
  },
  {
    key: 'agra',
    name: 'Agra',
    tag: 'HERITAGE CORRIDOR',
    from: 'NDLS',
    to: 'AGC',
    fromLabel: 'New Delhi',
    toLabel: 'Agra Cantt',
    label: 'Fast daytime journeys to Taj City',
  },
  {
    key: 'bengaluru',
    name: 'Bengaluru',
    tag: 'SOUTHERN RAIL',
    from: 'MAS',
    to: 'SBC',
    fromLabel: 'Chennai',
    toLabel: 'Bengaluru',
    label: 'Superfast Shatabdi & express services',
  },
];

const quickServices = [
  {
    icon: TrainFront,
    title: 'Search & Book',
    text: 'Find schedules by station, date & class.',
    to: '/trains',
  },
  {
    icon: Ticket,
    title: 'My Bookings',
    text: 'Check PNR, download e-tickets or cancel.',
    to: '/journeys',
  },
  {
    icon: Armchair,
    title: 'Seat Map Selection',
    text: 'Pick exact berths directly from each coach.',
    to: '/trains',
  },
  {
    icon: HelpCircle,
    title: 'Help & Refunds',
    text: 'Hold timers, cancellations & FAQ support.',
    to: '/help',
  },
];

// The home page: search form, popular routes and services.
export default function Home() {
  return (
    <>
      <section className="irctc-hero">
        <div className="irctc-hero-pattern" aria-hidden="true" />
        <div className="irctc-hero-glow" aria-hidden="true" />
        <div className="container irctc-hero-grid">
          <div className="irctc-hero-copy">
            <span className="irctc-hero-badge">
              <Zap size={13} /> INDIAN RAILWAYS · NEXT-GEN e-TICKETING
            </span>
            <h1>
              Book Train Tickets
              <br />
              <span>Smarter &amp; Faster.</span>
            </h1>
            <p>
              Search published train schedules, inspect live coach berth maps, lock seats with
              Saga-backed reliability, and receive instant PNR e-tickets.
            </p>
            <div className="irctc-hero-metrics">
              <div>
                <strong>8 Classes</strong>
                <span>SL · 3A · 2A · 1A · CC</span>
              </div>
              <i />
              <div>
                <strong>Live Seat Map</strong>
                <span>Pick exact berths</span>
              </div>
              <i />
              <div>
                <strong>Instant PNR</strong>
                <span>Auto-refund Saga</span>
              </div>
            </div>
          </div>

          <div className="irctc-hero-stage" aria-label="3D miniature train preview">
            <div className="irctc-stage-frame">
              <div className="irctc-stage-top">
                <span className="irctc-live-dot" />
                <span>EXPRESS CORRIDOR PREVIEW</span>
                <span className="irctc-stage-code">IRCTC</span>
              </div>
              <div className="irctc-stage-canvas">
                <Suspense
                  fallback={
                    <div className="scene-loading">
                      <TrainFront size={48} />
                    </div>
                  }
                >
                  <TrainScene />
                </Suspense>
              </div>
              <div className="irctc-stage-bottom">
                <span>
                  <Clock size={12} /> 5-Min Seat Hold Window
                </span>
                <span>
                  <ShieldCheck size={12} /> IST Timetable
                </span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <div id="find-train" className="container search-home irctc-search-overlap">
        <SearchForm />
      </div>

      <section className="container irctc-services" aria-label="Quick railway services">
        {quickServices.map(({ icon: Icon, title, text, to }) => (
          <Link to={to} key={title} className="irctc-service-card">
            <span className="irctc-service-icon">
              <Icon size={21} />
            </span>
            <div>
              <h3>{title}</h3>
              <p>{text}</p>
            </div>
            <ArrowRight size={16} className="irctc-service-arrow" />
          </Link>
        ))}
      </section>

      <section className="container irctc-classes" aria-label="Travel classes">
        <div className="irctc-classes-header">
          <span className="eyebrow">SUPPORTED TRAVEL CLASSES</span>
          <span>Click any class to search trains</span>
        </div>
        <div className="irctc-class-grid">
          {Object.entries(travelClasses).map(([code, label]) => (
            <Link
              key={code}
              to={`/trains?${query({ from: 'NDLS', to: 'JP', fromLabel: 'New Delhi', toLabel: 'Jaipur', date: localDate(1), classCode: code })}`}
              className="irctc-class-chip"
            >
              <strong>{code}</strong>
              <span>{label}</span>
            </Link>
          ))}
        </div>
      </section>

      <section className="destinations container" id="explore">
        <div className="section-heading">
          <div>
            <div className="eyebrow">
              <Compass size={15} /> POPULAR RAIL CORRIDORS
            </div>
            <h2>Top routes across the network</h2>
            <p>Jump straight into high-demand corridors with one click.</p>
          </div>
          <Link to="/trains" className="button button-outline">
            Explore All Trains <ArrowRight size={16} />
          </Link>
        </div>
        <div className="destination-grid" id="destination-grid">
          {destinations.map((item) => (
            <Link
              className="destination-card"
              key={item.key}
              to={`/trains?${query({ from: item.from, to: item.to, fromLabel: item.fromLabel, toLabel: item.toLabel, date: localDate(1) })}`}
            >
              <div className="destination-image">
                <DestinationArt city={item.key} />
                <span className="destination-number">
                  {item.from} → {item.to}
                </span>
                <span className="destination-arrow">
                  <MoveUpRight size={18} />
                </span>
              </div>
              <div className="destination-content">
                <small>{item.tag}</small>
                <h3>{item.name}</h3>
                <p>{item.label}</p>
              </div>
            </Link>
          ))}
        </div>
        <p className="inspiration-note">
          <MapPin size={13} /> Sample corridor shortcuts. Search results come from schedules
          published in Railway Control Studio.
        </p>
      </section>

      <section className="journey-band container" id="how-it-works">
        <div className="journey-intro">
          <span className="eyebrow">HOW e-TICKETING WORKS</span>
          <h2>
            Three steps to a<br />
            <span className="serif-word">confirmed ticket.</span>
          </h2>
          <p>Atomic seat holds, protected checkout, and automatic refunds on late payments.</p>
          <Link to="/trains" className="button button-saffron">
            Book a Ticket <ArrowRight size={16} />
          </Link>
        </div>
        <div className="journey-steps">
          {[
            [
              Compass,
              '01',
              'Search trains & availability',
              'Enter origin, destination, date, and class to compare departure times and durations.',
            ],
            [
              CreditCard,
              '02',
              'Select berths & complete payment',
              'Pick exact seats on the coach map and pay securely within the 5-minute hold window.',
            ],
            [
              Sparkles,
              '03',
              'Receive PNR & e-ticket',
              'Instant booking confirmation, printable e-ticket, and async email delivery via Kafka.',
            ],
          ].map(([Icon, number, title, text]) => (
            <div className="journey-step" key={number}>
              <div className="step-icon">
                <Icon size={22} />
                <span>{number}</span>
              </div>
              <div>
                <h3>{title}</h3>
                <p>{text}</p>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="closing-section container">
        <div className="closing-mark">
          <TrainFront size={30} />
        </div>
        <div>
          <span className="eyebrow">READY TO TRAVEL?</span>
          <h2>Search trains and book your next journey in seconds.</h2>
        </div>
        <a className="button button-saffron" href="#find-train">
          Search Trains <ArrowRight size={17} />
        </a>
      </section>
    </>
  );
}
