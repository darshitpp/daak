import React from 'react';
import { AppState, BackHandler, StyleSheet } from 'react-native';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { DeviceInfo } from '@daak/core';
import { EngineProvider } from '../EngineContext';
import { fakeEngine } from '../testing/fakeEngine';
import { ToastProvider } from '../components/Toast';
import { ALBUM_WINDOW, AlbumPicker, type Album, type AlbumAccess, type AlbumHost } from './AlbumPicker';
import { ThreadScreen, largeSendError, type MediaRef } from './ThreadScreen';
import { colors } from '../theme';

const MIB = 1024 * 1024;
const FALLBACK = 'Pick individual photos';
const ICLOUD_HINT = 'Daak downloads them from iCloud first. This download uses the internet, not only your local network.';
const TOO_MANY = 'This album has more than 8000 items. Open the album and pick fewer.';

const albumsOf = (n: number): Album[] =>
  Array.from({ length: n }, (_, i) => ({ id: `a${i}`, name: `Album ${i}`, count: 10 + i, bytes: (10 + i) * MIB }));

function makeHost(opts: { state?: AlbumAccess; albums?: Album[]; refs?: MediaRef[]; iCloud?: boolean } = {}) {
  let state: AlbumAccess = opts.state ?? 'full';
  const host = {
    access: jest.fn(async () => state),
    request: jest.fn(async (): Promise<'full' | 'limited' | 'denied'> => (state === 'unavailable' ? 'denied' : state)),
    list: jest.fn(async () => opts.albums ?? albumsOf(3)),
    refs: jest.fn(async (_id: string, _o?: { skipICloud?: boolean }) => opts.refs ?? [{ token: 't1', name: 'a.jpg', size: MIB }]),
    openSettings: jest.fn(),
    ...(opts.iCloud === undefined ? {} : { iCloud: opts.iCloud }),
  };
  return { host, setState: (s: AlbumAccess) => { state = s; } };
}

function mountPicker(host: AlbumHost, extra: Partial<React.ComponentProps<typeof AlbumPicker>> = {}) {
  const props = {
    host,
    onClose: jest.fn(),
    onPickIndividual: jest.fn(),
    onSend: jest.fn(async (_refs: MediaRef[]) => {}),
    onCancelStaging: jest.fn(),
    ...extra,
  };
  render(<AlbumPicker {...props} />);
  return props;
}

