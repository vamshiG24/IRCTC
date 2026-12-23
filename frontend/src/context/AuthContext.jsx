import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api } from '../lib/api';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState('');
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
  useEffect(() => {
    reload();
  }, [reload]);
  useEffect(() => {
    const clear = () => setUser(null);
    window.addEventListener('irctc:session-expired', clear);
    return () => window.removeEventListener('irctc:session-expired', clear);
  }, []);
  async function login(body) {
    const result = await api('/auth/login', { method: 'POST', body, refresh: false });
    setUser(result.user);
    setAuthError('');
    return result.user;
  }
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

export const useAuth = () => useContext(AuthContext);
