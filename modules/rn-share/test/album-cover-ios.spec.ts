import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// iOS has no unit test target. This gate reads the Swift source and checks the
// album cover rules (Task 4 of the picker thumbnails plan).

const swift = readFileSync(join(__dirname, '..', 'ios', 'DaakShare.swift'), 'utf8');

function fnOf(source: string, start: string): string {
  const at = source.indexOf(start);
  expect(at, `missing: ${start}`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf('\n\n', at);
  return source.slice(at, end < 0 ? undefined : end);
}

describe('iOS album cover', () => {
  it('the cover name is a SHA-256 of "cover" and the three ids, 32 hex plus .jpg', () => {
    const name = fnOf(swift, 'static func coverName(');
    expect(name).toContain('"cover\\u{0}\\(collectionId)\\u{0}\\(assetId)\\u{0}\\(modifiedMillis)"');
    expect(name).toMatch(/SHA256\.hash[\s\S]*prefix\(32\)\) \+ "\.jpg"/);
  });

  it('listAlbums sets coverUri only when a cover exists, and keeps the access guard', () => {
    const list = fnOf(swift, '@objc func listAlbums(');
    expect(list).toContain('guard Self.canReadAlbums() else { resolve("[]"); return }');
    expect(list).toContain('DaakThumb.albumCover(');
    expect(list).toMatch(/\["coverUri"\] = /);
    expect(list).toMatch(/coverBudget|coverDeadline/);
  });

  it('the cover work stops after about 4 s in total', () => {
    expect(swift).toContain('static let coverTotalDeadline: TimeInterval = 4');
    const cover = fnOf(swift, 'static func albumCover(');
    expect(cover).toMatch(/Date\(\) < (until|end)|until|end/);
  });

  it('the cover request never downloads and uses the key asset of the album', () => {
    const cover = fnOf(swift, 'static func albumCover(');
    expect(cover).toContain('fetchMedia(in: collection)');
    expect(cover).toContain('.firstObject');
    expect(cover).toContain('isNetworkAccessAllowed = false');
    expect(cover).not.toContain('isNetworkAccessAllowed = true');
    expect(cover).toContain('deliveryMode = .highQualityFormat');
    expect(cover).toContain('isSynchronous = true');
    expect(cover).toContain('resizeMode = .fast');
    expect(cover).toContain('PHImageManager.default().requestImage');
    expect(cover).toMatch(/CGSize\(width: maxSide, height: maxSide\)/);
    expect(cover).toContain('contentMode: .aspectFill');
  });

  it('the cover goes to <caches>/thumbs, reuses a file, and trims after a write', () => {
    const cover = fnOf(swift, 'static func albumCover(');
    expect(cover).toContain('appendingPathComponent("thumbs", isDirectory: true)');
    expect(cover).toContain('coverName(');
    expect(cover).toMatch(/\.size\] as\? NSNumber/);
    expect(cover).toContain('write(cg, to: out)');
    // write() makes a .tmp file, moves it, and trims with the new file as keep.
    const write = fnOf(swift, 'static func write(_ image: CGImage');
    expect(write).toContain('.tmp');
    expect(write).toContain('moveItem(at: tmp, to: out)');
    expect(write).toContain('trim(out.deletingLastPathComponent(), cap: thumbDirCapBytes, keep: out)');
  });

  it('a failure leaves the cover out and never fails the list', () => {
    const cover = fnOf(swift, 'static func albumCover(');
    expect(cover).toContain('-> String?');
    expect(cover).not.toMatch(/try!|fatalError|reject/);
  });
});
