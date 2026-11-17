import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildFailedNotification, buildNotification, withThumbnail } from '../js/actions';

// Task 13c: an OPTIONAL thumbnail attachment on the macOS banner. Off by
// default: no caller passes a path, and a notification without one has no key.
const entry = { payloadId: 'p1', itemCount: 1, summary: 'IMG_1234.jpg' };
const strip = (src: string) => src.replace(/\/\/.*$/gm, '');

describe('withThumbnail', () => {
  it('adds no thumbnailPath key by default', () => {
    expect('thumbnailPath' in buildNotification(entry)).toBe(false);
    expect(JSON.parse(JSON.stringify(buildNotification(entry)))).not.toHaveProperty('thumbnailPath');
    expect(
      'thumbnailPath' in buildFailedNotification({ transferId: 't', peerDeviceId: 'd', updatedAt: 1, title: 'x', body: 'y' }),
    ).toBe(false);
  });

  it.each([[undefined], [null], ['']])('leaves the notification unchanged for %p', (path) => {
    const n = buildNotification(entry);
    expect(withThumbnail(n, path)).toEqual(n);
    expect('thumbnailPath' in withThumbnail(n, path)).toBe(false);
  });

  it('sets thumbnailPath when a path is given, and keeps the other fields', () => {
    const n = buildNotification(entry);
    const out = withThumbnail(n, 'file:///Users/x/Library/Caches/thumbs/0123.jpg');
    expect(out).toEqual({ ...n, thumbnailPath: 'file:///Users/x/Library/Caches/thumbs/0123.jpg' });
    expect(n).not.toHaveProperty('thumbnailPath');
  });
});

describe('notifyInbox keeps its old call shape', () => {
  const src = readFileSync(join(__dirname, '..', 'js', 'system-notify.ts'), 'utf8');

  it('takes the thumbnail as an optional second argument', () => {
    expect(src).toMatch(/export function notifyInbox\(\s*entry: InboxNotificationEntry,\s*options\?: \{ thumbnailPath\?: string \| null \},\s*\)/);
    expect(src).toContain('withThumbnail(buildNotification(entry), options?.thumbnailPath)');
  });
});

describe('macOS attachment rules in RNNotify.mm', () => {
  const mm = strip(readFileSync(join(__dirname, '..', 'macos', 'RNNotify.mm'), 'utf8'));

  it('reads thumbnailPath as an optional string', () => {
    expect(mm).toContain('id thumbnailPath = payload[@"thumbnailPath"];');
    expect(mm).toContain('if ([thumbnailPath isKindOfClass:[NSString class]]) {');
  });

  it('rejects a symlink, a non-regular file, and a file over 512 KiB', () => {
    expect(mm).toContain('static const long long kNotifyThumbMaxBytes = 512LL * 1024;');
    expect(mm).toMatch(/lstat\(path\.fileSystemRepresentation, &st\) == 0 && S_ISREG\(st\.st_mode\)/);
    expect(mm).toContain('st.st_size <= kNotifyThumbMaxBytes');
  });

  it('accepts only a file below <caches>/thumbs after realpath', () => {
    expect(mm).toContain('[caches URLByAppendingPathComponent:@"thumbs" isDirectory:YES]');
    expect(mm).toContain('realpath(path.fileSystemRepresentation, NULL)');
    expect(mm).toContain('if (![target hasPrefix:prefix]) return nil;');
  });

  it('attaches a COPY in the temp dir, because the attachment moves its file', () => {
    expect(mm).toContain('NSTemporaryDirectory()');
    expect(mm).toContain('[fm copyItemAtPath:target toPath:copy.path error:nil]');
    expect(mm).toMatch(/attachmentWithIdentifier:@"thumb" URL:copy /);
    expect(mm).not.toMatch(/attachmentWithIdentifier:[^\n]*URL:[^\n]*target/);
  });
});
