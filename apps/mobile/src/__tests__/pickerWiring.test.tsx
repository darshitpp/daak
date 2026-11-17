import React from 'react';
import { readFileSync } from 'fs';
import { join } from 'path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Platform } from 'react-native';
import { mockPlatformHost } from '../testPlatformMock';
import App from '../App';

// The thread's picker is INJECTED, and the injection point is
// apps/mobile/src/SendFlow.tsx -- the one module in the app that is allowed to
// import @daak/platform for it. If that import, or the prop that carries it,
// ever goes missing, "Add files" renders exactly as it does when it works and
// the tap does nothing. The picker's own behaviour is
// packages/platform/src/share.test.ts's, and sendAndTransfersRoute.test.tsx
// covers the shell's use of an injected function with a local stub -- neither
// drives the real injection point, which is what this does.
jest.mock('@daak/platform', () =>
  mockPlatformHost({ pickFiles: jest.fn(async () => ['/Users/d/Documents/a.pdf']) }),
);

jest.mock('../BackgroundSyncNotice', () => ({
  BackgroundSyncNotice: () => null,
}));
jest.mock('../PairingFlow', () => ({
  PairingFlow: () => null,
}));
jest.mock('../bootstrap', () => ({
  // The driver does not exist before the engine starts. The thread shows no batch row.
  batchDriver: () => { throw new Error('NOT_READY'); },
  onBatchChange: jest.fn(() => () => {}),
  engine: jest.requireActual('@daak/ui').fakeEngine(),
  startEngine: async () => {},
  startEngineOnce: jest.fn(async () => {}),
  drainInbound: jest.fn(async () => {}),
  wireNotificationActions: jest.fn(() => () => {}),
  sendIntentItems: jest.fn(async () => {}),
  // The peer.incompatible fan-out off the ONE engine subscription. Every file
  // that renders App needs it: the import is undefined without it, and the
  // mount effect throws before the shell renders at all.
  onIncompatiblePeer: jest.fn(() => () => {}),
  postReceiveNotifications: jest.fn(async () => true),
  notificationGrant: jest.fn(() => true),
  recordNotificationGrant: jest.fn(),
}));

const { engine } = jest.requireMock('../bootstrap');
const { pickFiles } = jest.requireMock('@daak/platform');

beforeEach(() => {
  jest.clearAllMocks();
  // The Files row and the Folder row are the Android rows. iOS has one merged row.
  jest.replaceProperty(Platform, 'OS', 'android');
});

afterEach(() => {
  jest.restoreAllMocks();
});

// THE claim is that a TAP reaches the TurboModule. `toBeDefined` cannot carry
// it -- that holds for any function, called or not, and passed while the tap went
// nowhere. So: assert nothing has called it before the tap (the control is real,
// not already fired at mount), then the exact call the tap produces, then the
// answer coming back out to the screen.
it('reaches the platform picker from a tap on Add files', async () => {
  const pixel = { deviceId: 'aa'.repeat(16), name: 'Pixel 9', addr: '192.168.1.9:40001', online: true, presence: 'online' as const, paired: true };
  jest.spyOn(engine, 'devices').mockResolvedValue([pixel]);
  render(<App />);
  fireEvent.press(await screen.findByTestId('open-' + pixel.deviceId));
  await waitFor(() => expect(screen.getByTestId('pick-files')).toBeTruthy());
  expect(pickFiles).not.toHaveBeenCalled();
  // The phone add button is a paperclip with a menu: Files or Folder.
  fireEvent.press(screen.getByTestId('pick-files'));
  expect(pickFiles).not.toHaveBeenCalled();
  fireEvent.press(screen.getByTestId('pick-menu-files'));
  // And what the picker returned has to reach the composer -- a picker that
  // resolved into a void is exactly what a broken TurboModule looks like here.
  await waitFor(() => expect(screen.getByText('a.pdf')).toBeTruthy());
  // The TurboModule itself, with the argument the composer needs. `true` =
  // multiple, so the user can select a batch.
  expect(pickFiles).toHaveBeenCalledWith(true);
});

