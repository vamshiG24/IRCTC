import { lazy, Suspense } from 'react';
import {
  ArrowDown,
  ArrowRight,
  Compass,
  Leaf,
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
    title: 'A little pink. A lot of magic.',
    tag: 'THE ROYAL ESCAPE',
    from: 'NDLS',
    to: 'JP',
    fromLabel: 'New Delhi',
    toLabel: 'Jaipur',
    label: 'Palaces, colours & slow mornings',
    number: '01',
  },
  {
    key: 'mumbai',
    name: 'Mumbai',
    title: 'Chase the city’s heartbeat.',
    tag: 'THE COASTAL CALLING',
    from: 'PUNE',
    to: 'CSMT',
    fromLabel: 'Pune',
    toLabel: 'Mumbai',
    label: 'Sea breezes & endless possibilities',
    number: '02',
  },
  {
    key: 'agra',
    name: 'Agra',
    title: 'Some things are timeless.',
    tag: 'THE ICONIC GETAWAY',
    from: 'NDLS',
    to: 'AGC',
    fromLabel: 'New Delhi',
    toLabel: 'Agra Cantt',
    label: 'A wonder waiting around the bend',
    number: '03',
  },
  {
    key: 'bengaluru',
    name: 'Bengaluru',
    title: 'Find your greener side.',
    tag: 'THE GARDEN BREAK',
    from: 'MAS',
    to: 'SBC',
    fromLabel: 'Chennai',
    toLabel: 'Bengaluru',
    label: 'Leafy lanes & a fresh perspective',
    number: '04',
  },
];

export default function Home() {
  return (
    <>
      <section className="hero container">
        <div className="hero-copy">
          <div className="eyebrow hero-eyebrow">
            <span /> A LITTLE WANDER GOES A LONG WAY
          </div>
          <h1>
            Good journeys.
            <br />
            Great <span className="serif-word">stories.</span>
            <svg className="title-swish" viewBox="0 0 240 22" aria-hidden="true">
              <path
                d="M4 15Q108-3 233 12M40 20q100-14 166-1"
                fill="none"
                stroke="currentColor"
                strokeWidth="3"
                strokeLinecap="round"
              />
            </svg>
          </h1>
          <p>
            Window seats. New places. Little moments.
            <br className="desktop-break" /> Let’s make getting there the best part.
          </p>
          <div className="hero-proof">
            <span className="proof-icon">
              <Ticket size={17} />
            </span>{' '}
            A simpler way to book your next rail adventure.
          </div>
          <a className="hero-explore" href="#find-train">
            Find your next journey{' '}
            <span>
              <ArrowDown size={16} />
            </span>
          </a>
        </div>
        <div className="hero-visual">
          <div className="scene-halo" />
          <div className="scene-orbit orbit-one" />
          <div className="scene-orbit orbit-two" />
          <span className="scene-spark spark-one">✳</span>
          <span className="scene-spark spark-two">✧</span>
          <Suspense
            fallback={
              <div className="scene-loading">
                <TrainFront size={52} />
              </div>
            }
          >
            <TrainScene />
          </Suspense>
          <div className="floating-note">
            <span className="note-icon">
              <Leaf size={20} />
            </span>
            <div>
              A better way to wander.<small>Take the scenic route.</small>
            </div>
          </div>
          <div className="scene-caption">
            <span className="little-line" /> THE BEST VIEWS COME WITH A WINDOW SEAT.
          </div>
        </div>
      </section>

      <div id="find-train" className="container search-home">
        <SearchForm />
      </div>
      <div className="reassurance container">
        <span>
          <ShieldCheck size={17} /> Your journey, thoughtfully planned
        </span>
        <i />
        <span>
          <Ticket size={17} /> One place for all your tickets
        </span>
        <i />
        <span>
          <Leaf size={17} /> Less rush. More discovery.
        </span>
        <span className="reassurance-note">A college project. A world of possibilities.</span>
      </div>

      <section className="destinations container" id="explore">
        <div className="section-heading">
          <div>
            <div className="eyebrow">
              <Compass size={15} /> A CHANGE OF SCENERY
            </div>
            <h2>Where will your curiosity take you?</h2>
            <p>A few places to inspire your next “let’s just go”.</p>
          </div>
          <a href="#destination-grid" className="round-link" aria-label="Explore destinations">
            <ArrowRight size={22} />
          </a>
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
                <span className="destination-number">{item.number} / INDIA</span>
                <span className="destination-arrow">
                  <MoveUpRight size={19} />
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
          <MapPin size={13} /> Destination inspiration. Search results depend on published train
          schedules.
        </p>
      </section>

      <section className="journey-band container" id="how-it-works">
        <div className="journey-intro">
          <span className="eyebrow">FROM “WHAT IF” TO “WE’RE HERE”</span>
          <h2>
            Less planning.
            <br />
            <span className="serif-word">More going.</span>
          </h2>
          <p>Good things are just a train ride away.</p>
          <Link to="/trains" className="text-link">
            Let’s find your train <ArrowRight size={17} />
          </Link>
        </div>
        <div className="journey-steps">
          {[
            [
              SearchIcon,
              '01',
              'Follow your curiosity',
              'Pick your stations and a date. We’ll help you find a train that fits.',
            ],
            [
              Ticket,
              '02',
              'Make yourself a little plan',
              'Choose your class, add your travellers, and reserve your seats.',
            ],
            [
              Sparkles,
              '03',
              'You’re going places',
              'Complete the demo payment and keep your ticket close. Adventure awaits.',
            ],
          ].map(([Icon, number, title, text]) => (
            <div className="journey-step" key={number}>
              <div className="step-icon">
                <Icon size={23} />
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
          <TrainFront size={33} />
        </div>
        <div>
          <span className="eyebrow">THERE’S A WHOLE COUNTRY OUT THERE</span>
          <h2>Your next chapter is a train ride away.</h2>
        </div>
        <a className="button" href="#find-train">
          Find my journey <ArrowRight size={18} />
        </a>
      </section>
    </>
  );
}
function SearchIcon(props) {
  return <Compass {...props} />;
}
