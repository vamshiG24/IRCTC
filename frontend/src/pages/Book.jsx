import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Leaf,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserRound,
} from 'lucide-react';
import { api, query } from '../lib/api';
import { bookingRequestKey, dateLabel, timeLabel, travelClasses } from '../lib/format';
import { useAuth } from '../context/AuthContext';
import { Button, EmptyState, ErrorNotice, Loading } from '../components/UI';
import SeatMap from '../components/SeatMap';

// An empty passenger. The key helps React keep each row's text when another row is removed.
const newPassenger = () => ({ key: crypto.randomUUID(), name: '', age: '', gender: 'OTHER' });

// The booking page: passengers, live seat map and price. The seat map reloads regularly, because
// other people are booking too.
export default function Book() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const [passengers, setPassengers] = useState(() => [newPassenger()]);
  const [inventory, setInventory] = useState(null);
  const [selectedSeatIds, setSelectedSeatIds] = useState([]);
  const [inventoryError, setInventoryError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const submitted = useRef(false);
  const value = Object.fromEntries(params);

  const valid =
    value.scheduleId &&
    value.originDate &&
    value.fromSequence &&
    value.toSequence &&
    travelClasses[value.classCode];
  const search = query({
    scheduleId: value.scheduleId,
    originDate: value.originDate,
    fromSequence: value.fromSequence,
    toSequence: value.toSequence,
    classCode: value.classCode,
  });

  // Loads the seat map now and keeps it up to date until the page is left.
  useEffect(() => {
    if (!valid) {
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    let pending = false;

    // Loads the seat map. It skips a turn while the last request is still running.
    async function loadMap() {
      if (pending || submitted.current || controller.signal.aborted) return;
      pending = true;
      setRefreshing(true);
      try {
        const result = await api(`/inventory/seat-map?${search}`, {
          signal: controller.signal,
          refresh: false,
        });

        if (!controller.signal.aborted) {
          setInventory(result.data);
          setInventoryError('');
        }
      } catch (e) {
        if (!controller.signal.aborted) setInventoryError(e.message);
      } finally {
        pending = false;
        if (!controller.signal.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    }

    loadMap();

    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') loadMap();
    }, 5000);

    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [search, refresh, valid]);
  // Removes a chosen seat when someone else has taken it.
  useEffect(() => {
    const available = new Set(
      inventory?.coaches?.flatMap((coach) =>
        coach.seats.filter((seat) => seat.selectable).map((seat) => seat.seatId),
      ) || [],
    );

    setSelectedSeatIds((ids) => ids.filter((id) => available.has(id)));
  }, [inventory]);
  // Starts again when a different journey is opened.
  useEffect(() => {
    setSelectedSeatIds([]);
    setInventory(null);
  }, [search]);
  const seats = inventory?.classes.find((item) => item.classCode === value.classCode);

  // Changes one field of one passenger.
  function change(key, field, data) {
    setPassengers((rows) => rows.map((row) => (row.key === key ? { ...row, [field]: data } : row)));
  }

  // Checks the form and creates the booking. The server checks everything again.
  async function reserve(event) {
    event.preventDefault();
    if (submitted.current) return;
    if (inventoryError || !inventory?.saleOpen || !seats || seats.available < passengers.length) {
      setError('There aren’t enough seats for this group. Try another class or journey.');
      return;
    }

    if (selectedSeatIds.length !== passengers.length) {
      setError('Select one available seat for each traveller.');
      return;
    }

    const body = {
      runId: inventory.runId,
      fromSequence: Number(value.fromSequence),
      toSequence: Number(value.toSequence),
      classCode: value.classCode,
      requestedSeatIds: selectedSeatIds,
      passengers: passengers.map(({ name, age, gender }) => ({
        name: name.trim(),
        age: Number(age),
        gender,
      })),
    };

    submitted.current = true;
    setBusy(true);
    setError('');
    try {
      const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(JSON.stringify({ ...body, userId: user.id })),
      );
      const fingerprint = Array.from(new Uint8Array(digest), (b) =>
        b.toString(16).padStart(2, '0'),
      ).join('');

      const key = bookingRequestKey(sessionStorage, fingerprint);

      const result = await api('/bookings', {
        method: 'POST',
        body,
        headers: { 'Idempotency-Key': key },
      });

      sessionStorage.removeItem(`irctc:booking-request:${fingerprint}`);
      navigate(`/journeys/${result.data.id}`, { replace: true });
    } catch (e) {
      setError(
        e.status === 0
          ? 'Your request may have reached us. Check My journeys, or retry with the same traveller details.'
          : e.message,
      );
    } finally {
      submitted.current = false;
      setBusy(false);
    }
  }

  if (!valid) {
    return (
      <main className="container page-main">
        <EmptyState
          title="Let’s start with a train"
          action={
            <Link className="button" to="/trains">
              Find a journey <ArrowRight size={17} />
            </Link>
          }
        >
          Choose a journey and travel class before adding your travellers.
        </EmptyState>
      </main>
    );
  }

  return (
    <main className="container page-main">
      <button className="back-link back-button" type="button" onClick={() => navigate(-1)}>
        <ArrowLeft size={16} /> Back to trains
      </button>
      <div className="page-title">
        <span className="eyebrow">A FEW DETAILS, THEN YOU’RE ON YOUR WAY</span>
        <h1>Who’s coming along?</h1>
        <p>Add your travellers, then choose a seat for each person.</p>
      </div>
      <div className="booking-progress">
        <span className="done">
          <Check size={15} /> Choose train
        </span>
        <i />
        <span className="current">
          <b>2</b> Travellers & seats
        </span>
        <i />
        <span>
          <b>3</b> Payment & ticket
        </span>
      </div>
      {loading ? (
        <Loading>Checking seats for your journey…</Loading>
      ) : (
        <div className="checkout-layout">
          <section className="panel passenger-panel">
            <div className="panel-heading">
              <div className="panel-icon">
                <UserRound size={21} />
              </div>
              <div>
                <h2>Traveller details</h2>
                <p>Use the name shown on each traveller’s ID.</p>
              </div>
            </div>
            <ErrorNotice>{error}</ErrorNotice>
            <ErrorNotice>
              {inventoryError &&
                `Seat map could not be updated: ${inventoryError}. Retry before reserving.`}
            </ErrorNotice>
            {!inventory && (
              <Button className="button-outline" onClick={() => setRefresh((v) => v + 1)}>
                <RefreshCw size={16} /> Check again
              </Button>
            )}
            <form onSubmit={reserve}>
              {passengers.map((passenger, index) => (
                <fieldset className="passenger-row" key={passenger.key} disabled={busy}>
                  <legend>
                    <span>{String(index + 1).padStart(2, '0')}</span> Traveller {index + 1}
                  </legend>
                  {passengers.length > 1 && (
                    <button
                      type="button"
                      aria-label={`Remove traveller ${index + 1}`}
                      className="icon-button remove-traveller"
                      onClick={() => {
                        setPassengers((rows) => rows.filter((row) => row.key !== passenger.key));
                        setSelectedSeatIds((ids) => ids.filter((_, i) => i !== index));
                      }}
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                  <div className="passenger-fields">
                    <label>
                      Full name
                      <input
                        required
                        maxLength={100}
                        autoComplete="off"
                        placeholder="As shown on ID"
                        value={passenger.name}
                        onChange={(e) => change(passenger.key, 'name', e.target.value)}
                      />
                    </label>
                    <label>
                      Age
                      <input
                        type="number"
                        min={1}
                        max={120}
                        required
                        inputMode="numeric"
                        placeholder="25"
                        value={passenger.age}
                        onChange={(e) => change(passenger.key, 'age', e.target.value)}
                      />
                    </label>
                    <label>
                      Gender
                      <select
                        value={passenger.gender}
                        onChange={(e) => change(passenger.key, 'gender', e.target.value)}
                      >
                        <option value="OTHER">Other</option>
                        <option value="MALE">Male</option>
                        <option value="FEMALE">Female</option>
                      </select>
                    </label>
                  </div>
                </fieldset>
              ))}
              <button
                className="add-traveller"
                disabled={passengers.length >= 6 || busy}
                type="button"
                onClick={() => setPassengers((rows) => [...rows, newPassenger()])}
              >
                <Plus size={17} /> Add another traveller <small>Up to 6 per booking</small>
              </button>
              <SeatMap
                inventory={inventory}
                passengers={passengers}
                selected={selectedSeatIds}
                onSelect={(id) =>
                  setSelectedSeatIds((ids) =>
                    ids.includes(id)
                      ? ids.filter((value) => value !== id)
                      : ids.length < passengers.length
                        ? [...ids, id]
                        : ids,
                  )
                }
                onRefresh={() => setRefresh((value) => value + 1)}
                refreshing={refreshing}
                disabled={busy}
              />
              <div className="contact-summary">
                <MailIcon />
                <div>
                  <strong>Your ticket has a home.</strong>
                  <p>
                    Booking updates will go to <b>{user.email}</b>.
                  </p>
                </div>
              </div>
              <Button
                className="reserve-button"
                loading={busy}
                disabled={
                  !!inventoryError ||
                  !inventory?.saleOpen ||
                  !seats ||
                  seats.available < passengers.length ||
                  selectedSeatIds.length !== passengers.length
                }
              >
                Reserve seats & see fare <ArrowRight size={17} />
              </Button>
              <p className="form-note">
                <ShieldCheck size={14} /> Your fare is confirmed when your seats are reserved. No
                payment is taken now.
              </p>
            </form>
          </section>
          <aside className="checkout-aside">
            <div className="panel journey-summary">
              <span className="eyebrow">YOUR NEXT LITTLE ADVENTURE</span>
              <h2>{value.trainName || `Train ${inventory?.trainNumber || ''}`}</h2>
              <span className="subtle-tag">
                {travelClasses[value.classCode]} · {value.classCode}
              </span>
              <div className="summary-stations">
                <div>
                  <i />
                  <span>
                    <small>{inventory?.from.code || value.fromLabel}</small>
                    <strong>{timeLabel(inventory?.from.departureAt)}</strong>
                    <p>{value.fromLabel}</p>
                    <small>{dateLabel(inventory?.from.departureAt, { weekday: 'short' })}</small>
                  </span>
                </div>
                <div>
                  <i />
                  <span>
                    <small>{inventory?.to.code || value.toLabel}</small>
                    <strong>{timeLabel(inventory?.to.arrivalAt)}</strong>
                    <p>{value.toLabel}</p>
                    <small>{dateLabel(inventory?.to.arrivalAt, { weekday: 'short' })}</small>
                  </span>
                </div>
              </div>
              <div
                className={`inventory-note ${inventory?.saleOpen && seats?.available ? '' : 'not-open'}`}
              >
                <span className="status-dot" />
                {inventory?.saleOpen
                  ? `${seats?.available ?? 0} seats available for this segment`
                  : 'This journey is not open for booking'}
              </div>
              <p className="small-muted">
                Checked directly with seat inventory. Availability can change until your reservation
                is confirmed.
              </p>
            </div>
            <div className="aside-note">
              <Leaf size={22} />
              <p>
                A seat for your journey.
                <br />
                Room for a few new memories.
              </p>
            </div>
          </aside>
        </div>
      )}
    </main>
  );
}

// A small envelope icon.
function MailIcon() {
  return (
    <svg
      width="23"
      height="23"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
    >
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <path d="m3 6 9 7 9-7" />
    </svg>
  );
}
