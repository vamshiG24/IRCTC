import { AlertCircle, ArrowRight, LoaderCircle, TrainFront, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useEffect, useRef } from 'react';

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
export function Button({ children, loading, className = '', ...props }) {
  return (
    <button className={`button ${className}`} {...props} disabled={props.disabled || loading}>
      {loading ? <LoaderCircle className="spin" size={18} /> : null}
      {children}
    </button>
  );
}
export function ErrorNotice({ children }) {
  return children ? (
    <div className="notice error-notice" role="alert">
      <AlertCircle size={19} />
      <span>{children}</span>
    </div>
  ) : null;
}
export function Loading({ children = 'Finding something good…' }) {
  return (
    <div className="loading-state" role="status">
      <LoaderCircle className="spin" size={26} />
      <p>{children}</p>
    </div>
  );
}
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
export function Modal({ title, children, onClose, className = '' }) {
  const dialog = useRef(null);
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
export function TextLink({ to, children, ...props }) {
  return (
    <Link to={to} className="text-link" {...props}>
      {children}
      <ArrowRight size={17} />
    </Link>
  );
}