// The Folder row reaches the platform folder picker, and the copy reaches the
// composer as one folder chip with the count from folderStats.
it('reaches the platform folder picker from the Folder row', async () => {
  const { pickFolder, folderStats } = jest.requireMock('@daak/platform');
  pickFolder.mockResolvedValueOnce('/cache/daak-send/U1/album');
  folderStats.mockResolvedValueOnce({ files: 12, bytes: 1024 });
  const pixel = { deviceId: 'aa'.repeat(16), name: 'Pixel 9', addr: '192.168.1.9:40001', online: true, presence: 'online' as const, paired: true };
  jest.spyOn(engine, 'devices').mockResolvedValue([pixel]);
  render(<App />);
  fireEvent.press(await screen.findByTestId('open-' + pixel.deviceId));
  await waitFor(() => expect(screen.getByTestId('pick-files')).toBeTruthy());
  fireEvent.press(screen.getByTestId('pick-files'));
  fireEvent.press(screen.getByTestId('pick-menu-folder'));
  await waitFor(() => expect(screen.getByText('album · 12 files')).toBeTruthy());
  expect(pickFolder).toHaveBeenCalledTimes(1);
  expect(folderStats).toHaveBeenCalledWith('/cache/daak-send/U1/album');
});

// Task 10b: the file list from the platform folderStats reaches the review sheet.
it('shows the tree from the platform folder list in the review sheet', async () => {
  const { pickFolder, folderStats } = jest.requireMock('@daak/platform');
  pickFolder.mockResolvedValueOnce('/cache/daak-send/U1/album');
  folderStats.mockResolvedValueOnce({ files: 2, bytes: 30, list: [{ path: 'a.txt', size: 10 }, { path: 'sub/b.txt', size: 20 }] });
  const pixel = { deviceId: 'aa'.repeat(16), name: 'Pixel 9', addr: '192.168.1.9:40001', online: true, presence: 'online' as const, paired: true };
  jest.spyOn(engine, 'devices').mockResolvedValue([pixel]);
  render(<App />);
  fireEvent.press(await screen.findByTestId('open-' + pixel.deviceId));
  await waitFor(() => expect(screen.getByTestId('pick-files')).toBeTruthy());
  fireEvent.press(screen.getByTestId('pick-files'));
  fireEvent.press(screen.getByTestId('pick-menu-folder'));
  await waitFor(() => expect(screen.getByText('album · 2 files')).toBeTruthy());
  fireEvent.press(screen.getByTestId('open-album'));
  await waitFor(() => expect(screen.getByTestId('file-tree')).toBeTruthy());
  expect(screen.getByText('a.txt')).toBeTruthy();
  expect(screen.getByText('sub/')).toBeTruthy();
});

// The Add Photos or Videos row reaches the platform media picker.
it('the Add Photos or Videos button reaches the platform picker', async () => {
  const { pickMedia } = jest.requireMock('@daak/platform');
  pickMedia.mockResolvedValueOnce([{ token: 'tok1', name: 'IMG_1.jpg', size: 5 }]);
  const pixel = { deviceId: 'aa'.repeat(16), name: 'Pixel 9', addr: '192.168.1.9:40001', online: true, presence: 'online' as const, paired: true };
  jest.spyOn(engine, 'devices').mockResolvedValue([pixel]);
  render(<App />);
  fireEvent.press(await screen.findByTestId('open-' + pixel.deviceId));
  await waitFor(() => expect(screen.getByTestId('pick-files')).toBeTruthy());
  expect(pickMedia).not.toHaveBeenCalled();
  fireEvent.press(screen.getByTestId('pick-files'));
  fireEvent.press(screen.getByTestId('pick-menu-photos'));
  await waitFor(() => expect(screen.getByText('IMG_1.jpg')).toBeTruthy());
  expect(pickMedia).toHaveBeenCalledTimes(1);
});

