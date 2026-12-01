/*
 * The @daak/platform module factory, as a plain function so the jest hoisting
 * rule cannot bite.
 *
 * WHY THIS EXISTS. The real barrel reaches the `Daak` TurboModule at module-eval
 * time through @daak/core, and pulls cbor-x (ESM) in with it, so jest cannot
 * parse it under the react-native preset. Every test that renders App therefore
 * has to swap the barrel for the handful of facades the app actually calls.
 *
 * WHY A FUNCTION. `jest.mock` factories may only reference variables whose names
 * start with `mock`, so the four test files that needed one grew their own copy
 * -- and they had already drifted: App.tsx now imports readOnboarding, so three
 * of them threw "readOnboarding is not a function" at mount. One factory, and
 * the four call sites spread it with the per-test overrides they actually want.
 *
 * The onboarding keys are here and not optional because App reads them BEFORE it
 * renders anything: a first launch is decided by readOnboarding, so a mock that
 * omitted it would leave every shell test staring at Welcome.
 */
// The `mock` prefix is load-bearing, not decoration. babel-plugin-jest-hoist
// hoists every jest.mock call above the imports and then refuses any factory
// that references an out-of-scope identifier not on its allowlist, whose only
// escape hatch is a name starting with `mock`. Naming this `platformHostMock`
// fails at transform time with "The module factory of jest.mock() is not
// allowed to reference any out-of-scope variables", before a test runs.
export function mockPlatformHost(overrides: Record<string, unknown> = {}) {
  return {
    // App.tsx's own import. Defaults to a COMPLETED onboarding so a test about
    // the shell gets the shell; onboarding.test.tsx drives the first-launch path
    // by overriding readOnboarding per test.
    readOnboarding: jest.fn(async () => ({
      complete: true,
      name: 'Seawood Otter',
      discovery: true,
      alerts: true,
    })),
    writeOnboarding: jest.fn(async () => true),
    INITIAL_ONBOARDING: { complete: false, discovery: false, alerts: false },
    permissionRows: jest.fn((facts: { notificationsGranted?: boolean }) => ({
      rows: [],
      notificationsGranted: facts.notificationsGranted,
    })),
    withNotificationReask: jest.fn(() => []),
    // The four native facades the app's non-mocked modules call.
    pickFiles: jest.fn(async () => [] as string[]),
    revealInFileManager: jest.fn(async () => true),
    openFile: jest.fn(async () => true),
    fileSizes: jest.fn(async (p: string[]) => p.map(() => null)),
    pickFolder: jest.fn(async () => null),
    pickFilesOrFolders: jest.fn(async () => null),
    pickMedia: jest.fn(async () => []),
    // No native album methods: Photos or Videos opens the system picker.
    albumsAvailable: jest.fn(() => false),
    albumAccess: jest.fn(async () => 'unavailable'),
    requestAlbumAccess: jest.fn(async () => 'denied'),
    listAlbums: jest.fn(async () => []),
    albumRefs: jest.fn(async () => []),
    ALBUM_SEND: { maxItems: 8, skipFailed: true },
    materializeMedia: jest.fn(async () => ''),
    folderStats: jest.fn(async () => null),
    freeBytes: jest.fn(async () => 10 * 1024 ** 3),
    fits: jest.fn(() => true),
    DEFAULT_ITEM_BYTES: 50 * 1024 ** 2,
    discardPickedCopy: jest.fn(async () => undefined),
    releaseMedia: jest.fn(async () => undefined),
    sweepPickedCopies: jest.fn(async () => undefined),
    makeThumbnail: jest.fn(async () => null),
    presentShare: jest.fn(async () => true),
    copyToClipboard: jest.fn(async () => true),
    requestBatteryExemption: jest.fn(async () => false),
    pairingBundle: jest.fn(async () => ''),
    generateQr: jest.fn(async () => ''),
    PAIRING_QR_SIZE: 512,
    scanQr: jest.fn(async () => ''),
    // R42p: the download folder and the move that fills it. `moveReceivedFiles`
    // returns the input unchanged, which is what the native side does when no
    // folder has been chosen -- so every test that does not care about the
    // feature exercises the real no-op path rather than a stub that lies.
    chooseDownloadFolder: jest.fn(async () => null),
    downloadFolderName: jest.fn(async () => null),
    clearDownloadFolder: jest.fn(async () => undefined),
    // The second argument is parallel to `paths`: the subfolder in the save
    // folder, and the album. A mock that ignores it answers the input.
    moveReceivedFiles: jest.fn(async (paths: string[], _subdirs?: string[]) => paths),
    saveToLibrary: jest.fn(async (paths: string[], _albums?: string[]) => paths),
    planRelocation: jest.fn(() => ({ library: [], folder: [] })),
    requestPhotosAccess: jest.fn(async () => false),
    photosAccessStatus: jest.fn(async () => 'unavailable'),
    relocateReceivedFiles: jest.fn(async () => undefined),
    isMedia: jest.fn(() => false),
    // Task 2 of the design-conformance P2 plan: the notification preference.
    // It defaults ON, which is the real default.
    loadNotifyPrefs: jest.fn(async () => ({ arrival: true })),
    saveNotifyPrefs: jest.fn(async () => undefined),
    // Final review 3: the iOS thumbnail gate. True keeps the decode path.
    notificationThumbsAvailable: jest.fn(async () => true),
    appInfo: jest.fn(async () => ({ version: '0.1.0', build: '1' })),
    deviceInfo: jest.fn(() => 'os: android 16 (API 36)\n'),
    formatAppInfo: jest.fn(
      (i: { version: string; build: string }) => `Version ${i.version} (build ${i.build})`,
    ),
    // The batch driver of bootstrap. A test about a large send replaces it.
    createBatchDriver: jest.fn(() => ({ start: jest.fn(), onEvent: jest.fn(), retry: jest.fn(), stop: jest.fn(), status: jest.fn(() => null), takeSkipped: jest.fn(() => 0), resume: jest.fn(async () => {}), dispose: jest.fn() })),
    ...overrides,
  };
}
