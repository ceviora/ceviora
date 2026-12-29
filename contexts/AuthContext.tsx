'use client';

import React, {
  createContext,
  useState,
  useEffect,
  useRef,
  ReactNode,
} from 'react';
import { useRouter } from 'next/navigation';
import { postLogout } from '@/app/lib/http/logout';
import { sessionFetch } from '@/app/lib/http/session-fetch';
import { authLogger as logger } from '@/app/lib/monitoring/logger';

const errorContext = (error: unknown) => ({
  error: error instanceof Error ? error.message : String(error),
});

interface User {
  id: string;
  email: string;
  name: string;
  role: string;
  team?: {
    id: string;
    name: string;
  } | null;
}

interface AuthContextType {
  user: User | null;
  token: string | null; // WebSocket-specific token
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshAuth: () => Promise<void>;
  refreshWsToken: () => Promise<void>;
}

export const AuthContext = createContext<AuthContextType | undefined>(
  undefined
);

interface AuthProviderProps {
  children: ReactNode;
}

export function AuthProvider({ children }: AuthProviderProps) {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null); // WebSocket token
  const [loading, setLoading] = useState(true);
  const router = useRouter();
  const tokenRefreshTimeoutRef = useRef<NodeJS.Timeout>(undefined);
  // checkAuth calls can overlap (the mount probe and the refresh after login): only the latest call may set state.
  // logout advances it too, and a WebSocket token refresh started before a newer check or a logout is dropped.
  const checkSeqRef = useRef(0);

  const refreshWsToken = async () => {
    const seq = checkSeqRef.current;
    const isStale = () => seq !== checkSeqRef.current;
    try {
      const response = await sessionFetch(
        '/api/auth/me',
        { credentials: 'include' },
        { expired: 'none' }
      );

      if (isStale()) return;
      if (response.ok) {
        const data = await response.json();
        if (isStale()) return;
        setToken(data.token);

        // Schedule next refresh
        if (data.token) {
          if (tokenRefreshTimeoutRef.current) {
            clearTimeout(tokenRefreshTimeoutRef.current);
          }
          tokenRefreshTimeoutRef.current = setTimeout(
            () => {
              refreshWsToken();
            },
            13 * 60 * 1000
          );
        }
      }
    } catch (error) {
      logger.error('WebSocket token refresh failed', errorContext(error));
    }
  };

  const checkAuth = async () => {
    const seq = ++checkSeqRef.current;
    const isStale = () => seq !== checkSeqRef.current;
    try {
      const response = await sessionFetch(
        '/api/auth/me',
        { credentials: 'include' },
        { expired: 'none' }
      );
      if (isStale()) return;

      if (response.ok) {
        const data = await response.json();
        if (isStale()) return;
        setUser(data.user);
        setToken(data.token); // This is now a real WebSocket JWT token

        // Set up automatic token refresh (refresh 2 minutes before expiry)
        if (data.token) {
          if (tokenRefreshTimeoutRef.current) {
            clearTimeout(tokenRefreshTimeoutRef.current);
          }
          tokenRefreshTimeoutRef.current = setTimeout(
            () => {
              refreshWsToken();
            },
            13 * 60 * 1000
          ); // Refresh after 13 minutes (token expires at 15)
        }
      } else {
        // 401 is expected when not logged in - don't log as error
        if (response.status !== 401) {
          logger.warn('Auth check returned unexpected status', {
            status: response.status,
          });
        }
        setUser(null);
        setToken(null);
      }
    } catch (error) {
      // Network errors or other unexpected issues
      logger.error('Auth check failed', errorContext(error));
      if (isStale()) return;
      setUser(null);
      setToken(null);
    } finally {
      setLoading(false);
    }
  };

  // Check authentication status on mount
  useEffect(() => {
    // a microtask: checkAuth sets state only after its awaits, and the rule cannot see that through a direct call
    queueMicrotask(() => {
      void checkAuth();
    });
  }, []);

  const login = async (email: string, password: string) => {
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ email, password }),
        credentials: 'include',
      });

      if (response.ok) {
        const data = await response.json();
        setUser(data.user);
        setToken(data.wsToken); // Store the WebSocket token

        // Set up automatic token refresh
        if (data.wsToken) {
          if (tokenRefreshTimeoutRef.current) {
            clearTimeout(tokenRefreshTimeoutRef.current);
          }
          tokenRefreshTimeoutRef.current = setTimeout(
            () => {
              refreshWsToken();
            },
            13 * 60 * 1000
          );
        }

        router.push('/dashboard');
      } else {
        const error = await response.json();
        throw new Error(error.error || 'Login failed');
      }
    } catch (error) {
      logger.error('Login error', errorContext(error));
      throw error;
    }
  };

  const logout = async () => {
    // a check or a token refresh still in flight must not sign the visitor back in
    checkSeqRef.current++;
    logger.debug('Logout initiated...');
    try {
      // the one logout POST of the browser (app/lib/http/logout.ts); a failure still signs the visitor out here
      if (!(await postLogout())) {
        logger.error('Logout failed');
      } else {
        logger.debug('Logout successful, redirecting to login...');
      }
    } catch (error) {
      logger.error('Logout error', errorContext(error));
    } finally {
      // Clear state and timers
      setUser(null);
      setToken(null);

      if (tokenRefreshTimeoutRef.current) {
        clearTimeout(tokenRefreshTimeoutRef.current);
      }

      // Force navigation using window.location for guaranteed redirect
      logger.debug('Redirecting to login page...');
      window.location.href = '/login';
    }
  };

  const refreshAuth = async () => {
    await checkAuth();
  };

  // Clean up timer on unmount
  useEffect(() => {
    return () => {
      if (tokenRefreshTimeoutRef.current) {
        clearTimeout(tokenRefreshTimeoutRef.current);
      }
    };
  }, []);

  const value: AuthContextType = {
    user,
    token,
    loading,
    login,
    logout,
    refreshAuth,
    refreshWsToken,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
