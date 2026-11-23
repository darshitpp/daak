import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// iOS has no unit test target. This gate reads the Swift source and checks the
// token thumbnail rules (Task 7 of the picker thumbnails plan).

const swift = readFileSync(join(__dirname, '..', 'ios', 'DaakShare.swift'), 'utf8');

function fnOf(source: string, start: string): string {
  const at = source.indexOf(start);
  expect(at, `missing: ${start}`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf('\n\n', at);
  return source.slice(at, end < 0 ? undefined : end);
}

describe('iOS token thumbnail', () => {
  it('keeps a bounded set of given-out tokens, 20000, oldest dropped', () => {
    expect(swift).toContain('static let maxGivenTokens = 20_000');
    const note = fnOf(swift, 'static func noteTokens(');
    expect(note).toContain('maxGivenTokens');
    expect(note).toMatch(/removeFirst|dropFirst/);
  });

  it('pickMedia and albumRefs record the tokens that they give out', () => {
    expect(fnOf(swift, 'private func describeMedia(')).toContain('DaakThumb.noteTokens(');
    expect(fnOf(swift, '@objc func albumRefs(')).toContain('DaakThumb.noteTokens(');
  });

  it('the cache name is a SHA-256 of "token", NUL and the token, 32 hex plus .jpg', () => {
    const name = fnOf(swift, 'static func tokenCacheName(');
    expect(name).toContain('"token\\u{0}\\(token)"');
    expect(name).toMatch(/SHA256\.hash[\s\S]*prefix\(32\)\) \+ "\.jpg"/);
  });

  it('render checks the given-out set first and never decodes another token', () => {
    const render = fnOf(swift, 'private static func render(');
    expect(render).toContain('isGivenToken(path)');
    expect(render.indexOf('isGivenToken(path)')).toBeLessThan(render.indexOf('resolve(path)'));
    const tok = fnOf(swift, 'private static func renderToken(');
    expect(tok).toContain('isGivenToken(token) else { return done(nil) }');
  });

  it('a PHAsset token never uses the network and uses the same writer', () => {
    const asset = fnOf(swift, 'private static func renderAsset(');
    expect(asset).toContain('isNetworkAccessAllowed = false');
    expect(asset).toContain('isSynchronous = true');
    expect(asset).toContain('requestImage(');
    expect(asset).toContain('write(');
  });

  it('a provider token uses the file representation, ImageIO and a video poster', () => {
    const prov = fnOf(swift, 'private static func renderProvider(');
    expect(prov).toContain('loadFileRepresentation(');
    expect(prov).toContain('decodeImage(');
    expect(prov).toContain('decodePoster(');
    expect(prov).toContain('write(');
  });

  it('makeThumbnail passes the provider lookup of this module', () => {
    expect(fnOf(swift, '@objc func makeThumbnail(')).toContain('provider');
  });
});
