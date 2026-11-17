import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTransferTitle, titleFor, type TransferDirection } from './notifyTitle';

describe('titleFor', () => {
  it('gives no title when no transfer runs', () => {
    expect(titleFor(false, false)).toBeNull();
  });

  it('says Sending for a send', () => {
    expect(titleFor(true, false)).toBe('Sending');
  });

  it('says Receiving for a receive', () => {
    expect(titleFor(false, true)).toBe('Receiving');
  });

  it('says Sending and receiving for both', () => {
    expect(titleFor(true, true)).toBe('Sending and receiving');
  });
});

describe('createTransferTitle', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  // The direction lookup is a query to the engine. Each answer arrives 10 ms
  // later, so the test controls the clock of each answer.
  const setup = (directions: Record<string, TransferDirection>) => {
    const onTitle = vi.fn();
    const direction = vi.fn(
      (id: string) =>
        new Promise<TransferDirection>((resolve) => setTimeout(() => resolve(directions[id]!), 10)),
    );
    const onEvent = createTransferTitle({ direction, onTitle });
    return { onEvent, onTitle, direction };
  };
  const progress = (transferId: string) =>
    ({ type: 'transfer.progress', transferId, bytesDone: 1, bytesTotal: 9 }) as const;

  it('the title changes when a receive starts during a send', async () => {
    const { onEvent, onTitle } = setup({ s: 'out', r: 'in' });

    onEvent(progress('s'));
    await vi.advanceTimersByTimeAsync(10);
    expect(onTitle.mock.calls).toEqual([['Sending']]);

    // 1 s later a receive starts. The send goes on.
    await vi.advanceTimersByTimeAsync(1000);
    onEvent(progress('r'));
    onEvent(progress('s'));
    await vi.advanceTimersByTimeAsync(10);
    expect(onTitle.mock.calls).toEqual([['Sending'], ['Sending and receiving']]);

    // The send ends. The receive goes on.
    onEvent({ type: 'transfer.done', transferId: 's' });
    expect(onTitle.mock.calls).toEqual([['Sending'], ['Sending and receiving'], ['Receiving']]);

    // The receive fails. No transfer runs.
    onEvent({ type: 'transfer.failed', transferId: 'r', error: 'peer went away' });
    expect(onTitle.mock.calls).toEqual([
      ['Sending'],
      ['Sending and receiving'],
      ['Receiving'],
      [null],
    ]);
  });

  it('asks for the direction once for each transfer, not once for each chunk', async () => {
    const { onEvent, onTitle, direction } = setup({ a: 'out', b: 'out' });
    onEvent(progress('a'));
    onEvent(progress('a'));
    onEvent(progress('b'));
    await vi.advanceTimersByTimeAsync(10);
    expect(direction).toHaveBeenCalledTimes(2);
    // Two sends give one title. The native call happens only on a change.
    expect(onTitle.mock.calls).toEqual([['Sending']]);
    onEvent({ type: 'transfer.done', transferId: 'a' });
    expect(onTitle).toHaveBeenCalledTimes(1);
    onEvent({ type: 'transfer.done', transferId: 'b' });
    expect(onTitle.mock.calls).toEqual([['Sending'], [null]]);
  });

  it('ignores a direction that arrives after its transfer ended', async () => {
    const { onEvent, onTitle } = setup({ r: 'in' });
    onEvent(progress('r'));
    onEvent({ type: 'transfer.done', transferId: 'r' });
    await vi.advanceTimersByTimeAsync(10);
    expect(onTitle).not.toHaveBeenCalled();
  });

  it('counts a transfer as a send when the lookup fails', async () => {
    const onTitle = vi.fn();
    const onEvent = createTransferTitle({
      direction: () => Promise.reject(new Error('E_ENGINE')),
      onTitle,
    });
    onEvent(progress('x'));
    await vi.advanceTimersByTimeAsync(0);
    expect(onTitle.mock.calls).toEqual([['Sending']]);
  });

  // Final review A2: `Engine::cancel` sends no event. The in-app Stop calls
  // `forget`, so the title does not keep a stopped transfer.
  it('after an in-app stop the title and the notification are cleared', async () => {
    const { onEvent, onTitle } = setup({ s: 'out' });
    onEvent(progress('s'));
    await vi.advanceTimersByTimeAsync(10);
    expect(onTitle.mock.calls).toEqual([['Sending']]);
    onEvent.forget('s');
    expect(onTitle.mock.calls).toEqual([['Sending'], [null]]);
    // The canceled send can still report one chunk. It does not come back.
    onEvent(progress('s'));
    await vi.advanceTimersByTimeAsync(10);
    expect(onTitle.mock.calls).toEqual([['Sending'], [null]]);
  });

  it('forgetting an unknown id is a no-op', async () => {
    const { onEvent, onTitle } = setup({ s: 'out' });
    onEvent.forget('nobody');
    expect(onTitle).not.toHaveBeenCalled();
    onEvent(progress('s'));
    await vi.advanceTimersByTimeAsync(10);
    onEvent.forget('nobody');
    expect(onTitle.mock.calls).toEqual([['Sending']]);
  });

  it("stopping one of two transfers keeps the other's title", async () => {
    const { onEvent, onTitle } = setup({ s: 'out', r: 'in' });
    onEvent(progress('s'));
    onEvent(progress('r'));
    await vi.advanceTimersByTimeAsync(10);
    expect(onTitle).toHaveBeenLastCalledWith('Sending and receiving');
    onEvent.forget('s');
    expect(onTitle).toHaveBeenLastCalledWith('Receiving');
    onEvent({ type: 'transfer.done', transferId: 'r' });
    expect(onTitle).toHaveBeenLastCalledWith(null);
  });

  it('a stop before the direction answer does not start the title', async () => {
    const { onEvent, onTitle } = setup({ s: 'out' });
    onEvent(progress('s'));
    onEvent.forget('s');
    await vi.advanceTimersByTimeAsync(10);
    expect(onTitle).not.toHaveBeenCalled();
  });
});
