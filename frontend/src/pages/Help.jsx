import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, ChevronDown, Compass, ShieldCheck, Ticket, TrainFront } from 'lucide-react';

const questions = [
  [
    'How do I book a journey?',
    'Choose your departure and destination from the station suggestions, select a date and search. Pick a train and class, add your travellers, then reserve. The fare is shown after your seats are held. Complete the demo payment to receive a confirmed ticket.',
  ],
  [
    'Are these real train tickets?',
    'No. This is an independent college project called IRCTC Demo. Schedules come from the project’s admin catalogue, and the PNRs and tickets are for demonstration only. They cannot be used for real travel.',
  ],
  [
    'Will I be charged real money?',
    'The default checkout is a local simulation. It needs no bank account or payment card and takes no money. If the project is configured for Razorpay Test Mode, checkout clearly identifies it as a test payment.',
  ],
  [
    'How long are my seats reserved?',
    'Your booking normally holds seats for up to five minutes while you complete payment. The exact countdown appears on your booking page. Unpaid reservations expire and their seats are released.',
  ],
  [
    'Can I cancel a booking?',
    'Open My journeys, select the booking and choose Cancel this booking. Cancellation applies to every traveller in that booking. Paid bookings wait for refund confirmation before becoming cancelled. Confirmed journeys cannot be cancelled after departure.',
  ],
  [
    'Why don’t I see a train for my route?',
    'The search lists published schedules created in this project. Try another date or station. An administrator can add and publish catalogue data in Railway studio. This project is not connected to the complete Indian Railways timetable.',
  ],
  [
    'Why are seat counts different after I select a train?',
    'Search uses a recently updated availability cache. Before you reserve, we check the current seat inventory. Another passenger may reserve a seat between those steps. Your booking is confirmed only after the seat reservation and payment are verified.',
  ],
  [
    'Where is my booking email?',
    'Booking emails are delivered asynchronously to your verified account email. Check your inbox and spam folder. Your current booking and ticket remain available in My journeys while the email is being delivered.',
  ],
];

// Common questions and answers.
export default function Help() {
  const [open, setOpen] = useState(0);
  return (
    <main className="container page-main help-page">
      <div className="help-hero">
        <span className="eyebrow">
          <Compass size={15} /> IRCTC DEMO SUPPORT
        </span>
        <h1>
          Help &amp; Frequently
          <br />
          <span className="serif-word">Asked Questions.</span>
        </h1>
        <p>
          Everything you need to know about search, seat holds, payments, PNR, and cancellations.
        </p>
      </div>
      <div className="help-cards">
        {[
          [TrainFront, 'Find your train', 'Choose a route. Discover a journey.', '/trains'],
          [Ticket, 'Your journeys', 'Tickets, payments and changes.', '/journeys'],
          [ShieldCheck, 'Your account', 'Your details. Your own little space.', '/account'],
        ].map(([Icon, title, text, to]) => (
          <Link to={to} key={to}>
            <Icon size={24} />
            <h2>{title}</h2>
            <p>{text}</p>
            <ArrowRight size={18} />
          </Link>
        ))}
      </div>
      <section className="faq" id="faq">
        <h2>A few things worth knowing.</h2>
        {questions.map(([title, text], i) => (
          <div className={`faq-item ${open === i ? 'open' : ''}`} key={title}>
            <button
              aria-expanded={open === i}
              aria-controls={`faq-${i}`}
              onClick={() => setOpen(open === i ? -1 : i)}
            >
              {title}
              <ChevronDown size={19} />
            </button>
            <div id={`faq-${i}`} hidden={open !== i}>
              <p>{text}</p>
            </div>
          </div>
        ))}
      </section>
    </main>
  );
}
