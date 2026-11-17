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
    expect(mm).toContain('if ([thumbnailPath isKindOfClass:[NSString class]] && !DaakNotifyScreenLocked()) {');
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

// Task 3: a failed attachment can leave its copy in <tmp>/daak-notify. The
// module start deletes each copy older than 1 day.
describe('macOS startup sweep of notification copies', () => {
  const mm = strip(readFileSync(join(__dirname, '..', 'macos', 'RNNotify.mm'), 'utf8'));

  it('deletes copies older than 1 day in daak-notify only', () => {
    expect(mm).toContain('static const NSTimeInterval kNotifyThumbMaxAge = 24 * 60 * 60;');
    expect(mm).toMatch(/static void DaakNotifySweepCopies\(void\) \{[\s\S]*?@"daak-notify"[\s\S]*?kNotifyThumbMaxAge[\s\S]*?removeItemAtURL/);
  });

  it('runs once at module start, off the main thread', () => {
    expect(mm).toMatch(/- \(instancetype\)init \{[\s\S]*?dispatch_async\(dispatch_get_global_queue\(QOS_CLASS_UTILITY, 0\), \^\{\s*DaakNotifySweepCopies\(\);/);
  });
});

// Fix round 1: a locked macOS screen gets no attachment. The banner still
// posts with its title and body. DaakNotifyLock.h holds the pure decision.
describe('macOS attaches no thumbnail while the screen is locked', () => {
  const mm = strip(readFileSync(join(__dirname, '..', 'macos', 'RNNotify.mm'), 'utf8'));
  const lock = strip(readFileSync(join(__dirname, '..', 'macos', 'DaakNotifyLock.h'), 'utf8'));

  it('counts a nil session, a true key and an unknown value as locked', () => {
    expect(lock).toContain('static inline BOOL DaakNotifySessionLocked(NSDictionary *session)');
    expect(lock).toContain('if (session == nil) return YES;');
    expect(lock).toContain('@"CGSSessionScreenIsLocked"');
    expect(lock).toContain('if (value == nil) return NO;');
    expect(lock).toContain('if (![value isKindOfClass:[NSNumber class]]) return YES;');
  });

  it('reads the session dictionary and checks it before the attachment', () => {
    expect(mm).toContain('#import "DaakNotifyLock.h"');
    expect(mm).toContain('CGSessionCopyCurrentDictionary()');
    expect(mm).toMatch(/if \(\[thumbnailPath isKindOfClass:\[NSString class\]\] && !DaakNotifyScreenLocked\(\)\) \{/);
  });
});