describe('AlbumPicker', () => {
  afterEach(() => jest.restoreAllMocks());
  it('the list renders at most the window size', async () => {
    const { host } = makeHost({ albums: albumsOf(1000) });
    mountPicker(host);
    await screen.findByTestId('album-card-a0');
    const cards = screen.queryAllByTestId(/^album-card-/);
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.length).toBeLessThanOrEqual(ALBUM_WINDOW);
    expect(screen.queryByTestId('album-card-a999')).toBeNull();
  });

  it('the access step has the photo icon and the line End to end encrypted (design add-sheet.html screen 2)', async () => {
    const { host } = makeHost({ state: 'denied' });
    mountPicker(host);
    await screen.findByText('Daak needs access to your photos');
    expect(screen.getByTestId('album-access-icon')).toBeTruthy();
    expect(screen.getByText('End to end encrypted')).toBeTruthy();
  });

  // Design add-sheet.html screen 2 (`.perm`): exact values.
  it('the access step has no header bar and uses the design layout and text', async () => {
    const flat = (el: { props: { style?: unknown } }): Record<string, unknown> => StyleSheet.flatten(el.props.style as never) ?? {};
    const { host } = makeHost({ state: 'denied' });
    mountPicker(host);
    const h = await screen.findByText('Daak needs access to your photos');
    expect(screen.queryByTestId('album-close')).toBeNull();
    expect(screen.queryByText('Photos or Videos')).toBeNull();
    expect(flat(screen.getByTestId('album-access'))).toMatchObject({ paddingTop: 24, paddingHorizontal: 24, paddingBottom: 16 });
    expect(flat(screen.getByTestId('album-access-mid'))).toMatchObject({ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16 });
    expect(flat(h)).toMatchObject({ fontSize: 24, fontWeight: '600', letterSpacing: -0.48, lineHeight: 28.8, maxWidth: 300, textAlign: 'center' });
    const body = screen.getByText('Access lets you send a whole album in one tap. Daak does not upload anything. Photos go only to your paired device.');
    expect(flat(body)).toMatchObject({ fontSize: 16, lineHeight: 24, color: colors.fg2, maxWidth: 310, textAlign: 'center' });
    expect(flat(screen.getByText('End to end encrypted'))).toMatchObject({ fontSize: 12, color: colors.muted });
    expect(flat(screen.getByTestId('album-lock'))).toMatchObject({ width: 14, height: 14 });
    // One ghost block button, not a text link.
    expect(screen.getAllByTestId('album-fallback')).toHaveLength(1);
    expect(screen.getByText(FALLBACK)).toBeTruthy();
    expect(screen.queryByText('Choose individual photos instead')).toBeNull();
    // The iCloud text is for a host with `iCloud: true` only.
    expect(screen.queryByTestId('album-access-icloud')).toBeNull();
  });

  // Wave 4: iOS has no back button. A small muted Cancel at the top left closes
  // the access step. The design has no control there.
  it.each(['denied', 'unavailable'] as const)('the access step (%s) has a discreet Cancel that closes the picker', async (state) => {
    const flat = (el: { props: { style?: unknown } }): Record<string, unknown> => StyleSheet.flatten(el.props.style as never) ?? {};
    const { host } = makeHost({ state });
    const props = mountPicker(host);
    await screen.findByText('Daak needs access to your photos');
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel.props.testID).toBe('album-cancel');
    // Absolute, so the centred text block does not move. 44 pt high for a touch.
    expect(flat(cancel)).toMatchObject({ position: 'absolute', top: 0, left: 8, minHeight: 44 });
    expect(flat(screen.getByText('Cancel'))).toMatchObject({ fontSize: 14, color: colors.muted });
    fireEvent.press(cancel);
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(props.onPickIndividual).not.toHaveBeenCalled();
  });

  it('a second tap on the selected album clears the selection', async () => {
    const { host } = makeHost({ state: 'full' });
    mountPicker(host);
    const card = await screen.findByTestId('album-card-a0');
    fireEvent.press(card);
    await screen.findByText(/^Send album /);
    expect(screen.getByTestId('album-check-a0')).toBeTruthy();
    fireEvent.press(screen.getByTestId('album-card-a0'));
    await waitFor(() => expect(screen.queryByTestId('album-check-a0')).toBeNull());
    expect(screen.queryByText(/^Send album /)).toBeNull();
    expect(screen.getByText('Choose an album')).toBeTruthy();
    expect(screen.getByTestId('album-send').props.accessibilityState?.disabled).toBe(true);
    // A new tap selects it again.
    fireEvent.press(screen.getByTestId('album-card-a0'));
    await screen.findByText(/^Send album /);
  });

  it('the album list keeps its Close button and has no Cancel', async () => {
    const { host } = makeHost({ state: 'full' });
    mountPicker(host);
    await screen.findByTestId('album-card-a0');
    expect(screen.getByTestId('album-close')).toBeTruthy();
    expect(screen.queryByTestId('album-cancel')).toBeNull();
  });

  it('the Android back button closes the picker', async () => {
    const handlers: (() => boolean)[] = [];
    const spy = jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_e, h) => {
      handlers.push(h as () => boolean);
      return { remove: () => { handlers.splice(handlers.indexOf(h as () => boolean), 1); } };
    });
    const { host } = makeHost({ state: 'denied' });
    const props = mountPicker(host);
    await screen.findByText('Daak needs access to your photos');
    expect(handlers).toHaveLength(1);
    expect(handlers[0]()).toBe(true);
    expect(props.onClose).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('denied, limited, and full states', async () => {
    // Denied: the permission step. Allow access asks the OS.
    const d = makeHost({ state: 'denied', iCloud: true });
    mountPicker(d.host);
    await screen.findByText('Daak needs access to your photos');
    expect(screen.getByText('Access lets you send a whole album in one tap. Daak does not upload anything. Photos go only to your paired device.')).toBeTruthy();
    expect(screen.getByText('An item that is only in iCloud downloads over the internet first.')).toBeTruthy();
    expect(screen.queryByTestId('album-card-a0')).toBeNull();
    d.setState('full');
    fireEvent.press(screen.getByTestId('album-allow'));
    await screen.findByTestId('album-card-a0');
    expect(d.host.request).toHaveBeenCalledTimes(1);
    screen.unmount();

    // Denied after a request: Open Settings in place of Allow access.
    const d2 = makeHost({ state: 'denied' });
    mountPicker(d2.host);
    fireEvent.press(await screen.findByTestId('album-allow'));
    fireEvent.press(await screen.findByTestId('album-settings'));
    expect(d2.host.openSettings).toHaveBeenCalledTimes(1);
    screen.unmount();

    // Limited: the banner and the allowed albums.
    const l = makeHost({ state: 'limited', albums: albumsOf(3) });
    mountPicker(l.host);
    await screen.findByTestId('album-card-a2');
    expect(screen.getByText('Daak can see only the photos you allowed. Change in Settings.')).toBeTruthy();
    fireEvent.press(screen.getByTestId('album-limited-banner'));
    expect(l.host.openSettings).toHaveBeenCalledTimes(1);
    screen.unmount();

    // Full: no banner, no permission step.
    const f = makeHost({ state: 'full' });
    mountPicker(f.host);
    await screen.findByTestId('album-card-a0');
    expect(screen.queryByTestId('album-limited-banner')).toBeNull();
    expect(screen.queryByText('Daak needs access to your photos')).toBeNull();
  });

  it('the album screen has no tab and no Open album button, and one fallback button', async () => {
    const { host } = makeHost();
    const props = mountPicker(host);
    await screen.findByTestId('album-card-a0');
    expect(screen.queryByTestId('album-tab-albums')).toBeNull();
    expect(screen.queryByTestId('album-tab-all')).toBeNull();
    expect(screen.queryByText('All photos')).toBeNull();
    expect(screen.queryByTestId('album-open')).toBeNull();
    expect(screen.queryByText('Open album to pick some')).toBeNull();
    expect(screen.getAllByTestId('album-fallback')).toHaveLength(1);
    fireEvent.press(screen.getByTestId('album-fallback'));
    expect(props.onPickIndividual).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, false])('iCloud %s shows no iCloud text and no skip switch', async (iCloud) => {
    const refs: MediaRef[] = [{ token: 't2', name: 'b.jpg', size: MIB, iCloud: true }];
    const d = makeHost({ state: 'denied', iCloud });
    mountPicker(d.host);
    await screen.findByText('Daak needs access to your photos');
    expect(screen.queryByTestId('album-access-icloud')).toBeNull();
    screen.unmount();
    const f = makeHost({ albums: [{ id: 'trip', name: 'Trip', count: 2, bytes: 2 * MIB }], refs, iCloud });
    mountPicker(f.host);
    fireEvent.press(await screen.findByTestId('album-card-trip'));
    await waitFor(() => expect(f.host.refs).toHaveBeenCalled());
    expect(screen.queryByTestId('album-icloud')).toBeNull();
    expect(screen.queryByTestId('album-skip-icloud')).toBeNull();
  });

  it('the fallback link shows in every state', async () => {
    for (const state of ['full', 'limited', 'denied', 'unavailable'] as const) {
      const { host } = makeHost({ state });
      const props = mountPicker(host);
      await waitFor(() => expect(host.access).toHaveBeenCalled());
      fireEvent.press(await screen.findByText(FALLBACK));
      expect(props.onPickIndividual).toHaveBeenCalledTimes(1);
      screen.unmount();
    }
  });

  it('an empty album disables the button', async () => {
    const { host } = makeHost({ albums: [{ id: 'e', name: 'Empty', count: 0, bytes: 0 }] });
    const props = mountPicker(host);
    fireEvent.press(await screen.findByTestId('album-card-e'));
    await screen.findByText('This album is empty');
    const button = screen.getByTestId('album-send');
    expect(button.props.accessibilityState?.disabled).toBe(true);
    fireEvent.press(button);
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it('an album above 8000 items disables the button and names the limit', async () => {
    const { host } = makeHost({
      albums: [
        { id: 'big', name: 'Recents', count: 8001, bytes: 8001 * MIB },
        { id: 'max', name: 'Max', count: 8000, bytes: 8000 * MIB },
      ],
    });
    const props = mountPicker(host);
    fireEvent.press(await screen.findByTestId('album-card-big'));
    await screen.findByText(TOO_MANY);
    expect(screen.getByTestId('album-send').props.accessibilityState?.disabled).toBe(true);
    fireEvent.press(screen.getByTestId('album-send'));
    expect(props.onSend).not.toHaveBeenCalled();
    // The link opens the system picker, so the user can pick fewer.
    fireEvent.press(screen.getByTestId('album-fallback'));
    expect(props.onPickIndividual).toHaveBeenCalledTimes(1);

    fireEvent.press(screen.getByTestId('album-card-max'));
    await screen.findByText(/^Send album "Max" · 8000 items/);
    expect(screen.queryByText(TOO_MANY)).toBeNull();
    expect(screen.getByTestId('album-send').props.accessibilityState?.disabled).toBe(false);
  });

  it('a plan with too many batches shows the PLAN_TOO_LARGE text', () => {
    const stock = largeSendError(new Error('PLAN_TOO_LARGE'));
    expect(stock).toBe('Too many photos for one send. Pick fewer.');
    expect(largeSendError(new Error('PLAN_TOO_LARGE: 1001 batches, the limit is 1000'))).toBe(stock);
  });

  it('the send button names the album and sends its refs', async () => {
    const refs: MediaRef[] = [
      { token: 't1', name: 'a.jpg', size: MIB },
      { token: 't2', name: 'b.jpg', size: MIB, iCloud: true },
    ];
    const { host } = makeHost({ albums: [{ id: 'trip', name: 'Trip', count: 124, bytes: 1.8 * 1024 ** 3 }], refs, iCloud: true });
    const props = mountPicker(host);
    fireEvent.press(await screen.findByTestId('album-card-trip'));
    await screen.findByText('Send album "Trip" · 124 items · 1.8 GB');
    expect(screen.getByTestId('album-check-trip')).toBeTruthy();
    expect(screen.getByText('Photos can hold their location. Daak sends the file as it is.')).toBeTruthy();
    // An iCloud item downloads over the internet first. The screen says so. The option leaves it out.
    expect(await screen.findByText('1 item is only in iCloud.')).toBeTruthy();
    expect(screen.getByText(ICLOUD_HINT)).toBeTruthy();
    expect(screen.queryByText('Waiting for iCloud')).toBeNull();
    expect(screen.getByTestId('album-skip-icloud').props.value).toBe(false);
    fireEvent(screen.getByTestId('album-skip-icloud'), 'valueChange', true);
    fireEvent.press(screen.getByTestId('album-send'));
    await waitFor(() => expect(props.onSend).toHaveBeenCalledTimes(1));
    expect(host.refs).toHaveBeenLastCalledWith('trip', { skipICloud: true });
    await waitFor(() => expect(props.onClose).toHaveBeenCalledTimes(1));
    fireEvent.press(screen.getByTestId('album-fallback'));
    expect(props.onPickIndividual).toHaveBeenCalledTimes(1);
  });

  // Task 12b fix round 1: iOS gives `bytes: 0` for an unknown size. The
  // button leaves the size out. It never shows "0 B".
  it('an unknown size (bytes 0) leaves the size out of the send button', async () => {
    const { host } = makeHost({ albums: [{ id: 'r', name: 'Recents', count: 3, bytes: 0 }] });
    mountPicker(host);
    fireEvent.press(await screen.findByTestId('album-card-r'));
    expect(await screen.findByText('Send album "Recents" · 3 items')).toBeTruthy();
    expect(screen.queryByText(/0 B/)).toBeNull();
  });

  it('a permission revoked while the picker is open ends staging and shows the link', async () => {
    let onChange: ((s: string) => void) | null = null;
    const remove = jest.fn();
    jest.spyOn(AppState, 'addEventListener').mockImplementation(((_t: string, h: (s: string) => void) => {
      onChange = h;
      return { remove };
    }) as never);
    const { host, setState } = makeHost();
    let finish!: () => void;
    const onSend = jest.fn(() => new Promise<void>((r) => { finish = r; }));
    const props = mountPicker(host, { onSend });
    fireEvent.press(await screen.findByTestId('album-card-a1'));
    await screen.findByText(/^Send album "Album 1"/);
    fireEvent.press(screen.getByTestId('album-send'));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    // The user turns access off in Settings and comes back.
    setState('denied');
    await act(async () => { onChange!('active'); });
    await screen.findByText('Daak needs access to your photos');
    expect(props.onCancelStaging).toHaveBeenCalledTimes(1);
    expect(screen.getByText(FALLBACK)).toBeTruthy();
    // The ended staging does not close the picker.
    await act(async () => { finish(); });
    expect(props.onClose).not.toHaveBeenCalled();
  });
});

