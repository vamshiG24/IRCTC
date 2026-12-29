import { useEffect, useId, useRef, useState } from 'react';
import { ArrowRight, ArrowRightLeft, CalendarDays, MapPin, Search, TrainFront } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { api, query } from '../lib/api';
import { localDate, travelClasses } from '../lib/format';
import { ErrorNotice } from './UI';

// A station field with suggestions and keyboard support. It waits 260 ms after typing, so not
// every letter sends a request.
function LocationInput({ label, value, onChange, placeholder, icon: Icon }) {
  const id = useId();
  const [text, setText] = useState(value?.label || '');
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState([]);
  const [status, setStatus] = useState('');
  const [active, setActive] = useState(-1);
  const box = useRef(null);
  // Shows the chosen station's name, for example after "swap" is pressed.
  useEffect(() => {
    if (value?.label) setText(value.label);
  }, [value?.label]);
  // Loads suggestions after a short pause in typing, and cancels the older request.
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();

    const timer = setTimeout(async () => {
      setStatus('Searching…');
      try {
        const result = await api(
          `/search/locations?${query({ q: value ? value.code || '' : text, limit: 6 })}`,
          { signal: controller.signal, refresh: false },
        );

        if (!controller.signal.aborted) {
          setResults(result.data);
          setStatus(result.data.length ? '' : 'No matching stations. Try a station code.');
          setActive(-1);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setResults([]);
          setStatus(error.message);
        }
      }
    }, 260);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [text, open, value?.value]);
  // Listens for clicks outside the field.
  useEffect(() => {
    // Closes the list when the user clicks somewhere else.
    const outside = (event) => {
      if (!box.current?.contains(event.target)) setOpen(false);
    };

    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, []);

  // Fills the field with the chosen suggestion.
  function select(item) {
    onChange({
      value: item.value,
      label: item.type === 'CITY' ? `${item.city} · All stations` : `${item.name} (${item.code})`,
      code: item.code,
    });
    setOpen(false);
    setActive(-1);
  }

  return (
    <div className="location-field" ref={box}>
      <label htmlFor={id} className="field-label">
        {label}
      </label>
      <div className="search-input-row">
        <Icon size={19} />
        <input
          id={id}
          value={text}
          placeholder={placeholder}
          autoComplete="off"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={`${id}-list`}
          aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined}
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            setText(event.target.value);
            onChange(null);
            setOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setOpen(false);
            if (!open) return;
            if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
              event.preventDefault();
              setActive((old) =>
                Math.max(
                  0,
                  Math.min(results.length - 1, old + (event.key === 'ArrowDown' ? 1 : -1)),
                ),
              );
            }

            if (event.key === 'Enter' && active >= 0 && results[active]) {
              event.preventDefault();
              select(results[active]);
            }
          }}
        />
      </div>
      <span className="field-hint">{value ? 'Station selected' : 'City or railway station'}</span>
      {open && (
        <div
          className="suggestions"
          id={`${id}-list`}
          role="listbox"
          aria-label={`${label} suggestions`}
        >
          {status && (
            <p className="suggestion-status" role="status">
              {status}
            </p>
          )}
          {!status &&
            results.map((item, index) => (
              <button
                type="button"
                role="option"
                aria-selected={active === index}
                id={`${id}-${index}`}
                key={`${item.type}-${item.value}`}
                className={active === index ? 'active' : ''}
                onClick={() => select(item)}
              >
                <span className="suggestion-icon">
                  {item.type === 'CITY' ? <MapPin size={18} /> : <TrainFront size={18} />}
                </span>
                <span>
                  <strong>{item.type === 'CITY' ? item.city : item.name}</strong>
                  <small>
                    {item.type === 'CITY'
                      ? `All ${item.stationCount} stations · ${item.state}`
                      : `${item.city} · ${item.code}`}
                  </small>
                </span>
              </button>
            ))}
        </div>
      )}
    </div>
  );
}

