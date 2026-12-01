import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { startEngine, startEngineOnce } from '../bootstrap';
import { BackgroundSyncNotice } from '../BackgroundSyncNotice';

// GAP 3 in one file: the foreground service must start and stop from the ONE
// engine.on subscription bootstrap.ts already owns, the wake handler must not
// add a second, and the battery-exemption prompt must be behind a tap. The
// plan's wireBackground does all three wrong.
//
// @daak/platform is fully mocked, so the cbor-x ESM barrel never loads.
jest.mock('@daak/platform', () => ({
  createEngine: () => {
    const g = globalThis as unknown as { __bgEngine?: unknown };
    g.__bgEngine ??= jest.requireActual('@daak/ui').fakeEngine();
    return g.__bgEngine;
  },
  consumePendingShare: jest.fn(async () => []),
  consumeIntentSends: jest.fn(async () => []),
  syncShortcutTargets: jest.fn(async () => {}),
  initNotifications: jest.fn(async () => true),
  notifyReceived: jest.fn(async () => {}),
  routeInboxEntry: jest.fn(async () => {}),
  realReceiveDeps: { clipboard: { setString: jest.fn(async () => true) } },
  initBackgroundSync: jest.fn(async () => {}),
  startTransferForeground: jest.fn(async () => {}),
  stopTransferForeground: jest.fn(async () => {}),
  updateTransferForeground: jest.fn(),
  finishTransferForeground: jest.fn(),
  enqueueDrain: jest.fn(async () => {}),
  requestBatteryExemption: jest.fn(async () => {}),
  sweepPickedCopies: jest.fn(async () => {}),
  createBatchDriver: jest.fn(() => ({ start: jest.fn(), onEvent: jest.fn(), retry: jest.fn(), stop: jest.fn(), status: jest.fn(() => null), resume: jest.fn(async () => {}), dispose: jest.fn() })),
}));

import {
  initBackgroundSync,
  requestBatteryExemption,
  startTransferForeground,
  stopTransferForeground,
  finishTransferForeground,
  sweepPickedCopies,
  updateTransferForeground,
} from '@daak/platform';
import type { DaakEngine, DaakEvent } from '@daak/core';

const engine = (globalThis as unknown as { __bgEngine: DaakEngine }).__bgEngine;

const handlers = (): Set<(e: DaakEvent) => void> =>
  (engine as unknown as { __handlers: Set<(e: DaakEvent) => void> }).__handlers;

const emit = (e: DaakEvent) => {
  for (const h of handlers()) h(e);
};

beforeEach(() => jest.clearAllMocks());

