// An error from the API, with its status and, for rate limits, the seconds to wait.
export class ApiError extends Error {
  constructor(message, status = 0, details = null, retryAfter = 0) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
    this.retryAfter = retryAfter;
  }
}

const base = (import.meta.env?.VITE_API_BASE_URL || '').replace(/\/$/, '');
let refreshPromise;

// Sends every request to the backend. When the access token has expired, it refreshes the session
// once and tries again. Requests that fail together share one refresh, because a refresh token
// works only once.
export async function api(path, options = {}) {
  const { body, method = 'GET', signal, refresh = true, headers, ...rest } = options;
  let response;
  try {
    response = await fetch(`${base}/api/v1${path}`, {
      ...rest,
      method,
      credentials: 'include',
      cache: 'no-store',
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(20000)])
        : AbortSignal.timeout(20000),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('We couldn’t connect. Please check your connection and try again.');
  }

  if (response.status === 401 && refresh) {
    refreshPromise ||= api('/auth/refresh', { method: 'POST', refresh: false }).finally(() => {
      refreshPromise = undefined;
    });
    try {
      await refreshPromise;
    } catch (error) {
      if (error.status === 401) {
        window.dispatchEvent(new Event('irctc:session-expired'));
        throw new ApiError('Please sign in to continue.', 401);
      }

      throw error;
    }

    return api(path, { ...options, refresh: false });
  }

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(
      data?.error?.message || 'Something went wrong. Please try again.',
      response.status,
      data?.error?.details,
      Number(response.headers.get('Retry-After')) || 0,
    );
  }

  return data;
}

// Builds a query string and leaves out empty values.
export function query(values) {
  return new URLSearchParams(
    Object.entries(values).filter(([, value]) => value !== '' && value != null),
  ).toString();
}