// The train search form, used on the home page and above the results.
export default function SearchForm({ initial = {}, compact = false }) {
  const navigate = useNavigate();

  const [from, setFrom] = useState(
    initial.from ? { value: initial.from, label: initial.fromLabel || initial.from } : null,
  );
  const [to, setTo] = useState(
    initial.to ? { value: initial.to, label: initial.toLabel || initial.to } : null,
  );

  const [date, setDate] = useState(initial.date || localDate(1));
  const [classCode, setClassCode] = useState(initial.classCode || '');
  const [error, setError] = useState('');

  // Checks the form and opens the results. The search goes into the URL, so it can be shared or
  // reloaded.
  function submit(event) {
    event.preventDefault();
    if (!from || !to) {
      setError('Choose both stations from the suggestions.');
      return;
    }

    if (from.value === to.value) {
      setError('Choose a different station for your destination.');
      return;
    }

    if (!date || date < localDate()) {
      setError('Choose today or a future travel date.');
      return;
    }

    setError('');
    navigate(
      `/trains?${query({ from: from.value, to: to.value, fromLabel: from.label, toLabel: to.label, date, classCode })}`,
    );
  }

  return (
    <section
      className={`search-panel ${compact ? 'search-compact' : ''}`}
      aria-label="Find a train"
    >
      {!compact && (
        <div className="search-tabs">
          <span className="search-tab-active">
            <TrainFront size={17} /> BOOK TICKET
          </span>
          <div className="search-subtitle">PNR-ready · Live seat inventory · IST timings</div>
        </div>
      )}
      <form onSubmit={submit}>
        <div className="search-fields">
          <LocationInput
            label="FROM"
            placeholder="Leaving from"
            value={from}
            onChange={setFrom}
            icon={MapPin}
          />
          <button
            type="button"
            className="swap-button"
            aria-label="Swap departure and destination"
            disabled={!from || !to}
            onClick={() => {
              setFrom(to);
              setTo(from);
            }}
          >
            <ArrowRightLeft size={16} />
          </button>
          <LocationInput
            label="TO"
            placeholder="Going to"
            value={to}
            onChange={setTo}
            icon={MapPin}
          />
          <div className="date-field">
            <label className="field-label" htmlFor={compact ? 'results-date' : 'home-date'}>
              DEPARTURE
            </label>
            <div className="search-input-row">
              <CalendarDays size={19} />
              <input
                id={compact ? 'results-date' : 'home-date'}
                type="date"
                min={localDate()}
                value={date}
                required
                onChange={(event) => setDate(event.target.value)}
              />
            </div>
            <span className="field-hint">Select travel date (IST)</span>
          </div>
          <div className="class-field">
            <label className="field-label" htmlFor={compact ? 'results-class' : 'home-class'}>
              TRAVEL CLASS
            </label>
            <select
              id={compact ? 'results-class' : 'home-class'}
              value={classCode}
              onChange={(event) => setClassCode(event.target.value)}
            >
              <option value="">All classes</option>
              {Object.entries(travelClasses).map(([code, label]) => (
                <option value={code} key={code}>
                  {label} ({code})
                </option>
              ))}
            </select>
            <span className="field-hint">Sleeper, AC &amp; Chair Car</span>
          </div>
          <button className="button button-saffron search-button" type="submit">
            <Search size={18} /> Search Trains
          </button>
        </div>
        <ErrorNotice>{error}</ErrorNotice>
      </form>
      {!compact && (
        <div className="quick-routes">
          <span>POPULAR ROUTES</span>
          {[
            ['New Delhi', 'NDLS', 'Jaipur', 'JP'],
            ['Mumbai', 'CSMT', 'Pune', 'PUNE'],
            ['Bengaluru', 'SBC', 'Chennai', 'MAS'],
          ].map(([a, fromCode, b, toCode]) => (
            <button
              key={fromCode}
              type="button"
              onClick={() => {
                setFrom({ value: fromCode, label: a });
                setTo({ value: toCode, label: b });
              }}
            >
              {a} <ArrowRight size={12} /> {b}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