describe('AlbumPicker: the staging cancel (final review A3)', () => {
  afterEach(() => jest.restoreAllMocks());

  const captureAppState = () => {
    const handlers: Array<(s: string) => void> = [];
    const add = jest.spyOn(AppState, 'addEventListener').mockImplementation(((_t: string, h: (s: string) => void) => {
      handlers.push(h);
      return { remove: jest.fn() };
    }) as never);
    return { add, fire: (s: string) => handlers.forEach((h) => h(s)) };
  };

  it('a parent re-render does not re-read access or re-subscribe', async () => {
    const { add } = captureAppState();
    const { host } = makeHost();
    const base = {
      host,
      onClose: jest.fn(),
      onPickIndividual: jest.fn(),
      onSend: jest.fn(async (_refs: MediaRef[]) => {}),
    };
    // The parent passes a new inline function on each render, as ThreadScreen does.
    const { rerender } = render(<AlbumPicker {...base} onCancelStaging={() => {}} />);
    await screen.findByTestId('album-card-a0');
    const reads = host.access.mock.calls.length;
    const subs = add.mock.calls.length;
    rerender(<AlbumPicker {...base} onCancelStaging={() => {}} />);
    rerender(<AlbumPicker {...base} onCancelStaging={() => {}} />);
    await act(async () => {});
    expect(host.access).toHaveBeenCalledTimes(reads);
    expect(add).toHaveBeenCalledTimes(subs);
  });

  it('a revoke during the refs read does not stop another batch', async () => {
    const { fire } = captureAppState();
    const { host, setState } = makeHost();
    let giveRefs!: (r: MediaRef[]) => void;
    const onSend = jest.fn(async (_refs: MediaRef[]) => {});
    const props = mountPicker(host, { onSend });
    fireEvent.press(await screen.findByTestId('album-card-a1'));
    await screen.findByText(/^Send album "Album 1"/);
    // The send reads the refs again. That read waits.
    host.refs.mockImplementationOnce(() => new Promise<MediaRef[]>((r) => { giveRefs = r; }));
    fireEvent.press(screen.getByTestId('album-send'));
    await waitFor(() => expect(host.refs).toHaveBeenCalledWith('a1', { skipICloud: false }));
    // Access is lost before the album plan starts.
    setState('denied');
    await act(async () => { fire('active'); });
    await screen.findByText('Daak needs access to your photos');
    // No album plan runs. A stop now stops the other batch of this peer.
    expect(props.onCancelStaging).not.toHaveBeenCalled();
    await act(async () => { giveRefs([{ token: 't1', name: 'a.jpg', size: MIB }]); });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('a rejected access read keeps the last state and does not cancel staging', async () => {
    const { fire } = captureAppState();
    const { host } = makeHost();
    let finish!: () => void;
    const onSend = jest.fn(() => new Promise<void>((r) => { finish = r; }));
    const props = mountPicker(host, { onSend });
    fireEvent.press(await screen.findByTestId('album-card-a1'));
    await screen.findByText(/^Send album "Album 1"/);
    fireEvent.press(screen.getByTestId('album-send'));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    // The read of the access fails. It is not an answer.
    host.access.mockRejectedValueOnce(new Error('E_BUSY'));
    await act(async () => { fire('active'); });
    expect(screen.queryByText('Daak needs access to your photos')).toBeNull();
    expect(screen.getByTestId('album-card-a1')).toBeTruthy();
    expect(props.onCancelStaging).not.toHaveBeenCalled();
    await act(async () => { finish(); });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });
});

describe('the Add sheet', () => {
  const peer: DeviceInfo = {
    deviceId: 'aa'.repeat(16), name: 'Pixel 9', addr: '', online: true, presence: 'online', paired: true,
  };
  const media = () => ({
    pick: jest.fn(async (): Promise<MediaRef[]> => []),
    materialize: jest.fn(async (t: string) => `/cache/${t}`),
    fits: jest.fn(async () => true),
    startLarge: jest.fn(async (_p: string, _r: MediaRef[], _o?: { album?: boolean }) => {}),
  });
  const mount = (props: Partial<React.ComponentProps<typeof ThreadScreen>>) =>
    render(
      <EngineProvider engine={fakeEngine([peer])}>
        <ToastProvider>
          <ThreadScreen peerDeviceId={peer.deviceId} onBack={jest.fn()} onPickFiles={jest.fn(async () => [])} onPickFolder={jest.fn(async () => null)} {...props} />
        </ToastProvider>
      </EngineProvider>,
    );

  it('the Photos or Videos row calls the system picker when the host has no albums', async () => {
    const m = media();
    mount({ media: m });
    await screen.findByText('Nothing here yet');
    fireEvent.press(screen.getByTestId('pick-files'));
    // The design add-sheet.html has no separate Albums row.
    expect(screen.queryByText('Albums')).toBeNull();
    fireEvent.press(screen.getByTestId('pick-menu-photos'));
    await waitFor(() => expect(m.pick).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('album-picker')).toBeNull();
  });

  // The system picker opens above the album screen. A cancel returns to it.
  const openFallback = async (m: ReturnType<typeof media>) => {
    const { host } = makeHost({ albums: [{ id: 'trip', name: 'Trip', count: 2, bytes: 2 * MIB }] });
    mount({ media: m, albums: host });
    await screen.findByText('Nothing here yet');
    fireEvent.press(screen.getByTestId('pick-files'));
    fireEvent.press(screen.getByTestId('pick-menu-photos'));
    fireEvent.press(await screen.findByTestId('album-fallback'));
    await waitFor(() => expect(m.pick).toHaveBeenCalledTimes(1));
  };

  it('Pick individual photos keeps the album screen when the system picker is cancelled', async () => {
    const m = media();
    await openFallback(m);
    // `pick` resolved an empty list: a cancel.
    await act(async () => {});
    expect(screen.getByTestId('album-picker')).toBeTruthy();
    expect(screen.getByTestId('album-card-trip')).toBeTruthy();
  });

  it('Pick individual photos closes the album screen when photos are picked', async () => {
    const m = media();
    m.pick.mockResolvedValueOnce([{ token: 'p1', name: 'a.jpg', size: 10 }]);
    await openFallback(m);
    await waitFor(() => expect(screen.queryByTestId('album-picker')).toBeNull());
  });

  it('Pick individual photos closes the album screen when the pick fails, so the error shows', async () => {
    const m = media();
    m.pick.mockRejectedValueOnce(new Error('E_PICK'));
    await openFallback(m);
    await waitFor(() => expect(screen.queryByTestId('album-picker')).toBeNull());
  });

  it('the Photos or Videos row opens the album picker when the host supplies albums', async () => {
    const m = media();
    const { host } = makeHost({ albums: [{ id: 'trip', name: 'Trip', count: 2, bytes: 2 * MIB }] });
    mount({ media: m, albums: host });
    await screen.findByText('Nothing here yet');
    fireEvent.press(screen.getByTestId('pick-files'));
    expect(screen.queryByText('Albums')).toBeNull();
    fireEvent.press(screen.getByTestId('pick-menu-photos'));
    expect(await screen.findByTestId('album-picker')).toBeTruthy();
    expect(m.pick).not.toHaveBeenCalled();
    fireEvent.press(await screen.findByTestId('album-card-trip'));
    await screen.findByText(/^Send album "Trip"/);
    fireEvent.press(screen.getByTestId('album-send'));
    // An album send always goes through the batch path.
    await waitFor(() => expect(m.startLarge).toHaveBeenCalledTimes(1));
    expect(m.startLarge.mock.calls[0][0]).toBe(peer.deviceId);
    expect(m.startLarge.mock.calls[0][2]).toEqual({ album: true });
    await waitFor(() => expect(screen.queryByTestId('album-picker')).toBeNull());
  });
});
