import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// JUnit tests the pure rules (AlbumAccessTest.kt, AlbumCoverTest). This gate
// reads the Android source and checks that listAlbums builds the covers safely.

const dir = join(__dirname, '..', 'android/src/main/java/dev/darshit/daak/share');
const module = readFileSync(join(dir, 'DaakShareModule.kt'), 'utf8');

function body(source: string, start: string): string {
  const at = source.indexOf(start);
  expect(at, `missing: ${start}`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf('\n  }\n', at);
  return source.slice(at, end < 0 ? undefined : end);
}

describe('Android album covers', () => {
  const list = body(module, 'override fun listAlbums(');
  const covers = body(module, 'private fun albumCovers(');
  const cover = body(module, 'private fun albumCover(');

  it('listAlbums keeps the denied guard and sets coverUri only when a cover exists', () => {
    expect(list).toMatch(/albumState\(\) == "denied"\) return@thread promise\.resolve\("\[\]"\)/);
    expect(list).toMatch(/DaakAlbums\.newestByBucket\(rows\)/);
    expect(list).toMatch(/covers\[a\.id\]\?\.let \{ o\.put\("coverUri", it\) \}/);
    // One MediaStore query serves the groups and the covers.
    expect(list.match(/queryMedia\(/g)).toHaveLength(1);
  });

  it('covers build on at most 4 threads with a total time limit', () => {
    expect(module).toMatch(/ALBUM_COVER_THREADS = 4/);
    expect(module).toMatch(/ALBUM_COVER_BUDGET_MS = 4_000L/);
    expect(covers).toMatch(/newFixedThreadPool\(ALBUM_COVER_THREADS\)/);
    expect(covers).toMatch(/invokeAll\(tasks, ALBUM_COVER_BUDGET_MS, TimeUnit\.MILLISECONDS\)/);
    expect(covers).toMatch(/shutdownNow\(\)/);
  });

  it('one cover uses the content URI of the item, never a path from JavaScript', () => {
    expect(cover).toMatch(/ContentUris\.withAppendedId\(base, row\.id\)/);
    expect(cover).toMatch(/loadThumbnail\(uri, android\.util\.Size\(ThumbPath\.MAX_SIDE, ThumbPath\.MAX_SIDE\), null\)/);
    expect(cover).toMatch(/SDK_INT >= 29/);
  });

  it('the cover file is named by the bucket and item, reused, written through .tmp, and trimmed', () => {
    expect(cover).toMatch(/DaakAlbums\.coverName\(bucket, row\.id, row\.video\)/);
    expect(cover).toMatch(/out\.isFile && out\.length\(\) > 0/);
    expect(cover).toMatch(/\.tmp"\)/);
    expect(cover).toMatch(/tmp\.renameTo\(out\)/);
    expect(cover).toMatch(/ThumbPath\.trim\(dir, ThumbPath\.THUMB_DIR_CAP_BYTES, out\)/);
    expect(cover).toMatch(/catch \(_: Throwable\) \{\s*return null/);
  });
});
