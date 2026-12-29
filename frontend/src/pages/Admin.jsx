import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Layers,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { api, query } from '../lib/api';
import { dateLabel, localDate, money, travelClasses } from '../lib/format';
import { Button, EmptyState, ErrorNotice, Loading, Modal } from '../components/UI';

const resources = {
  stations: 'Stations',
  trains: 'Trains',
  routes: 'Routes',
  'coach-types': 'Coach layouts',
  compositions: 'Compositions',
  schedules: 'Schedules',
  fares: 'Fare rules',
};

const days = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];

// Fares belong to the booking service; everything else is in the admin catalogue.
const endpoint = (resource) => (resource === 'fares' ? '/bookings/fares' : `/admin/${resource}`);

const baseFields = {
  stations: [
    ['code', 'Station code'],
    ['name', 'Station name'],
    ['city', 'City'],
    ['state', 'State'],
  ],
  trains: [
    ['trainNumber', 'Train number'],
    ['name', 'Train name'],
  ],
  routes: [
    ['routeCode', 'Route code'],
    ['name', 'Route name'],
    ['version', 'Version', 'number'],
  ],
  'coach-types': [
    ['code', 'Layout code'],
    ['name', 'Layout name'],
    ['layoutVersion', 'Version', 'number'],
  ],
  compositions: [['version', 'Version', 'number']],
  schedules: [
    ['version', 'Version', 'number'],
    ['originDepartureTime', 'Departure time', 'time'],
    ['validFrom', 'Operating from', 'date'],
    ['validUntil', 'Operating until', 'date'],
  ],
  fares: [
    ['basePaise', 'Base fare (paise)', 'number'],
    ['perKmPaise', 'Distance rate (paise/km)', 'number'],
    ['minimumPaise', 'Minimum fare (paise)', 'number'],
    ['taxBasisPoints', 'Tax (basis points)', 'number'],
    ['effectiveFrom', 'Effective from (blank means now)', 'datetime-local'],
  ],
};

