import { useState } from 'react';
import { Check, LockKeyhole, RefreshCw, TrainFront, X } from 'lucide-react';
import { timeLabel } from '../lib/format';

// Turns SIDE_LOWER into "side lower".
const seatType = (value) => value.toLowerCase().replaceAll('_', ' ');

// Shows the seats of one coach. Colours show which are free, held or booked.
export default function SeatMap({
  inventory,
  passengers,
  selected,
  onSelect,
  onRefresh,
  refreshing,
  disabled,
}) {
  const [coachCode, setCoachCode] = useState('');
  const coaches = inventory?.coaches || [];
  const coach = coaches.find((item) => item.coachCode === coachCode) || coaches[0];

  const allSeats = new Map(
    coaches.flatMap((item) =>
      item.seats.map((seat) => [seat.seatId, { ...seat, coachCode: item.coachCode }]),
    ),
  );

  return (
    <section className="seat-map" aria-labelledby="seat-map-title">
      <div className="seat-map-heading">
        <div>
          <h2 id="seat-map-title">Select Your Seats</h2>
          <p>
            Coach availability for {inventory?.from.code} → {inventory?.to.code} only.
          </p>
        </div>
        <button
          type="button"
          className="button button-outline seat-map-refresh"
          onClick={onRefresh}
          disabled={refreshing || disabled}
          aria-label="Refresh seat map"
        >
          <RefreshCw size={15} className={refreshing ? 'spin' : ''} />
          Refresh
        </button>
      </div>
      <ul className="seat-map-legend" aria-label="Seat status legend">
        <li>
          <i className="seat-available" />
          Available
        </li>
        <li>
          <i className="seat-selected">
            <Check size={11} />
          </i>
          Selected
        </li>
        <li>
          <i className="seat-locked">
            <LockKeyhole size={10} />
          </i>
          Locked
        </li>
        <li>
          <i className="seat-booked">
            <X size={11} />
          </i>
          Booked
        </li>
        <li>
          <i className="seat-unavailable" />
          Not bookable
        </li>
      </ul>
      {!!coaches.length && (
        <div className="seat-coaches" aria-label="Choose coach">
          {coaches.map((item) => (
            <button
              key={item.coachCode}
              type="button"
              aria-pressed={coach === item}
              onClick={() => setCoachCode(item.coachCode)}
            >
              <TrainFront size={16} />
              <strong>{item.coachCode}</strong>
              <small>{item.seats.filter((seat) => seat.selectable).length} free</small>
            </button>
          ))}
        </div>
      )}
      {coach ? (
        <div className="seat-coach-layout" aria-label={`Seats in coach ${coach.coachCode}`}>
          <div className="seat-coach-caption">
            <span>COACH {coach.coachCode}</span>
            <span>
              Choose {passengers.length} seat{passengers.length === 1 ? '' : 's'}
            </span>
          </div>
          <div className="seat-grid">
            {coach.seats.map((seat) => {
              const index = selected.indexOf(seat.seatId);
              const picked = index !== -1;

              const status =
                seat.booked && seat.locked
                  ? 'Booked and locked on different parts of this segment'
                  : seat.status.toLowerCase();

              return (
                <button
                  key={seat.seatId}
                  type="button"
                  className={`seat-tile seat-${picked ? 'selected' : seat.status.toLowerCase()}`}
                  disabled={
                    disabled ||
                    (!picked && (!seat.selectable || selected.length >= passengers.length))
                  }
                  aria-pressed={picked}
                  aria-label={`Coach ${coach.coachCode}, seat ${seat.seatNumber}, ${seatType(seat.seatType)}, ${picked ? `selected for traveller ${index + 1}` : status}`}
                  title={`${seatType(seat.seatType)} · ${status}`}
                  onClick={() => onSelect(seat.seatId)}
                >
                  <span className="seat-tile-number">
                    {seat.seatNumber}
                    {picked ? (
                      <Check size={14} />
                    ) : seat.status === 'LOCKED' ? (
                      <LockKeyhole size={13} />
                    ) : seat.status === 'BOOKED' ? (
                      <X size={14} />
                    ) : null}
                  </span>
                  <small>{seatType(seat.seatType)}</small>
                  <span className="seat-tile-status">
                    {picked
                      ? `Traveller ${index + 1}`
                      : status === 'Booked and locked on different parts of this segment'
                        ? 'Booked + locked'
                        : seat.status === 'UNAVAILABLE'
                          ? 'Not bookable'
                          : status}
                  </span>
                </button>
              );
            })}
          </div>
          <p className="seat-layout-note">
            Layout positions are illustrative. Seat numbers and berth types come from this coach.
          </p>
        </div>
      ) : (
        <p className="small-muted">No seats are configured for this class.</p>
      )}
      <div className="seat-selection-summary" role="status">
        <strong>
          {selected.length} of {passengers.length} seats selected
        </strong>
        {selected.length > 0 && (
          <ol>
            {selected.map((id, index) => {
              const seat = allSeats.get(id);
              return (
                <li key={id}>
                  {passengers[index]?.name || `Traveller ${index + 1}`}
                  <span>
                    {seat?.coachCode} · {seat?.seatNumber}
                  </span>
                  <button
                    type="button"
                    className="icon-button"
                    disabled={disabled}
                    aria-label={`Remove selected seat ${seat?.coachCode} ${seat?.seatNumber}`}
                    onClick={() => onSelect(id)}
                  >
                    <X size={14} />
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </div>
      <p className="seat-map-note">
        Updates every 5 seconds{inventory?.asOf ? ` · Checked ${timeLabel(inventory.asOf)}` : ''}.
        Seats are locked only after you reserve. Another passenger may reserve them before you.
      </p>
    </section>
  );
}
