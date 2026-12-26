import { lazy, Suspense } from 'react';
import {
  ArrowRight,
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
} from 'lucide-react';
import { Link } from 'react-router-dom';
import SearchForm from '../components/SearchForm';
import DestinationArt from '../components/DestinationArt';
import { localDate } from '../lib/format';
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
    number: '01',
  },
  {
    key: 'mumbai',
    name: 'Mumbai',
    tag: 'CENTRAL RAIL',
    from: 'PUNE',
    to: 'CSMT',
    fromLabel: 'Pune',
    toLabel: 'Mumbai',
    label: 'Frequent intercity & express trains',
    number: '02',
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
    number: '03',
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
    number: '04',
  },
];

const quickServices = [
  {
    icon: TrainFront,
    title: 'Search & Book',
    text: 'Find published schedules by station, date & class.',
    to: '/trains',
  },
  {
    icon: Ticket,
    title: 'My Bookings',
    text: 'View tickets, check PNR status, or cancel trips.',
    to: '/journeys',
  },
  {
    icon: CreditCard,
    title: 'Safe Payments',
    text: 'Demo checkout & Razorpay test mode with refunds.',
    to: '/help#faq',
  },
  {
    icon: HelpCircle,
    title: 'Help & FAQ',
    text: 'Answers on seat holds, expiry, PNR & cancellation.',
    to: '/help',
  },
];

export default function Home() {
  return (
    <>
      <section className="irctc-hero">
        <div className="irctc-hero-pattern" aria-hidden="true" />
        <div className="container irctc-hero-grid">
          <div className="irctc-hero-copy">
            <span className="irctc-hero-badge">
              <TrainFront size={14} /> INDIAN RAILWAYS e-TICKETING · DEMO
            </span>
            <h1>
              Book Train Tickets
              <br />
              <span>Across India.</span>
            </h1>
            <p>
              Search trains, view live coach seat maps, hold your preferred berth, and get an
              instant PNR e-ticket — powered by microservices, Kafka, and Saga orchestration.
            </p>
            <div className="irctc-hero-pills">
              <span>
                <ShieldCheck size={15} /> Verified Seat Holds
              </span>
              <span>
                <Ticket size={15} /> Instant PNR
              </span>
              <span>
                <Clock size={15} /> 5-Min Payment Window
              </span>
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
                <span>SL · 3A · 2A · 1A · CC · 2S · EC · 3E</span>
                <span>IST TIMETABLE</span>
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

      <section className="destinations container" id="explore">
        <div className="section-heading">
          <div>
            <div className="eyebrow">
              <Compass size={15} /> POPULAR RAIL CORRIDORS
            </div>
            <h2>Top routes across the network</h2>
            <p>Pick a corridor below to check published schedules and available classes.</p>
          </div>
          <Link to="/trains" className="button button-outline">
            All Trains <ArrowRight size={16} />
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
          <MapPin size={13} /> Sample corridor shortcuts. Actual search results come from schedules
          published in the Admin Studio.
        </p>
      </section>

      <section className="journey-band container" id="how-it-works">
        <div className="journey-intro">
          <span className="eyebrow">HOW e-TICKETING WORKS</span>
          <h2>
            Fast booking.
            <br />
            <span className="serif-word">Zero guesswork.</span>
          </h2>
          <p>Reserve, pay, and travel with reliable status tracking at every step.</p>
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
              'Choose origin, destination, date, and preferred class to see published train runs.',
            ],
            [
              Ticket,
              '02',
              'Select seats & hold fare',
              'Pick exact berths from the coach map and add up to 6 passengers while seats are held.',
            ],
            [
              Sparkles,
              '03',
              'Pay & download e-ticket',
              'Complete checkout within the hold window to get your PNR and confirmation email.',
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
          <h2>Plan your next train journey today.</h2>
        </div>
        <a className="button button-saffron" href="#find-train">
          Search Trains <ArrowRight size={17} />
        </a>
      </section>
    </>
  );
}