// Task 11: the host decides the rows. Android keeps Files and Folder.
const openMenu = async () => {
  const pixel = { deviceId: 'aa'.repeat(16), name: 'Pixel 9', addr: '192.168.1.9:40001', online: true, presence: 'online' as const, paired: true };
  jest.spyOn(engine, 'devices').mockResolvedValue([pixel]);
  render(<App />);
  fireEvent.press(await screen.findByTestId('open-' + pixel.deviceId));
  await waitFor(() => expect(screen.getByTestId('pick-files')).toBeTruthy());
  fireEvent.press(screen.getByTestId('pick-files'));
};

it('Android shows 3 rows', async () => {
  await openMenu();
  expect(screen.getByTestId('pick-menu-photos')).toBeTruthy();
  expect(screen.getByTestId('pick-menu-files')).toBeTruthy();
  expect(screen.getByTestId('pick-menu-folder')).toBeTruthy();
  expect(screen.queryByTestId('pick-menu-anything')).toBeNull();
});

it('iOS shows 2 rows, and Files or Folders reaches the platform merged picker', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios');
  const { pickFilesOrFolders, folderStats } = jest.requireMock('@daak/platform');
  pickFilesOrFolders.mockResolvedValueOnce({ files: ['/cache/daak-send/F1/a.pdf'], folders: ['/cache/daak-send/U1/album'] });
  folderStats.mockResolvedValueOnce({ files: 3, bytes: 30 });
  await openMenu();
  expect(screen.getByTestId('pick-menu-photos')).toBeTruthy();
  expect(screen.queryByTestId('pick-menu-files')).toBeNull();
  expect(screen.queryByTestId('pick-menu-folder')).toBeNull();
  expect(pickFilesOrFolders).not.toHaveBeenCalled();
  fireEvent.press(screen.getByTestId('pick-menu-anything'));
  await waitFor(() => expect(screen.getByText('album · 3 files')).toBeTruthy());
  expect(screen.getByText('a.pdf')).toBeTruthy();
  expect(pickFilesOrFolders).toHaveBeenCalledTimes(1);
  expect(pickFiles).not.toHaveBeenCalled();
});

// No Xcode on this host, so the macOS sheet anchor is pinned at the SOURCE
// level -- the same discipline hostArmSwift.test.ts and qrScanner.test.ts hold
// over their native files. Comments are stripped first (R95): this file explains
// these exact identifiers at length, and an unstripped assertion is satisfied by
// the prose rather than the code.
describe('macOS pickDocuments only sheets onto a window that is on screen', () => {
  const code = readFileSync(
    join(__dirname, '..', '..', '..', '..', 'modules', 'rn-share', 'macos', 'RNShare.mm'),
    'utf8',
  ).replace(/\/\/.*$/gm, '');
  const method = code.slice(code.indexOf('RCT_EXPORT_METHOD(pickDocuments'));

  it('requires the window itself to be visible, not just the tray anchor', () => {
    // The bug: `anchorView != nil || window.isVisible` is satisfied by the tray
    // button the moment the tray is installed, so `window` may still be an
    // ordered-out NSApp.mainWindow -- this app's normal LSUIElement state -- and
    // beginSheetModalForWindow: throws NSInvalidArgumentException on the first
    // "Add files" click. The fix gates the sheet arm on window.isVisible alone.
    expect(method).toMatch(/if\s*\(window\s*!=\s*nil\s*&&\s*window\.isVisible\)/);
    // And no arm may be reachable by the tray anchor alone, in either order.
    expect(method).not.toMatch(/anchorView\s*!=\s*nil\s*\|\|\s*window\.isVisible/);
    expect(method).not.toMatch(/window\.isVisible\s*\|\|\s*anchorView\s*!=\s*nil/);
  });

  it('still answers with no window, by falling through to runModal', () => {
    // share() rejects the no-window case because a share sheet needs an anchor.
    // A picker has to WORK without one, so pickDocuments must not have grown a
    // reject: it falls through to runModal, which reads its own result.
    expect(method).toContain('runModal');
    expect(method).not.toContain('reject(');
  });
});
