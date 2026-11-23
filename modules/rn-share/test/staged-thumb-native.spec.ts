import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// JUnit tests the pure rules (GivenTokensTest). This gate reads the Android
// source and checks that makeThumbnail decodes a token only after the module
// gave it out, and decodes it small.

const dir = join(__dirname, '..', 'android/src/main/java/dev/darshit/daak/share');
const module = readFileSync(join(dir, 'DaakShareModule.kt'), 'utf8');
const thumbPath = readFileSync(join(dir, 'ThumbPath.kt'), 'utf8');

function body(source: string, start: string): string {
  const at = source.indexOf(start);
  expect(at, `missing: ${start}`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf('\n  }\n', at);
  return source.slice(at, end < 0 ? undefined : end);
}

describe('Android staged photo thumbnails', () => {
  const thumb = body(module, 'private fun thumbnail(');
  const tokenThumb = body(module, 'private fun tokenThumbnail(');
  const tokenImage = body(module, 'private fun tokenImage(');
  const tokenPoster = body(module, 'private fun tokenPoster(');

  it('the set of given tokens is bounded and the oldest leaves', () => {
    expect(thumbPath).toMatch(/class GivenTokens\(private val cap: Int\)/);
    expect(thumbPath).toMatch(/removeEldestEntry/);
    expect(module).toMatch(/GivenTokens\(20_000\)/);
  });

  it('pickMedia and albumRefs record each token that they give out', () => {
    expect(body(module, 'private fun describePicked(')).toMatch(/givenTokens\.add\(uri\.toString\(\)\)/);
    expect(body(module, 'override fun albumRefs(')).toMatch(/givenTokens\.add\(r\.token\)/);
  });

  it('thumbnail decodes a token only when the module gave it out, before the path rules', () => {
    expect(thumb).toMatch(/givenTokens\.contains\(path\)/);
    expect(thumb).toMatch(/tokenThumbnail\(path, /);
    expect(thumb.indexOf('givenTokens.contains(path)')).toBeLessThan(thumb.indexOf('ThumbPath.resolve('));
  });

  it('a token decodes small, never at full size', () => {
    expect(tokenThumb).toMatch(/ThumbPath\.tokenCacheName\(token\)/);
    expect(tokenImage).toMatch(/loadThumbnail\(uri, android\.util\.Size\(ThumbPath\.MAX_SIDE, ThumbPath\.MAX_SIDE\), null\)/);
    expect(tokenImage).toMatch(/SDK_INT >= 29/);
    expect(tokenImage).toMatch(/inJustDecodeBounds = true/);
    expect(tokenImage).toMatch(/ThumbPath\.tooLarge\(/);
    expect(tokenImage).toMatch(/inSampleSize = ThumbPath\.sampleSize/);
    expect(tokenPoster).toMatch(/retriever\.setDataSource\(ctx, uri\)/);
    expect(tokenPoster).toMatch(/ThumbPath\.tooLarge\(/);
  });

  it('the token thumbnail is written through .tmp, renamed, and trimmed', () => {
    expect(tokenThumb).toMatch(/\.tmp"\)/);
    expect(tokenThumb).toMatch(/tmp\.renameTo\(out\)/);
    expect(tokenThumb).toMatch(/ThumbPath\.trim\(dir, ThumbPath\.THUMB_DIR_CAP_BYTES, out\)/);
  });
});