describe('startEngine: the foreground service and the one subscription', () => {
  it('books the first background slot', async () => {
    await startEngine();
    expect(initBackgroundSync).toHaveBeenCalled();
  });

  // R42: the foreground service start/stop reacts to transfer events, so it
  // has to live inside the ONE handler. A second engine.on double-starts the
  // service and double-stops it per transfer, and breaks the invariant
  // startEngineSubscription pins.
  it('starts and stops the foreground service from the ONE subscription', async () => {
    await startEngine();
    expect(handlers().size).toBe(1);

    emit({ type: 'transfer.progress', transferId: 't1', bytesDone: 1, bytesTotal: 2 });
    await waitFor(() => expect(startTransferForeground).toHaveBeenCalled());
    expect(handlers().size).toBe(1);

    emit({ type: 'transfer.done', transferId: 't1' });
    await waitFor(() => expect(stopTransferForeground).toHaveBeenCalled());
    expect(handlers().size).toBe(1);
  });

  // transfer.progress fires once per CHUNK. An OS service start per chunk
  // would be hundreds of them on one large file, so the start is latched until
  // a terminal event.
  it('starts the service once per active transfer, not once per chunk', async () => {
    await startEngine();
    emit({ type: 'transfer.progress', transferId: 't1', bytesDone: 1, bytesTotal: 9 });
    emit({ type: 'transfer.progress', transferId: 't1', bytesDone: 2, bytesTotal: 9 });
    emit({ type: 'transfer.progress', transferId: 't1', bytesDone: 3, bytesTotal: 9 });
    await waitFor(() => expect(startTransferForeground).toHaveBeenCalledTimes(1));
  });

  // Task 6: the title follows the direction of the engine row, and a change
  // of the running set starts the service again with the new title.
  it('the title follows the direction of the running transfers', async () => {
    await startEngine();
    const row = (transferId: string, direction: 'in' | 'out') => ({
      transferId, peerDeviceId: 'aa'.repeat(16), direction, kind: 'media' as const,
      state: 'active', bytesDone: 1, bytesTotal: 9, itemCount: 1, updatedAt: 1,
    });
    const list = jest
      .spyOn(engine, 'listTransfers')
      .mockResolvedValue([row('r', 'in'), row('s', 'out')]);
    emit({ type: 'transfer.progress', transferId: 'r', bytesDone: 1, bytesTotal: 9 });
    await waitFor(() => expect(startTransferForeground).toHaveBeenLastCalledWith('Receiving'));
    emit({ type: 'transfer.progress', transferId: 's', bytesDone: 1, bytesTotal: 9 });
    await waitFor(() => expect(startTransferForeground).toHaveBeenLastCalledWith('Sending and receiving'));
    emit({ type: 'transfer.done', transferId: 'r' });
    expect(startTransferForeground).toHaveBeenLastCalledWith('Sending');
    emit({ type: 'transfer.done', transferId: 's' });
    expect(stopTransferForeground).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith({ state: 'active' });
    list.mockRestore();
  });

  // Task 7: the progress line carries the device name and the file name of
  // the transfer. The native side throttles and cleans them.
  it('sends the progress with the device name and the file name', async () => {
    await startEngine();
    const peer = 'aa'.repeat(16);
    const list = jest.spyOn(engine, 'listTransfers').mockResolvedValue([
      {
        transferId: 'r', peerDeviceId: peer, direction: 'in', kind: 'media',
        state: 'active', bytesDone: 1, bytesTotal: 9, itemCount: 1, updatedAt: 1,
      },
    ]);
    const devices = jest
      .spyOn(engine, 'devices')
      .mockResolvedValue([{ deviceId: peer, name: 'Pixel' } as never]);
    const thread = jest.spyOn(engine, 'listThread').mockResolvedValue({
      items: [{ transferId: 'r', itemIndex: 0, type: 'file', name: 'a.jpg' } as never],
      olderCursor: null,
    });
    emit({ type: 'transfer.progress', transferId: 'r', bytesDone: 3, bytesTotal: 9 });
    await waitFor(() =>
      expect(updateTransferForeground).toHaveBeenLastCalledWith('r', 'Pixel', 'a.jpg', 3, 9, 1),
    );
    list.mockRestore();
    devices.mockRestore();
    thread.mockRestore();
  });

  // The Live Activity removes the file count of a transfer that ends.
  it('finishes the file count of a transfer that ends or fails', async () => {
    await startEngine();
    emit({ type: 'transfer.done', transferId: 'a' });
    emit({ type: 'transfer.failed', transferId: 'b', error: 'peer went away' });
    expect(finishTransferForeground).toHaveBeenCalledWith('a');
    expect(finishTransferForeground).toHaveBeenCalledWith('b');
  });

  // transfer.failed is the other terminal arm. Missing it leaves a permanent
  // notification in the tray claiming work that already failed.
  it('stops on a failure too', async () => {
    await startEngine();
    emit({ type: 'transfer.progress', transferId: 't1', bytesDone: 1, bytesTotal: 2 });
    await waitFor(() => expect(startTransferForeground).toHaveBeenCalled());
    emit({ type: 'transfer.failed', transferId: 't1', error: 'peer went away' });
    await waitFor(() => expect(stopTransferForeground).toHaveBeenCalled());
  });

  // A single boolean shared by every transfer stops the service the moment
  // ANY transfer ends. The outbox drains rows in a loop and several peers can
  // be online, so A and B genuinely overlap: A-done must not unprotect B, which
  // is still sending. The gap between A's done and B's next chunk -- which is
  // the whole stall on a slow peer -- is exactly when B is killed.
  it('keeps the service up until the LAST concurrent transfer ends', async () => {
    await startEngine();
    emit({ type: 'transfer.progress', transferId: 'a', bytesDone: 1, bytesTotal: 9 });
    emit({ type: 'transfer.progress', transferId: 'b', bytesDone: 1, bytesTotal: 9 });
    await waitFor(() => expect(startTransferForeground).toHaveBeenCalledTimes(1));

    // A finishes while B is still going.
    emit({ type: 'transfer.done', transferId: 'a' });
    await Promise.resolve();
    expect(stopTransferForeground).not.toHaveBeenCalled();

    // Another A-shaped chunk, to prove the latch did not quietly re-arm.
    emit({ type: 'transfer.progress', transferId: 'b', bytesDone: 2, bytesTotal: 9 });
    expect(startTransferForeground).toHaveBeenCalledTimes(1);

    // Only B finishing releases it.
    emit({ type: 'transfer.failed', transferId: 'b', error: 'peer went away' });
    await waitFor(() => expect(stopTransferForeground).toHaveBeenCalledTimes(1));
  });

  // Final review A2: `Engine::cancel` sends no event. The app wraps
  // `engine.cancel` once, so every in-app Stop clears the notification.
  it('after an in-app stop the title and the notification are cleared', async () => {
    await startEngine();
    const appEngine = engine;
    emit({ type: 'transfer.progress', transferId: 't1', bytesDone: 1, bytesTotal: 9 });
    await waitFor(() => expect(startTransferForeground).toHaveBeenCalledWith('Sending'));
    await appEngine.cancel('t1');
    expect(stopTransferForeground).toHaveBeenCalledTimes(1);
    // A late chunk of the canceled send does not start the service again.
    const starts = jest.mocked(startTransferForeground).mock.calls.length;
    emit({ type: 'transfer.progress', transferId: 't1', bytesDone: 2, bytesTotal: 9 });
    await Promise.resolve();
    await Promise.resolve();
    expect(startTransferForeground).toHaveBeenCalledTimes(starts);
  });

  it("stopping one of two transfers keeps the other's title", async () => {
    await startEngine();
    const appEngine = engine;
    emit({ type: 'transfer.progress', transferId: 'x', bytesDone: 1, bytesTotal: 9 });
    emit({ type: 'transfer.progress', transferId: 'y', bytesDone: 1, bytesTotal: 9 });
    await waitFor(() => expect(startTransferForeground).toHaveBeenCalledTimes(1));
    await appEngine.cancel('x');
    expect(stopTransferForeground).not.toHaveBeenCalled();
    emit({ type: 'transfer.done', transferId: 'y' });
    await waitFor(() => expect(stopTransferForeground).toHaveBeenCalledTimes(1));
  });

  // Wave 4 fix round 1: a transfer of more than one item is files (Daak sends
  // text or files, never both), so the notification name says files.
  it('names a transfer of 3 items "3 files"', async () => {
    const { transferNames } = jest.requireActual('../bootstrap') as typeof import('../bootstrap');
    const fresh = jest.requireActual('@daak/ui').fakeEngine() as DaakEngine;
    const row = {
      transferId: 't3', peerDeviceId: 'p', direction: 'in', kind: 'media', state: 'active',
      bytesDone: 0, bytesTotal: 10, itemCount: 3, updatedAt: 1,
    } as const;
    const got = await transferNames(fresh, 't3', row);
    expect(got.fileName).toBe('3 files');
    expect(got.itemCount).toBe(3);
  });

  it('a failed cancel keeps the notification', async () => {
    const { forgetAfterCancel } = jest.requireActual('../bootstrap') as typeof import('../bootstrap');
    const fresh = jest.requireActual('@daak/ui').fakeEngine() as DaakEngine;
    fresh.cancel = jest.fn(async () => {
      throw new Error('E_ENGINE');
    });
    const after = jest.fn();
    forgetAfterCancel(fresh, after);
    await expect(fresh.cancel('z')).rejects.toThrow('E_ENGINE');
    expect(after).not.toHaveBeenCalled();
    fresh.cancel = jest.fn(async () => {});
    forgetAfterCancel(fresh, after);
    await fresh.cancel('z');
    expect(after).toHaveBeenCalledWith('z');
  });

  // R22, restated now that a drain exists: startEngine itself must still NOT
  // drain. App.tsx owns that drain, because only App.tsx has a consumer for
  // the items -- consuming them here would delete the batch metadata with no
  // composer to hold the bytes.
  it('does not drain the text/file share inbox', async () => {
    await startEngine();
    expect(jest.requireMock('@daak/platform').consumePendingShare).not.toHaveBeenCalled();
  });
});

