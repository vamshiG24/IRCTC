import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { Button } from './UI';

let googleScript;

// Loads Google's script once, and allows another try if it fails.
function loadGoogle() {
  if (window.google?.accounts?.id) return Promise.resolve();
  googleScript ||= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onload = resolve;
    script.onerror = () => {
      googleScript = undefined;
      script.remove();
      reject(new Error('Google sign-in couldn’t load. You can use your email instead.'));
    };

    document.head.append(script);
  });
  return googleScript;
}

// The Google button, plus a short name form for accounts without a name.
export default function GoogleSignIn({ onSuccess }) {
  const element = useRef(null);
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [credential, setCredential] = useState(null);

  // Sends Google's credential to the server. Status 422 means a name is still needed.
  async function finish(value, names = {}) {
    setLoading(true);
    setError('');
    try {
      const result = await api('/auth/google', {
        method: 'POST',
        body: { credential: value, ...names },
        refresh: false,
      });

      onSuccessRef.current(result.user);
    } catch (e) {
      setError(e.message);
      if (e.status === 422) setCredential(value);
    } finally {
      setLoading(false);
    }
  }

  // Loads Google's button and a one-time challenge that ties the sign-in to this browser.
  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    const startTimer = setTimeout(async () => {
      try {
        await loadGoogle();
        if (!active) return;

        const challenge = await api('/auth/google/challenge', {
          signal: controller.signal,
          refresh: false,
        });

        if (!active || !element.current) return;
        window.google.accounts.id.initialize({
          client_id: challenge.clientId,
          nonce: challenge.nonce,
          auto_select: false,
          // Google calls this after the user picks an account.
          callback: (result) => finish(result.credential),
        });
        element.current.replaceChildren();
        window.google.accounts.id.renderButton(element.current, {
          theme: 'outline',
          size: 'large',
          text: 'continue_with',
          shape: 'pill',
          width: Math.max(200, Math.min(320, element.current.clientWidth)),
        });
      } catch (e) {
        if (!active) return;
        if (e.status === 502) {
          setError(
            'Cannot reach the API gateway (HTTP 502). Start Docker / backend services and retry.',
          );
        } else if (e.status === 503) {
          setError('Google sign-in is not available right now. Use email to continue.');
        } else {
          setError(e.message);
        }
      } finally {
        if (active) setLoading(false);
      }
    }, 0);

    return () => {
      active = false;
      clearTimeout(startTimer);
      controller.abort();
    };
  }, [attempt]);
  return (
    <div className="google-signin">
      <div ref={element} className="google-button" />
      {loading && (
        <span className="small-muted" role="status">
          Preparing Google sign-in…
        </span>
      )}
      {error && (
        <>
          <p className="google-error" role="status">
            {error}
          </p>
          {!credential && (
            <button
              className="text-button"
              type="button"
              onClick={() => {
                setLoading(true);
                setError('');
                setAttempt((v) => v + 1);
              }}
            >
              Retry Google sign-in
            </button>
          )}
        </>
      )}
      {credential && (
        <form
          className="google-names"
          onSubmit={(event) => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            finish(credential, {
              firstName: fields.get('firstName'),
              lastName: fields.get('lastName'),
            });
          }}
        >
          <p>Let’s finish your profile.</p>
          <label>
            First name
            <input name="firstName" autoComplete="given-name" required maxLength={100} />
          </label>
          <label>
            Last name
            <input name="lastName" autoComplete="family-name" required maxLength={100} />
          </label>
          <Button loading={loading}>Continue</Button>
        </form>
      )}
    </div>
  );
}
