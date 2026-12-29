import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  Ticket,
  TrainFront,
} from 'lucide-react';
import { api, query } from '../lib/api';
import { dateLabel, labelState, money, timeLabel, travelClasses } from '../lib/format';
import { Button, EmptyState, ErrorNotice, Loading } from '../components/UI';

// The list of the user's bookings, page by page.
export default function Journeys() {
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  // Loads one page of bookings. Changing the page cancels the previous request.
  useEffect(() => {
    const controller = new AbortController();
    setData(null);
    setError('');
    api(`/bookings?${query({ page, limit: 10 })}`, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setData(result.data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [page, refresh]);
  return (
    <main className="container page-main journeys-page">
      <div className="page-title page-title-actions">
        <div>
          <span className="eyebrow">BOOKING HISTORY &amp; PNR</span>
          <h1>
            My Bookings<span className="brand-dot">.</span>
          </h1>
          <p>View confirmed e-tickets, pending payments, refunds, and cancellations.</p>
        </div>
        <Button className="button-outline" onClick={() => setRefresh((v) => v + 1)}>
          <RefreshCw size={16} />
          Refresh
        </Button>
      </div>
      <ErrorNotice>{error}</ErrorNotice>
      {!data && !error && <Loading>Gathering your journeys…</Loading>}
      {data && !data.length && (
        <EmptyState
          title={page === 1 ? 'Your next story is waiting' : 'No more journeys here'}
          action={
            page === 1 ? (
              <Link className="button" to="/trains">
                Find your first journey <ArrowRight size={17} />
              </Link>
            ) : (
              <Button onClick={() => setPage(page - 1)}>Previous page</Button>
            )
          }
        >
          {page === 1
            ? 'You haven’t booked a journey yet. There’s a whole country out there.'
            : 'Go back to see your earlier bookings.'}
        </EmptyState>
      )}
      <div className="bookings-grid">
        {data?.map((booking) => (
          <Link key={booking.id} to={`/journeys/${booking.id}`} className="booking-list-card">
            <div className="booking-list-top">
              <span className="booking-train">
                <TrainFront size={20} />
                Train {booking.journey?.trainNumber || 'reservation'}
              </span>
              <span className={`status-pill status-${booking.state.toLowerCase()}`}>
                {labelState(booking.state)}
              </span>
            </div>
            <div className="booking-list-route">
              <h2>
                {booking.journey?.fromCode || 'Boarding'} <ArrowRight size={19} />{' '}
                {booking.journey?.toCode || 'Destination'}
              </h2>
              <span>
                {travelClasses[booking.classCode]} · {booking.passengers.length} traveller
                {booking.passengers.length > 1 ? 's' : ''}
              </span>
            </div>
            <div className="booking-list-meta">
              <span>
                <CalendarDays size={15} />
                {dateLabel(booking.journey?.boardingAt || booking.createdAt)} ·{' '}
                {timeLabel(booking.journey?.boardingAt)}
              </span>
              <strong>{money(booking.amountPaise)}</strong>
            </div>
            <div className="booking-list-footer">
              <span>
                <Ticket size={14} />
                {booking.pnr ? `PNR ${booking.pnr}` : 'PNR issued after confirmation'}
              </span>
              <span>
                View journey <ArrowRight size={15} />
              </span>
            </div>
          </Link>
        ))}
      </div>
      {data && (page > 1 || data.length === 10) && (
        <div className="pagination">
          <Button
            className="button-outline"
            disabled={page === 1}
            onClick={() => setPage(page - 1)}
          >
            <ChevronLeft size={16} />
            Previous
          </Button>
          <span>Page {page}</span>
          <Button
            className="button-outline"
            disabled={data.length < 10}
            onClick={() => setPage(page + 1)}
          >
            Next
            <ChevronRight size={16} />
          </Button>
        </div>
      )}
    </main>
  );
}
