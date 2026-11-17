import { beforeEach, describe, expect, it, vi } from 'vitest';

const setString = vi.fn();
vi.mock('@daak/rn-clipboard', () => ({ default: { setString: (t: string) => setString(t) } }));

import { copyToClipboard } from './clipboard';

describe('copyToClipboard', () => {
  beforeEach(() => setString.mockReset());

  it('returns false when the native call resolves undefined', async () => {
    setString.mockResolvedValue(undefined);
    expect(await copyToClipboard('x')).toBe(false);
  });

  it('returns true when it resolves true', async () => {
    setString.mockResolvedValue(true);
    expect(await copyToClipboard('x')).toBe(true);
  });
});
