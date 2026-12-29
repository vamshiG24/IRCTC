import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock3,
  CreditCard,
  Download,
  Leaf,
  LoaderCircle,
  Mail,
  Printer,
  RefreshCw,
  ShieldCheck,
  Ticket,
  TrainFront,
  XCircle,
} from 'lucide-react';
import { api } from '../lib/api';
import { dateLabel, labelState, money, timeLabel, travelClasses } from '../lib/format';
import { useAuth } from '../context/AuthContext';
import { Button, ErrorNotice, Loading, Modal } from '../components/UI';

const terminal = new Set(['CONFIRMED', 'CANCELLED', 'FAILED']);
let checkoutScript;

// Loads Razorpay's script once, and allows another try if it fails.
async function loadCheckout() {
  if (window.Razorpay) return;
  checkoutScript ||= new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = 'https://checkout.razorpay.com/v1/checkout.js';
    el.onload = resolve;
    el.onerror = () => {
      checkoutScript = undefined;
      el.remove();
      reject(new Error('Checkout couldn’t load. Please try again.'));
    };

    document.head.append(el);
  });
  await checkoutScript;
}

// One booking: status, payment, ticket and cancellation.
export default function BookingDetail() {
  const { id } = useParams();
  const { user } = useAuth();

  const [booking, setBooking] = useState(null);
  const [payment, setPayment] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [now, setNow] = useState(Date.now());

  const paying = useRef(false);
  // Follows the booking until it reaches a final state.
  useEffect(() => {
    const controller = new AbortController();
    let timer;

    // Loads the booking, and its payment when one is waiting or being refunded.
    async function load() {
      let next;
      let refundPaused = false;
      try {
        const result = await api(`/bookings/${id}`, { signal: controller.signal });
        next = result.data;
        if (controller.signal.aborted) return;
        setBooking(next);
        setError('');
        if (['AWAITING_PAYMENT', 'REFUND_PENDING'].includes(next.state)) {
          try {
            const result = await api(`/payments/bookings/${id}`, { signal: controller.signal });
            refundPaused = result.data.status === 'REFUND_PAUSED';
            if (!controller.signal.aborted) setPayment(result.data);
          } catch (e) {
            if (e.status !== 404 && !controller.signal.aborted) setError(e.message);
          }
        } else {
          setPayment(null);
        }
      } catch (e) {
        if (!controller.signal.aborted) setError(e.message);
        if (e.status === 404 || e.status === 401) return;
      }

      if (!controller.signal.aborted && !terminal.has(next?.state) && !refundPaused) {
        timer = setTimeout(load, 4000);
      }
    }

    load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [id, refresh]);
  // Updates the payment countdown every second.
  useEffect(() => {
    if (!booking || booking.state !== 'AWAITING_PAYMENT') return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [booking?.state]);

  // Pretends to pay, with success or failure. Used when Razorpay is not set up.
  async function mockPay(outcome) {
    if (paying.current) return;
    paying.current = true;
    setBusy(true);
    setError('');
    try {
      await api(`/payments/bookings/${id}/mock`, { method: 'POST', body: { outcome } });
      setNotice(
        outcome === 'success'
          ? 'Demo payment received. We’re confirming your seats.'
          : 'Demo payment declined. Your reserved seats will be released.',
      );
      setPayment(null);
      setRefresh((v) => v + 1);
    } catch (e) {
      setError(e.message);
      setRefresh((v) => v + 1);
    } finally {
      paying.current = false;
      setBusy(false);
    }
  }

  // Opens the Razorpay test checkout.
  async function razorpay() {
    setBusy(true);
    setError('');
    try {
      if (!payment?.keyId?.startsWith('rzp_test_')) {
        throw new Error('Test checkout isn’t configured for this payment.');
      }

      await loadCheckout();

      const checkout = new window.Razorpay({
        key: payment.keyId,
        order_id: payment.orderId,
        amount: payment.amountPaise,
        currency: payment.currency,
        name: 'IRCTC Demo',
        description: 'Test train booking',
        prefill: { name: `${user.firstName} ${user.lastName}`, email: user.email },
        theme: { color: '#20594c' },
        // Razorpay calls this after paying. The server checks the signature before anything is
        // confirmed.
        handler: async (response) => {
          try {
            const result = await api(`/payments/bookings/${id}/verify`, {
              method: 'POST',
              body: {
                razorpay_order_id: response.razorpay_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature,
              },
            });

            setNotice(
              result.data.verified
                ? 'Payment verified. Waiting for your booking to be confirmed.'
                : 'Payment capture is pending. Waiting for verified confirmation.',
            );
          } catch (e) {
            setError(
              `Checkout verification could not complete: ${e.message}. Your booking status will continue updating.`,
            );
          } finally {
            setBusy(false);
            setRefresh((v) => v + 1);
          }
        },
        // The user closed the payment window without paying.
        modal: { ondismiss: () => setBusy(false) },
      });

      checkout.on('payment.failed', () => {
        setError(
          'Test payment was not completed. You can try again while the reservation is active.',
        );
        setBusy(false);
      });
      checkout.open();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }

  // Cancels the booking. The revision stops it from acting on an outdated page.
  async function cancel() {
    setBusy(true);
    setError('');
    try {
      const result = await api(`/bookings/${id}/cancel`, {
        method: 'POST',
        body: { expectedRevision: booking.revision },
      });

      setBooking(result.data);
      setConfirmCancel(false);
      setNotice('Cancellation requested. We’ll update your journey as it completes.');
      setRefresh((v) => v + 1);
    } catch (e) {
      setConfirmCancel(false);
      setError(e.message);
      setRefresh((v) => v + 1);
    } finally {
      setBusy(false);
    }
  }

  // Saves the ticket as a file.
  async function download() {
    setBusy(true);
    setError('');
    try {
      const ticket = await api(`/bookings/${id}/ticket`);

      const url = URL.createObjectURL(
        new Blob([JSON.stringify(ticket, null, 2)], { type: 'application/json' }),
      );

      const a = document.createElement('a');
      a.href = url;
      a.download = `IRCTC-Demo-${ticket.data.pnr}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  if (!booking) {
    return (
      <main className="container page-main">
        <ErrorNotice>{error}</ErrorNotice>
        {error ? (
          <Button className="button-outline" onClick={() => setRefresh((v) => v + 1)}>
            Try again
          </Button>
        ) : (
          <Loading>Getting your journey ready…</Loading>
        )}
      </main>
    );
  }

  const seconds = Math.max(
    0,
    Math.floor((Date.parse(booking.holdExpiresAt || booking.deadlineAt) - now) / 1000),
  );

  const remaining = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

  const confirmed = booking.state === 'CONFIRMED';
  const closed = ['CANCELLED', 'FAILED'].includes(booking.state);
  const awaiting = booking.state === 'AWAITING_PAYMENT';
  const refundPaused = booking.state === 'REFUND_PENDING' && payment?.status === 'REFUND_PAUSED';
  const displayState = refundPaused ? 'Refund paused' : labelState(booking.state);

  return (
    <main className="container page-main booking-detail">
      <Link className="back-link" to="/journeys">
        <ArrowLeft size={16} />
        My Bookings
      </Link>
      <div className="page-title page-title-actions">
        <div>
          <span className="eyebrow">{confirmed ? 'BOOKING CONFIRMED' : 'BOOKING STATUS'}</span>
          <h1>{confirmed ? 'Booking Confirmed.' : closed ? 'Booking Cancelled.' : displayState}</h1>
          <p>
            {confirmed
              ? 'Your seats are confirmed and your PNR e-ticket is ready.'
              : refundPaused
                ? 'Your seats are released. Automatic refund retries are paused.'
                : closed
                  ? 'This booking is closed. You can search for another train anytime.'
                  : 'Please keep this page open while your reservation updates.'}
          </p>
        </div>
        <button
          className="icon-button"
          aria-label="Refresh booking status"
          onClick={() => setRefresh((v) => v + 1)}
        >
          <RefreshCw size={20} />
        </button>
      </div>
      <ErrorNotice>{error}</ErrorNotice>
      {notice && (
        <div className="notice success-notice" role="status">
          <CheckCircle2 size={19} />
          <span>{notice}</span>
        </div>
      )}
      <div className="checkout-layout">
        <section>
          <article className={`ticket-card ${confirmed ? 'ticket-confirmed' : ''}`}>
            <div className="ticket-header">
              <span>
                <TrainFront size={21} /> IRCTC <small>DEMO</small>
              </span>
              <span className={`status-pill status-${booking.state.toLowerCase()}`}>
                {confirmed ? (
                  <CheckCircle2 size={14} />
                ) : closed ? (
                  <XCircle size={14} />
                ) : (
                  <LoaderCircle size={14} className="spin" />
                )}
                {displayState}
              </span>
            </div>
            <div className="ticket-body">
              <div className="ticket-topline">
                <div>
                  <small>TRAIN</small>
                  <h2>{booking.journey?.trainNumber || 'Seat reservation'}</h2>
                  <p>
                    {travelClasses[booking.classCode]} · {booking.classCode}
                  </p>
                </div>
                <div className="pnr">
                  <small>BOOKING PNR</small>
                  <strong>{booking.pnr || 'On its way'}</strong>
                </div>
              </div>
              <div className="ticket-route">
                <div>
                  <strong>{booking.journey?.fromCode || 'Boarding'}</strong>
                  <span>{timeLabel(booking.journey?.boardingAt)}</span>
                  <small>{dateLabel(booking.journey?.boardingAt, { weekday: 'short' })}</small>
                </div>
                <div className="ticket-route-line">
                  <i />
                  <span />
                  <TrainFront size={20} />
                  <span />
                  <i />
                </div>
                <div>
                  <strong>{booking.journey?.toCode || 'Destination'}</strong>
                  <span>{timeLabel(booking.journey?.arrivalAt)}</span>
                  <small>{dateLabel(booking.journey?.arrivalAt, { weekday: 'short' })}</small>
                </div>
              </div>
              <div className="ticket-travellers">
                <span className="eyebrow">YOUR TRAVELLERS</span>
                {booking.passengers.map((person, index) => {
                  const seat = booking.seats?.find((s) => s.passengerIndex === index);
                  return (
                    <div key={index}>
                      <span className="traveller-avatar">{person.name.charAt(0)}</span>
                      <div>
                        <strong>{person.name}</strong>
                        <small>
                          {person.age} years ·{' '}
                          {person.gender.charAt(0) + person.gender.slice(1).toLowerCase()}
                        </small>
                      </div>
                      <span className="seat-label">
                        {seat ? `${seat.coachCode} / ${seat.seatNumber}` : 'Assigning seat'}
                        {seat && <small>{seat.seatType?.replaceAll('_', ' ')}</small>}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="ticket-perforation">
              <span />
              <i />
              <span />
            </div>
            <div className="ticket-footer">
              <div>
                <small>BOOKING REFERENCE</small>
                <span>{booking.id}</span>
              </div>
              <Ticket size={30} />
            </div>
          </article>
          <div className="ticket-disclaimer">
            <ShieldCheck size={16} />
            <span>IRCTC Demo · College project. This ticket is not valid for real travel.</span>
          </div>
          {confirmed && (
            <div className="ticket-actions">
              <Button onClick={() => window.print()}>
                <Printer size={17} />
                Print ticket
              </Button>
              <Button className="button-outline" loading={busy} onClick={download}>
                <Download size={17} />
                Download details
              </Button>
            </div>
          )}
          {!terminal.has(booking.state) && !awaiting && (
            <div className="panel progress-panel">
              {refundPaused ? <Clock3 size={23} /> : <LoaderCircle className="spin" size={23} />}
              <div>
                <h3>{displayState}</h3>
                <p>
                  {refundPaused
                    ? 'Automatic refund retries are paused. Your seats are released; the refund is still pending.'
                    : booking.state === 'REFUND_PENDING'
                      ? 'Your seats have been released. We’re waiting for refund confirmation.'
                      : booking.state === 'COMPENSATING'
                        ? 'We’re releasing your seats and checking whether a refund is needed.'
                        : 'Your booking updates automatically. Please give us a moment.'}
                </p>
              </div>
            </div>
          )}
          {closed && (
            <div className="panel closed-panel">
              <p>
                {booking.paymentState === 'REFUNDED'
                  ? 'Your payment has been refunded.'
                  : booking.failureCode === 'FARE_NOT_CONFIGURED'
                    ? 'Fares for this class aren’t available yet. Your seats have been released.'
                    : booking.failureCode === 'SELECTED_SEATS_UNAVAILABLE'
                      ? 'One or more selected seats were just taken. No replacement seats were reserved. Choose your seats again.'
                      : booking.failureCode === 'SEATS_UNAVAILABLE'
                        ? 'Those seats were just taken. Try another train or class.'
                        : 'This booking is closed. You can explore other journeys whenever you’re ready.'}
              </p>
              <Link className="text-link" to="/trains">
                Find another journey <ArrowRight size={17} />
              </Link>
            </div>
          )}
        </section>
        <aside className="checkout-aside">
          <div className="panel fare-panel">
            <span className="eyebrow">YOUR JOURNEY, AT A GLANCE</span>
            <h2>
              {confirmed ? 'All aboard.' : awaiting ? 'Make it official.' : 'Booking summary'}
            </h2>
            <div className="fare-row">
              <span>
                {booking.passengers.length} traveller{booking.passengers.length > 1 ? 's' : ''}
              </span>
              <strong>{travelClasses[booking.classCode]}</strong>
            </div>
            {booking.journey?.fare && (
              <div className="fare-row">
                <span>Fare per traveller</span>
                <strong>{money(booking.journey.fare.perPassengerPaise)}</strong>
              </div>
            )}
            <div className="fare-total">
              <span>
                Total fare<small>Includes applicable project taxes</small>
              </span>
              <strong>{money(booking.amountPaise)}</strong>
            </div>
            {awaiting && (
              <>
                <div className="hold-countdown">
                  <Clock3 size={16} />
                  {seconds > 0 ? (
                    <>
                      Seats held for <strong>{remaining}</strong>
                    </>
                  ) : (
                    'Reservation time has ended. Updating your booking…'
                  )}
                </div>
                {payment?.status === 'READY' && seconds > 0 ? (
                  <>
                    <div className="mock-payment-note">
                      <CreditCard size={19} />
                      <span>
                        {payment.mode === 'MOCK'
                          ? 'Demo checkout. No card or real money needed.'
                          : 'Razorpay Test Mode. Use test payment details only.'}
                      </span>
                    </div>
                    <Button
                      className="pay-button"
                      loading={busy}
                      onClick={() => (payment.mode === 'MOCK' ? mockPay('success') : razorpay())}
                    >
                      {payment.mode === 'MOCK'
                        ? 'Complete demo payment'
                        : 'Pay in Razorpay Test Mode'}
                      <ArrowRight size={17} />
                    </Button>
                    {payment.mode === 'MOCK' && (
                      <button
                        disabled={busy}
                        className="text-button decline-button"
                        onClick={() => mockPay('failure')}
                      >
                        Test a declined payment
                      </button>
                    )}
                  </>
                ) : (
                  <p className="preparing-payment">
                    <LoaderCircle size={16} className="spin" />
                    Preparing your payment…
                  </p>
                )}
              </>
            )}
            {confirmed && (
              <div className="confirmed-note">
                <CheckCircle2 size={21} />
                <span>
                  Seats confirmed.<small>We’ll email your booking details.</small>
                </span>
              </div>
            )}
            <p className="small-muted">
              <Mail size={13} /> Updates go to your verified account email.
            </p>
          </div>
          {!closed && !booking.cancelRequested && (
            <button
              className="cancel-booking"
              onClick={() => setConfirmCancel(true)}
              disabled={
                busy || (confirmed && Date.parse(booking.journey?.boardingAt) <= Date.now())
              }
            >
              Cancel this booking
            </button>
          )}
          <div className="aside-note">
            <Leaf size={22} />
            <p>
              Collect moments.
              <br />
              The good ones stay with you.
            </p>
          </div>
        </aside>
      </div>
      {confirmCancel && (
        <Modal
          title="A change of plans?"
          onClose={() => {
            if (!busy) setConfirmCancel(false);
          }}
        >
          <p>
            Cancel this booking for all {booking.passengers.length} traveller
            {booking.passengers.length > 1 ? 's' : ''}? Your reserved seats will be released. A
            completed payment will be refunded through the demo payment flow.
          </p>
          <ErrorNotice>{error}</ErrorNotice>
          <div className="modal-actions">
            <Button
              className="button-outline"
              disabled={busy}
              onClick={() => setConfirmCancel(false)}
            >
              Keep my journey
            </Button>
            <Button className="button-danger" loading={busy} onClick={cancel}>
              Yes, cancel booking
            </Button>
          </div>
        </Modal>
      )}
    </main>
  );
}