// The form for creating a catalogue item. Its fields depend on the resource.
function Editor({ resource, onClose, onSaved }) {
  const [form, setForm] = useState({
    version: 1,
    layoutVersion: 1,
    trainType: 'EXPRESS',
    classCode: 'SL',
    basePaise: 500,
    perKmPaise: 100,
    minimumPaise: 100,
    taxBasisPoints: 0,
    effectiveFrom: '',
    validFrom: localDate(1),
    validUntil: localDate(30),
    originDepartureTime: '10:00',
    trainId: '',
    routeId: '',
    compositionId: '',
  });

  const [rows, setRows] = useState([]);
  const [catalog, setCatalog] = useState({});
  const [runningDays, setRunningDays] = useState(days);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [fetching, setFetching] = useState(true);

  // Loads the choices for the dropdowns, such as the stations for a new route.
  useEffect(() => {
    let active = true;

    const needs =
      {
        routes: ['stations'],
        compositions: ['trains', 'coach-types'],
        schedules: ['trains', 'routes', 'compositions'],
      }[resource] || [];

    Promise.all(needs.map(async (name) => [name, (await api(`/admin/${name}?limit=100`)).data]))
      .then((entries) => {
        if (active) setCatalog(Object.fromEntries(entries));
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setFetching(false);
      });
    return () => {
      active = false;
    };
  }, [resource]);

  // Loads the stops of a route and suggests a timetable for them.
  async function chooseRoute(id) {
    setForm((v) => ({ ...v, routeId: id }));
    if (!id) {
      setRows([]);
      return;
    }

    try {
      const result = await api(`/admin/routes/${id}`);
      setRows(
        result.data.stops.map((stop, index, array) => ({
          routeStopId: stop.id,
          label: stop.station?.name || stop.station?.code || `Stop ${index + 1}`,
          arrivalOffsetMinutes: index === 0 ? '' : index * 60,
          departureOffsetMinutes: index === array.length - 1 ? '' : index * 60 + (index ? 5 : 0),
        })),
      );
    } catch (e) {
      setError(e.message);
    }
  }

  // Changes one field.
  function update(key, value) {
    setForm((v) => ({ ...v, [key]: value }));
  }

  // Changes one value in one row, such as the arrival time of a stop.
  function rowChange(index, key, value) {
    setRows((list) => list.map((row, i) => (i === index ? { ...row, [key]: value } : row)));
  }

  // Turns the form into the request that the API expects, and sends it.
  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      let body = Object.fromEntries(
        baseFields[resource].map(([key, , type]) => [
          key,
          type === 'number' ? Number(form[key] || 0) : form[key] || '',
        ]),
      );
      if (resource === 'stations') body.timezone = 'Asia/Kolkata';
      if (resource === 'trains') body.trainType = form.trainType;
      if (resource === 'routes') {
        body.stops = rows.map((r, i) => ({
          stationId: r.stationId,
          stopSequence: i + 1,
          distanceFromOriginMeters: Math.round(Number(r.distanceKm || 0) * 1000),
        }));
      }

      if (resource === 'coach-types') {
        Object.assign(body, {
          classCode: form.classCode,
          seats: rows.map((r) => ({
            seatNumber: r.seatNumber,
            seatType: r.seatType || 'SEAT',
            isBookable: r.isBookable !== false,
          })),
        });
      }

      if (resource === 'compositions') {
        Object.assign(body, {
          trainId: form.trainId,
          coaches: rows.map((r, i) => ({
            coachTypeId: r.coachTypeId,
            coachCode: r.coachCode,
            position: i + 1,
          })),
        });
      }

      if (resource === 'schedules') {
        Object.assign(body, {
          trainId: form.trainId,
          routeId: form.routeId,
          compositionId: form.compositionId,
          validUntil: form.validUntil || null,
          runningDays,
          timings: rows.map((r) => ({
            routeStopId: r.routeStopId,
            arrivalOffsetMinutes:
              r.arrivalOffsetMinutes === '' ? null : Number(r.arrivalOffsetMinutes),
            departureOffsetMinutes:
              r.departureOffsetMinutes === '' ? null : Number(r.departureOffsetMinutes),
          })),
        });
      }

      if (resource === 'fares') {
        Object.assign(body, {
          classCode: form.classCode,
          effectiveFrom: form.effectiveFrom
            ? new Date(form.effectiveFrom).toISOString()
            : new Date().toISOString(),
        });
      }

      await api(endpoint(resource), { method: 'POST', body });
      onSaved();
    } catch (e) {
      setError(
        [e.message, ...(e.details || []).map((d) => `${d.field}: ${d.message}`)].join(' · '),
      );
    } finally {
      setBusy(false);
    }
  }

  // Draws a dropdown of existing items.
  function select(name, label, list, value, onChange) {
    return (
      <label>
        {label}
        <select required value={value || ''} onChange={(e) => onChange(e.target.value)}>
          <option value="">Choose {label.toLowerCase()}</option>
          {list.map((item) => (
            <option value={item.id} key={item.id}>
              {item.name || item.trainNumber || `Version ${item.version}`}{' '}
              {item.code ? `(${item.code})` : ''}
              {item.status ? ` · ${item.status}` : ''}
            </option>
          ))}
        </select>
      </label>
    );
  }

  return (
    <Modal
      title={`Add ${resources[resource].toLowerCase()}`}
      onClose={() => {
        if (!busy) onClose();
      }}
      className="admin-editor"
    >
      <ErrorNotice>{error}</ErrorNotice>
      {fetching ? (
        <Loading>Loading catalogue options…</Loading>
      ) : (
        <form className="admin-form" onSubmit={submit}>
          <div className="form-row admin-fields">
            {baseFields[resource].map(([key, label, type = 'text']) => (
              <label key={key}>
                {label}
                <input
                  required={!['validUntil', 'effectiveFrom'].includes(key)}
                  name={key}
                  type={type}
                  min={
                    type === 'number' ? (key.toLowerCase().includes('version') ? 1 : 0) : undefined
                  }
                  value={form[key] ?? ''}
                  onChange={(e) => update(key, e.target.value)}
                />
              </label>
            ))}
          </div>
          {resource === 'trains' && (
            <label>
              Train type
              <select value={form.trainType} onChange={(e) => update('trainType', e.target.value)}>
                {['EXPRESS', 'SUPERFAST', 'PASSENGER', 'INTERCITY', 'SUBURBAN', 'OTHER'].map(
                  (v) => (
                    <option key={v}>{v}</option>
                  ),
                )}
              </select>
            </label>
          )}
          {['coach-types', 'fares'].includes(resource) && (
            <label>
              Travel class
              <select value={form.classCode} onChange={(e) => update('classCode', e.target.value)}>
                {Object.entries(travelClasses).map(([key, value]) => (
                  <option value={key} key={key}>
                    {value} ({key})
                  </option>
                ))}
              </select>
            </label>
          )}
          {['compositions', 'schedules'].includes(resource) &&
            select('trainId', 'Train', catalog.trains || [], form.trainId, (value) => {
              update('trainId', value);
              update('compositionId', '');
            })}
          {resource === 'schedules' && (
            <>
              <div className="form-row">
                {select(
                  'routeId',
                  'Route',
                  (catalog.routes || []).filter((v) => v.status === 'PUBLISHED'),
                  form.routeId,
                  chooseRoute,
                )}
                {select(
                  'compositionId',
                  'Composition',
                  (catalog.compositions || []).filter(
                    (v) => v.trainId === form.trainId && v.status === 'PUBLISHED',
                  ),
                  form.compositionId,
                  (value) => update('compositionId', value),
                )}
              </div>
              <fieldset className="days-field">
                <legend>Running days</legend>
                {days.map((day) => (
                  <label key={day}>
                    <input
                      type="checkbox"
                      checked={runningDays.includes(day)}
                      onChange={(e) =>
                        setRunningDays((values) =>
                          e.target.checked ? [...values, day] : values.filter((v) => v !== day),
                        )
                      }
                    />
                    {day.slice(0, 3)}
                  </label>
                ))}
              </fieldset>
            </>
          )}
          {['routes', 'coach-types', 'compositions', 'schedules'].includes(resource) && (
            <div className="admin-child-rows">
              <h3>
                {resource === 'routes'
                  ? 'Ordered stops'
                  : resource === 'coach-types'
                    ? 'Seats / berths'
                    : resource === 'compositions'
                      ? 'Coach arrangement'
                      : 'Stop timings (minutes after departure)'}
              </h3>
              {rows.map((row, index) => (
                <div key={index} className="admin-child-row">
                  <b>{index + 1}</b>
                  {resource === 'routes' && (
                    <>
                      {select(
                        'stationId',
                        'Station',
                        catalog.stations || [],
                        row.stationId,
                        (value) => rowChange(index, 'stationId', value),
                      )}
                      <label>
                        Distance from origin (km)
                        <input
                          type="number"
                          min="0"
                          step="0.001"
                          required
                          value={row.distanceKm ?? ''}
                          onChange={(e) => rowChange(index, 'distanceKm', e.target.value)}
                        />
                      </label>
                    </>
                  )}
                  {resource === 'coach-types' && (
                    <>
                      <label>
                        Seat number
                        <input
                          required
                          value={row.seatNumber || ''}
                          onChange={(e) => rowChange(index, 'seatNumber', e.target.value)}
                        />
                      </label>
                      <label>
                        Seat type
                        <select
                          value={row.seatType || 'SEAT'}
                          onChange={(e) => rowChange(index, 'seatType', e.target.value)}
                        >
                          {['SEAT', 'LOWER', 'MIDDLE', 'UPPER', 'SIDE_LOWER', 'SIDE_UPPER'].map(
                            (v) => (
                              <option key={v}>{v}</option>
                            ),
                          )}
                        </select>
                      </label>
                    </>
                  )}
                  {resource === 'compositions' && (
                    <>
                      {select(
                        'coachTypeId',
                        'Published layout',
                        (catalog['coach-types'] || []).filter((v) => v.status === 'PUBLISHED'),
                        row.coachTypeId,
                        (value) => rowChange(index, 'coachTypeId', value),
                      )}
                      <label>
                        Coach code
                        <input
                          required
                          placeholder="S1"
                          value={row.coachCode || ''}
                          onChange={(e) => rowChange(index, 'coachCode', e.target.value)}
                        />
                      </label>
                    </>
                  )}
                  {resource === 'schedules' && (
                    <>
                      <span className="timing-stop">{row.label}</span>
                      {['arrivalOffsetMinutes', 'departureOffsetMinutes'].map((key) => (
                        <label key={key}>
                          {key.startsWith('arrival') ? 'Arrival' : 'Departure'}
                          <input
                            type="number"
                            min="0"
                            placeholder="Not applicable"
                            value={row[key]}
                            onChange={(e) => rowChange(index, key, e.target.value)}
                          />
                        </label>
                      ))}
                    </>
                  )}
                  {resource !== 'schedules' && (
                    <button
                      className="icon-button"
                      type="button"
                      aria-label={`Remove row ${index + 1}`}
                      onClick={() => setRows((list) => list.filter((_, i) => i !== index))}
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </div>
              ))}
              {resource !== 'schedules' && (
                <button
                  type="button"
                  className="add-traveller"
                  onClick={() =>
                    setRows((values) => [...values, { distanceKm: 0, seatType: 'SEAT' }])
                  }
                >
                  <Plus size={16} />
                  Add row
                </button>
              )}
            </div>
          )}
          <p className="small-muted">
            {resource === 'fares'
              ? 'Creates an immutable project fare version. 100 paise = ₹1; 500 basis points = 5% tax.'
              : 'Versioned resources are saved as drafts. Publish valid drafts from the catalogue to make them available.'}
          </p>
          <div className="modal-actions">
            <Button type="button" className="button-outline" disabled={busy} onClick={onClose}>
              Close
            </Button>
            <Button loading={busy}>
              Save {resource === 'fares' ? 'fare rule' : 'to catalogue'}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

// The admin page: lists catalogue items and publishes or archives them.
export default function Admin() {
  const [resource, setResource] = useState('stations');
  const [response, setResponse] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [page, setPage] = useState(1);
  const [editor, setEditor] = useState(false);
  const [action, setAction] = useState(null);
  const [busy, setBusy] = useState(false);

  // Loads the current list. Changing the tab or page cancels the previous request.
  useEffect(() => {
    const controller = new AbortController();
    setResponse(null);
    setError('');
    api(endpoint(resource) + (resource === 'fares' ? '' : `?${query({ page, limit: 15 })}`), {
      signal: controller.signal,
    })
      .then((result) => {
        if (!controller.signal.aborted) setResponse(result);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [resource, page, refresh]);

  // Publishes or archives the chosen item. The revision stops it from acting on an outdated page.
  async function perform() {
    setBusy(true);
    setError('');
    try {
      await api(`/admin/${resource}/${action.row.id}/${action.verb}`, {
        method: 'POST',
        body: { expectedRevision: action.row.revision },
      });
      setNotice(
        `Catalogue ${action.verb === 'publish' ? 'published' : 'archived'}. Search and inventory will update shortly.`,
      );
      setAction(null);
      setRefresh((v) => v + 1);
    } catch (e) {
      setAction(null);
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="container page-main">
      <div className="page-title page-title-actions">
        <div>
          <span className="eyebrow">KEEP THE JOURNEYS MOVING</span>
          <h1>
            Railway studio<span className="brand-dot">.</span>
          </h1>
          <p>Manage your stations, trains, schedules and project fares.</p>
        </div>
        <span className="admin-badge">
          <ShieldIcon />
          ADMIN WORKSPACE
        </span>
      </div>
      <div className="admin-tabs">
        {Object.entries(resources).map(([key, label]) => (
          <button
            key={key}
            className={resource === key ? 'active' : ''}
            onClick={() => {
              setResource(key);
              setPage(1);
              setNotice('');
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <ErrorNotice>{error}</ErrorNotice>
      {notice && (
        <div className="notice success-notice">
          <CheckCircle2 size={18} />
          {notice}
        </div>
      )}
      <section className="panel admin-panel">
        <div className="panel-heading">
          <div>
            <h2>{resources[resource]}</h2>
            <p>
              {resource === 'fares'
                ? 'Latest 100 immutable fare versions.'
                : `${response?.pagination?.total ?? 'Your'} catalogue records`}
            </p>
          </div>
          <div className="admin-toolbar">
            <button
              className="icon-button"
              aria-label="Refresh catalogue"
              onClick={() => setRefresh((v) => v + 1)}
            >
              <RefreshCw size={17} />
            </button>
            <Button onClick={() => setEditor(true)}>
              <Plus size={17} />
              Add new
            </Button>
          </div>
        </div>
        {!response && !error && <Loading>Opening your railway studio…</Loading>}
        {response?.data.length === 0 && (
          <EmptyState
            title={`Your ${resources[resource].toLowerCase()} start here`}
            action={
              <Button className="button-outline" onClick={() => setEditor(true)}>
                <Plus size={16} />
                Add the first one
              </Button>
            }
          >
            Create a catalogue record to get things moving.
          </EmptyState>
        )}
        {!!response?.data.length && (
          <div className="table-scroll">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>{resource === 'fares' ? 'Travel class' : 'Name / reference'}</th>
                  <th>{resource === 'fares' ? 'Rate per km' : 'Code / version'}</th>
                  <th>{resource === 'fares' ? 'Effective from' : 'Status'}</th>
                  <th>{resource === 'fares' ? 'Minimum fare' : 'Actions'}</th>
                </tr>
              </thead>
              <tbody>
                {response.data.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <strong>
                        {row.name ||
                          row.train?.name ||
                          row.classCode ||
                          `Train ${row.trainNumber || row.trainId?.slice(0, 8) || 'configuration'}`}
                      </strong>
                      <small>{row.city || row.id.slice(0, 8)}</small>
                    </td>
                    <td>
                      {resource === 'fares'
                        ? money(row.perKmPaise)
                        : row.code ||
                          row.trainNumber ||
                          row.routeCode ||
                          `v${row.version || row.layoutVersion || 1}`}
                    </td>
                    <td>
                      {resource === 'fares' ? (
                        dateLabel(row.effectiveFrom, { hour: '2-digit', minute: '2-digit' })
                      ) : (
                        <span
                          className={`status-pill ${row.status === 'PUBLISHED' || row.isActive ? 'status-confirmed' : ''}`}
                        >
                          {row.status || (row.isActive ? 'Active' : 'Inactive')}
                        </span>
                      )}
                    </td>
                    <td>
                      {resource === 'fares' ? (
                        money(row.minimumPaise)
                      ) : row.status === 'DRAFT' ? (
                        <button
                          className="text-button"
                          onClick={() => setAction({ row, verb: 'publish' })}
                        >
                          Publish draft
                        </button>
                      ) : row.status === 'PUBLISHED' ? (
                        <button
                          className="text-button"
                          onClick={() => setAction({ row, verb: 'archive' })}
                        >
                          Archive
                        </button>
                      ) : (
                        <span className="small-muted">Saved</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {response?.pagination?.total > 15 && (
          <div className="pagination">
            <Button
              className="button-outline"
              disabled={page === 1}
              onClick={() => setPage(page - 1)}
            >
              <ChevronLeft size={15} />
              Previous
            </Button>
            <span>Page {page}</span>
            <Button
              className="button-outline"
              disabled={page * 15 >= response.pagination.total}
              onClick={() => setPage(page + 1)}
            >
              Next
              <ChevronRight size={15} />
            </Button>
          </div>
        )}
      </section>
      <p className="small-muted admin-help">
        Suggested setup: stations → train → route → coach layout → composition → schedule → fare
        rule. Publish each configuration before using it in a schedule.
      </p>
      {editor && (
        <Editor
          resource={resource}
          onClose={() => setEditor(false)}
          onSaved={() => {
            setEditor(false);
            setNotice('Saved. Your catalogue is up to date.');
            setRefresh((v) => v + 1);
          }}
        />
      )}
      {action && (
        <Modal
          title={`${action.verb === 'publish' ? 'Publish' : 'Archive'} this configuration?`}
          onClose={() => {
            if (!busy) setAction(null);
          }}
        >
          <p>
            {action.verb === 'publish'
              ? 'The configuration becomes available for downstream schedules, search and seat inventory. Published versions cannot be edited.'
              : 'This configuration will be archived. The backend checks whether it can safely be changed.'}
          </p>
          <div className="modal-actions">
            <Button className="button-outline" onClick={() => setAction(null)} disabled={busy}>
              Keep as is
            </Button>
            <Button loading={busy} onClick={perform}>
              {action.verb === 'publish' ? 'Publish configuration' : 'Archive configuration'}
            </Button>
          </div>
        </Modal>
      )}
    </main>
  );
}

// The icon beside the page title.
function ShieldIcon() {
  return <Layers size={15} />;
}
