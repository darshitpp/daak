// The barrel of @daak/platform is mocked, so the cbor-x ESM barrel never loads.
jest.mock('@daak/platform', () => ({ albumsAvailable: () => true }));
jest.mock('../bootstrap', () => ({ batchDriver: jest.fn(), onBatchChange: jest.fn() }));

describe('attachedAlbums', () => {
  it.each([['ios', true], ['android', false]] as const)('on %s the iCloud flag is %s', (os, flag) => {
    jest.isolateModules(() => {
      // The module reads Platform.OS when it loads, so set it on the fresh copy.
      const { Platform } = require('react-native');
      Platform.OS = os;
      const { attachedAlbums } = require('../SendFlow');
      expect(attachedAlbums()?.iCloud).toBe(flag);
    });
  });
});
