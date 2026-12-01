import React, { createContext, useContext } from 'react';
import type { DaakEngine } from '@daak/core';
import { UiStateProvider } from './state/store';

const Ctx = createContext<DaakEngine | null>(null);

/**
 * The engine for every screen. It also mounts the one live device list
 * (`UiStateProvider`), so each app root that mounts this provider gives every
 * screen the same device status.
 */
export function EngineProvider({ engine, children }: { engine: DaakEngine; children: React.ReactNode }) {
  return (
    <Ctx.Provider value={engine}>
      <UiStateProvider engine={engine}>{children}</UiStateProvider>
    </Ctx.Provider>
  );
}

export function useEngine(): DaakEngine {
  const engine = useContext(Ctx);
  if (!engine) throw new Error('useEngine must be used inside <EngineProvider>');
  return engine;
}
