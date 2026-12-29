'use client';

import { AuthProvider } from '../contexts/AuthContext';
import { Toaster } from 'sonner';

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <AuthProvider>
      {children}
      <Toaster
        position="top-right"
        theme="system"
        richColors
        closeButton
        duration={5000}
        toastOptions={{
          style: {
            background: 'var(--color-panel)',
            border: '1px solid var(--color-line-strong)',
            color: 'var(--color-fg)',
          },
        }}
      />
    </AuthProvider>
  );
}
