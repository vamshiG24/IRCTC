import { AlertCircle, ArrowRight, LoaderCircle, TrainFront, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useEffect, useRef } from 'react';

// The logo, which links to the home page.
export function Brand({ light = false }) {
  return (
    <Link to="/" className={`brand ${light ? 'brand-light' : ''}`} aria-label="IRCTC Demo home">
      <span className="brand-mark">
        <TrainFront size={22} strokeWidth={2.1} />
      </span>
      <span className="brand-text">
        <span className="brand-name">
          IRCTC<span className="brand-dot">.</span>
          <span className="brand-demo-tag">DEMO</span>
        </span>
        <small>NEXT-GEN e-TICKETING</small>
      </span>
    </Link>
  );
}

// A button that shows a spinner and cannot be clicked while loading.
export function Button({ children, loading, className = '', ...props }) {
  return (
    <button className={`button ${className}`} {...props} disabled={props.disabled || loading}>
      {loading ? <LoaderCircle className="spin" size={18} /> : null}
      {children}
    </button>
  );
}

// A red error message. Shows nothing when there is no error.
export function ErrorNotice({ children }) {
  return children ? (
    <div className="notice error-notice" role="alert">
      <AlertCircle size={19} />
      <span>{children}</span>
    </div>
  ) : null;
}

// A spinner with a message.
export function Loading({ children = 'Finding something good…' }) {
  return (
    <div className="loading-state" role="status">
      <LoaderCircle className="spin" size={26} />
      <p>{children}</p>
    </div>
  );
}

// Shown when a list has nothing in it.
export function EmptyState({ title, children, action }) {
  return (
    <div className="empty-state">
      <div className="empty-icon">
        <TrainFront size={34} />
      </div>
      <h2>{title}</h2>
      <p>{children}</p>
      {action}
    </div>
  );
}

// A dialog using the browser's own <dialog>, which keeps keyboard focus inside. Focus returns to
// the previous element when it closes.
export function Modal({ title, children, onClose, className = '' }) {
  const dialog = useRef(null);
  // Opens the dialog and stops the page behind it from scrolling. Closing puts the focus back.
  useEffect(() => {
    const previous = document.activeElement;
    const element = dialog.current;
    element.showModal();
    const old = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      element.close();
      document.body.style.overflow = old;
      previous?.focus();
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      className={`modal ${className}`}
      aria-labelledby="modal-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialog.current) onClose();
      }}
    >
      <div className="modal-inner">
        <button className="icon-button modal-close" aria-label="Close dialog" onClick={onClose}>
          <X />
        </button>
        <h2 id="modal-title">{title}</h2>
        {children}
      </div>
    </dialog>
  );
}

// A text link with an arrow.
export function TextLink({ to, children, ...props }) {
  return (
    <Link to={to} className="text-link" {...props}>
      {children}
      <ArrowRight size={17} />
    </Link>
  );
}