// Folder send (Task 7). A picked folder is copied into <caches>/daak-send. A
// copy that a killed app left behind is removed at the next start, before the
// user can pick again. The sweep is cleanup: a failure must not stop the start.
describe('startEngine: the sweep of old folder copies', () => {
  it('sweeps the old copies once, before the engine starts', async () => {
    const start = jest.spyOn(engine, 'start');
    await startEngine();
    expect(sweepPickedCopies).toHaveBeenCalledTimes(1);
    expect((sweepPickedCopies as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      start.mock.invocationCallOrder[0],
    );
    start.mockRestore();
  });

  it('starts the engine when the sweep rejects', async () => {
    (sweepPickedCopies as jest.Mock).mockRejectedValueOnce(new Error('disk'));
    await expect(startEngine()).resolves.toBeUndefined();
    expect(handlers().size).toBe(1);
  });

  it('starts the engine when the sweep throws at once', async () => {
    (sweepPickedCopies as jest.Mock).mockImplementationOnce(() => {
      throw new Error('no native module');
    });
    await expect(startEngine()).resolves.toBeUndefined();
    expect(handlers().size).toBe(1);
  });
});

describe('startEngineOnce', () => {
  // Two engines in one process means two identities and two discovery stacks
  // on the LAN. The wrapper is what makes a StrictMode double-invoke, a Fast
  // Refresh or a remount harmless.
  it('returns the same promise, so the engine starts once however often called', async () => {
    const first = startEngineOnce();
    expect(startEngineOnce()).toBe(first);
    await first;
    // One engine.start(): the ONE subscription, not N of them.
    expect(handlers().size).toBe(1);
  });
});

describe('the background-sync affordance', () => {
  it('never opens system battery settings until the button is tapped', async () => {
    render(<BackgroundSyncNotice />);
    // The control is visible...
    expect(screen.getByLabelText('allow-background-sync')).toBeTruthy();
    // ...and nothing has been asked for yet. requestBatteryExemption navigates
    // away from the app, so firing it on mount would eject the user from Daak
    // on first open, unasked.
    expect(requestBatteryExemption).not.toHaveBeenCalled();
  });

  it('requests the exemption on an explicit tap, once', async () => {
    render(<BackgroundSyncNotice />);
    fireEvent.press(screen.getByLabelText('allow-background-sync'));
    await waitFor(() => expect(requestBatteryExemption).toHaveBeenCalledTimes(1));
  });
});
