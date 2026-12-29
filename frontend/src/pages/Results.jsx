import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowRight,
  ArrowUpDown,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  Filter,
  RefreshCw,
  TrainFront,
} from 'lucide-react';
import SearchForm from '../components/SearchForm';
import { Button, EmptyState, ErrorNotice, Loading } from '../components/UI';
import { api, query } from '../lib/api';
import { dateLabel, duration, timeLabel, travelClasses } from '../lib/format';

// The search results. The search comes from the URL; sorting happens in the browser.
export default function Results() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [response, setResponse] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [sort, setSort] = useState('departure');
  const [departure, setDeparture] = useState('all');
  const values = Object.fromEntries(params);

  const request = query({
    from: values.from,
    to: values.to,
    date: values.date,
    classCode: values.classCode,
    page: values.page || 1,
    limit: 10,
    journeyPage: values.journeyPage || 1,
  });

  const complete = values.from && values.to && values.date;
  // Searches again when the URL changes, and cancels the previous search.
  useEffect(() => {
    if (!complete) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setResponse(null);
    api(`/search/trains?${request}`, { signal: controller.signal, refresh: false })
      .then((data) => {
        if (!controller.signal.aborted) setResponse(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [request, refresh, complete]);

  // Filters by departure time and sorts, without asking the server again.
  const journeys = useMemo(() => {
    const rows = (response?.data || []).flatMap((train) =>
      train.journeys.map((journey) => ({ ...train, journey })),
    );
    const filtered = rows.filter(({ journey }) => {
      const hour = Number(timeLabel(journey.from.departure).split(':')[0]);
      return (
        departure === 'all' ||
        (departure === 'morning'
          ? hour < 12
          : departure === 'afternoon'
            ? hour >= 12 && hour < 18
            : hour >= 18)
      );
    });

    return filtered.sort((a, b) =>
      sort === 'duration'
        ? a.journey.durationMinutes - b.journey.durationMinutes
        : Date.parse(a.journey.from.departure) - Date.parse(b.journey.from.departure),
    );
  }, [response, departure, sort]);

  // Opens the booking page for a train and class.
  function choose(train, journey, classCode) {
    navigate(
      `/book?${query({
        scheduleId: train.scheduleId,
        originDate: journey.originDate,
        fromSequence: journey.from.stopSequence,
        toSequence: journey.to.stopSequence,
        classCode,
        trainName: train.train.name,
        fromLabel: journey.from.name,
        toLabel: journey.to.name,
      })}`,
    );
  }

  // Opens another page of results.
  function page(value) {
    const next = new URLSearchParams(params);
    next.set('page', value);
    next.delete('journeyPage');
    setParams(next);
  }

  return (
    <main className="container page-main">
      <div className="page-title">
        <span className="eyebrow">TRAIN SEARCH RESULTS</span>
        <h1>
          {complete ? (
            <>
              {values.fromLabel || values.from} <ArrowRight size={26} />{' '}
              {values.toLabel || values.to}
            </>
          ) : (
            'Search Trains'
          )}
        </h1>
        <p>
          {complete
            ? `${dateLabel(values.date, { weekday: 'long' })} · All times displayed in IST.`
            : 'Choose your origin, destination, and travel date below.'}
        </p>
      </div>
      <SearchForm
        key={`${values.from}-${values.to}-${values.date}-${values.classCode}`}
        initial={values}
        compact
      />
      {!complete ? (
        <EmptyState title="A world of journeys awaits">
          Choose your departure, destination and travel date above.
        </EmptyState>
      ) : (
        <div className="results-layout">
          <aside className="filter-panel">
            <div className="filter-title">
              <Filter size={17} />
              <h2>Filter Results</h2>
            </div>
            <div className="filter-group">
              <h3>Departure time</h3>
              {[
                ['all', 'Any time'],
                ['morning', 'Before 12 PM'],
                ['afternoon', '12 PM – 6 PM'],
                ['evening', 'After 6 PM'],
              ].map(([value, label]) => (
                <label key={value} className="radio-row">
                  <input
                    type="radio"
                    name="departure"
                    value={value}
                    checked={departure === value}
                    onChange={() => setDeparture(value)}
                  />
                  {label}
                </label>
              ))}
            </div>
            <div className="filter-tip">
              <TrainFront size={22} />
              <h3>Live Seat Check</h3>
              <p>Exact berth availability is verified again with Inventory before hold.</p>
            </div>
            <p className="small-muted">
              Seat counts are cached. We check with Inventory before reserving your seats.
            </p>
          </aside>
          <section className="results-content" aria-live="polite">
            <div className="results-toolbar">
              <div>
                <strong>
                  {loading ? 'Finding your trains…' : `${journeys.length} journey options`}
                </strong>
                <small>
                  {response?.pagination.total
                    ? `${response.pagination.total} matching train schedules`
                    : 'Make room for a new adventure.'}
                </small>
              </div>
              <label className="sort-select">
                <ArrowUpDown size={15} />
                <span className="sr-only">Sort journeys</span>
                <select value={sort} onChange={(event) => setSort(event.target.value)}>
                  <option value="departure">Departure time</option>
                  <option value="duration">Fastest journey</option>
                </select>
              </label>
              <button
                className="icon-button"
                aria-label="Refresh search results"
                onClick={() => setRefresh((v) => v + 1)}
              >
                <RefreshCw size={17} />
              </button>
            </div>
            <ErrorNotice>{error}</ErrorNotice>
            {error && (
              <Button className="button-outline" onClick={() => setRefresh((v) => v + 1)}>
                Try again
              </Button>
            )}
            {loading && <Loading>Finding the right train for you…</Loading>}
            {!loading && response && !journeys.length && (
              <EmptyState
                title={
                  departure === 'all'
                    ? 'No trains on this route just yet'
                    : 'No journeys match this filter'
                }
                action={
                  departure !== 'all' && (
                    <Button className="button-outline" onClick={() => setDeparture('all')}>
                      Show all times
                    </Button>
                  )
                }
              >
                {departure === 'all'
                  ? 'Try another date or nearby station. Only published schedules appear here.'
                  : 'Choose another departure time to see more options.'}
              </EmptyState>
            )}
            {journeys.map(({ journey, ...train }) => (
              <article key={journey.id} className="train-card">
                <div className="train-card-top">
                  <div className="train-card-icon">
                    <TrainFront size={21} />
                  </div>
                  <div>
                    <span className="train-number">
                      #{train.train.trainNumber}{' '}
                      <span>· {train.train.trainType.replaceAll('_', ' ')}</span>
                    </span>
                    <h2>{train.train.name}</h2>
                  </div>
                  <span className="subtle-tag">
                    <CalendarDays size={13} />
                    {dateLabel(journey.from.departure)}
                  </span>
                </div>
                <div className="train-times">
                  <div>
                    <strong>{timeLabel(journey.from.departure)}</strong>
                    <span>{journey.from.code}</span>
                    <small>{journey.from.name}</small>
                  </div>
                  <div className="journey-line">
                    <span>{duration(journey.durationMinutes)}</span>
                    <div>
                      <i />
                      <span />
                      <TrainFront size={16} />
                      <span />
                      <i />
                    </div>
                    <small>{journey.distanceKm} km · Direct journey</small>
                  </div>
                  <div className="arrival-time">
                    <strong>{timeLabel(journey.to.arrival)}</strong>
                    <span>{journey.to.code}</span>
                    <small>
                      {journey.to.name} · {dateLabel(journey.to.arrival)}
                    </small>
                  </div>
                </div>
                <div className="class-options">
                  {(
                    journey.availability?.classes ||
                    train.classes.map((classCode) => ({
                      classCode,
                      available: null,
                      status: 'PENDING',
                    }))
                  ).map((item) => {
                    const available = item.status === 'CACHED' && item.available != null;

                    const closed =
                      ['CANCELLED', 'DEPARTED', 'CLOSED'].includes(item.status) ||
                      (available && item.available === 0);

                    return (
                      <button
                        key={item.classCode}
                        className="class-option"
                        disabled={closed}
                        onClick={() => choose(train, journey, item.classCode)}
                      >
                        <span>
                          <strong>{item.classCode}</strong>
                          <small>{travelClasses[item.classCode]}</small>
                        </span>
                        <span
                          className={
                            closed
                              ? 'seat-unavailable'
                              : available
                                ? 'seat-available'
                                : 'seat-pending'
                          }
                        >
                          {closed
                            ? item.status === 'CANCELLED'
                              ? 'Cancelled'
                              : 'Not available'
                            : available
                              ? `${item.available} seats available`
                              : 'Check availability'}
                          {!closed && <ArrowRight size={13} />}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <div className="train-card-bottom">
                  <span>
                    <Check size={13} /> Availability checked again before booking
                  </span>
                  <span>Times in IST</span>
                </div>
              </article>
            ))}
            {!!response?.data?.some((row) => row.journeyPagination.total > 20) && (
              <div className="pagination">
                <Button
                  className="button-outline"
                  disabled={Number(values.journeyPage || 1) === 1}
                  onClick={() => {
                    const next = new URLSearchParams(params);
                    next.set('journeyPage', Number(values.journeyPage || 1) - 1);
                    setParams(next);
                  }}
                >
                  Previous station pairs
                </Button>
                <Button
                  className="button-outline"
                  onClick={() => {
                    const next = new URLSearchParams(params);
                    next.set('journeyPage', Number(values.journeyPage || 1) + 1);
                    setParams(next);
                  }}
                >
                  More station pairs
                </Button>
              </div>
            )}
            {response?.pagination.total > 10 && (
              <div className="pagination">
                <Button
                  className="button-outline"
                  disabled={Number(values.page || 1) === 1}
                  onClick={() => page(Number(values.page || 1) - 1)}
                >
                  <ChevronLeft size={16} /> Previous
                </Button>
                <span>
                  Page {values.page || 1} of {Math.ceil(response.pagination.total / 10)}
                </span>
                <Button
                  className="button-outline"
                  disabled={Number(values.page || 1) * 10 >= response.pagination.total}
                  onClick={() => page(Number(values.page || 1) + 1)}
                >
                  Next <ChevronRight size={16} />
                </Button>
              </div>
            )}
          </section>
        </div>
      )}
    </main>
  );
}
