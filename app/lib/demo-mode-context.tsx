'use client';

import { createContext, useContext } from 'react';

const DemoModeContext = createContext(false);

/** The layout (a Server Component) says whether this is the sample-data demo (app/lib/demo-mode.ts). */
export function DemoModeProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: React.ReactNode;
}) {
  return (
    <DemoModeContext.Provider value={enabled}>
      {children}
    </DemoModeContext.Provider>
  );
}

export const useDemoMode = (): boolean => useContext(DemoModeContext);
