import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api } from '../lib/api';

const AuthContext = createContext(null);

// Keeps the signed-in user for the whole app. The tokens stay in cookies that JavaScript cannot
// read.
export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState('');

  // Asks the server who is signed in. Used when the app starts.
  const reload = useCallback(async () => {
    try {
      const result = await api('/auth/me');
      setUser(result.user);
      setAuthError('');
      return result.user;
    } catch (error) {
      setUser(null);
      if (error.status !== 401) setAuthError(error.message);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  // Checks once at the start whether the user is already signed in.
  useEffect(() => {
    reload();
  }, [reload]);
  // Listens for the "session expired" message from the API helper.
  useEffect(() => {
    // Forgets the user when the session has expired.
    const clear = () => setUser(null);
    window.addEventListener('irctc:session-expired', clear);
    return () => window.removeEventListener('irctc:session-expired', clear);
  }, []);

  // Signs in and stores the user.
  async function login(body) {
    const result = await api('/auth/login', { method: 'POST', body, refresh: false });
    setUser(result.user);
    setAuthError('');
    return result.user;
  }

  // Signs out on the server, then forgets the user.
  async function logout() {
    await api('/auth/logout', { method: 'POST', refresh: false });
    window.google?.accounts?.id?.disableAutoSelect();
    setUser(null);
  }

  return (
    <AuthContext.Provider value={{ user, loading, authError, login, logout, reload, setUser }}>
      {children}
    </AuthContext.Provider>
  );
}

// Gives any component the current user and the login functions.
export const useAuth = () => useContext(AuthContext);
