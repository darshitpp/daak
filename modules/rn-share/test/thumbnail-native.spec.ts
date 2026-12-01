import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The thumbnail rules live in native code. JUnit tests the Android rules
// (android/src/test/.../ThumbPathTest.kt). iOS and macOS have no unit test
// target, so this gate reads the sources and checks that each platform keeps
// the rules. The device checks in the Task 9b report cover the decode.

const ROOT = join(__dirname, '..');
const read = (...parts: string[]) => readFileSync(join(ROOT, ...parts), 'utf8');

const kotlinRules = read('android/src/main/java/dev/darshit/daak/share/ThumbPath.kt');
const kotlinModule = read('android/src/main/java/dev/darshit/daak/share/DaakShareModule.kt');
const swift = read('ios/DaakShare.swift');
const mac = read('macos/RNShare.mm');

/** The text of the function that starts at `start`, up to the next blank line at the same indent. */
function body(source: string, start: string): string {
  const at = source.indexOf(start);
  expect(at, `missing: ${start}`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf('\n\n', at);
  return source.slice(at, end < 0 ? undefined : end);
}

describe('native makeThumbnail', () => {
  it('the spec declares makeThumbnail on DaakShare and DaakSystemShare', () => {
    for (const spec of ['js/NativeDaakShare.ts', 'js/NativeDaakSystemShare.ts']) {
      expect(read(spec)).toMatch(/makeThumbnail\(path: string\): Promise<string \| null>;/);
    }
    expect(read('ios/DaakShare.mm')).toMatch(/RCT_EXTERN_METHOD\(makeThumbnail:\(NSString \*\)path/);
    expect(mac).toMatch(/RCT_EXPORT_METHOD\(makeThumbnail : \(NSString \*\)path/);
    expect(kotlinModule).toMatch(/override fun makeThumbnail\(path: String, promise: Promise\)/);
  });

  it('a path outside the allowed dirs is rejected', () => {
    // Each platform canonicalizes, refuses a symlink and a quarantine part, and
    // compares the canonical path with its roots before it opens the file.
    const kotlin = body(kotlinRules, 'fun resolve(');
    expect(kotlin).toMatch(/Files\.isSymbolicLink/);
    expect(kotlin).toMatch(/canonicalFile/);
    expect(kotlin).toMatch(/"quarantine"/);
    expect(kotlin).toMatch(/target\.startsWith\(r\) && target != r/);
    expect(kotlinModule).toMatch(/val file = ThumbPath\.resolve\(path, roots\)\n/);
    expect(kotlinModule).toMatch(/if \(file == null\) \{[\s\S]*?if \(sendName == null\) return null/);

    const ios = body(swift, 'static func resolve(');
    expect(ios).toMatch(/\.typeSymbolicLink/);
    expect(ios).toMatch(/resolvingSymlinksInPath\(\)/);
    expect(ios).toMatch(/"quarantine"/);
    expect(ios).toMatch(/target\.hasPrefix\(r\.hasSuffix\("\/"\) \? r : r \+ "\/"\)/);
    expect(swift).toMatch(/guard let file = resolve\(path\) else \{/);

    const macos = body(mac, 'static NSString *DaakThumbResolve(');
    expect(macos).toMatch(/S_ISLNK/);
    expect(macos).toMatch(/DaakRealPath\(path\)/);
    expect(macos).toMatch(/@"quarantine"/);
    expect(macos).toMatch(/\[target hasPrefix:prefix\]/);
    expect(mac).toMatch(/NSString \*file = DaakThumbResolve\(path\);\n\s+if \(file == nil\) \{[\s\S]*?if \(sendName == nil\) return done\(nil\);/);
  });

  it('a cache name never holds the file name', () => {
    // The name is a hex SHA-256 prefix of path, size, and mtime, plus `.jpg`.
    expect(body(kotlinRules, 'fun cacheName(')).toMatch(/MessageDigest\.getInstance\("SHA-256"\)[\s\S]*\.take\(32\) \+ "\.jpg"/);
    expect(body(swift, 'static func cacheName(')).toMatch(/SHA256\.hash[\s\S]*prefix\(32\)\) \+ "\.jpg"/);
    expect(body(mac, 'static NSString *DaakThumbCacheName(')).toMatch(/CC_SHA256[\s\S]*i < 16[\s\S]*@"\.jpg"/);
    for (const source of [body(kotlinRules, 'fun cacheName('), body(swift, 'static func cacheName('), body(mac, 'static NSString *DaakThumbCacheName(')]) {
      expect(source).not.toMatch(/lastPathComponent|\.name\b|getName\(/);
    }
  });

  it('every platform keeps the decode limits', () => {
    expect(kotlinRules).toMatch(/MAX_PIXELS = 64_000_000L/);
    expect(kotlinRules).toMatch(/MAX_IMAGE_BYTES = 256L \* 1024 \* 1024/);
    expect(kotlinRules).toMatch(/MAX_SIDE = 256/);
    expect(kotlinModule).toMatch(/inJustDecodeBounds = true/);
    expect(kotlinModule).toMatch(/job\.get\(5, TimeUnit\.SECONDS\)/);
    expect(kotlinModule).toMatch(/Bitmap\.CompressFormat\.JPEG, 70/);

    expect(swift).toMatch(/maxPixels = 64_000_000/);
    expect(swift).toMatch(/maxImageBytes: Int64 = 256 \* 1024 \* 1024/);
    expect(swift).toMatch(/kCGImageSourceThumbnailMaxPixelSize: maxSide/);
    expect(swift).toMatch(/kCGImageSourceCreateThumbnailFromImageAlways: true/);
    expect(swift).toMatch(/kCGImageSourceShouldCacheImmediately: true/);
    expect(swift).toMatch(/appliesPreferredTrackTransform = true/);
    expect(swift).toMatch(/deadline: TimeInterval = 5/);

    expect(mac).toMatch(/kThumbMaxPixels = 64000000LL/);
    expect(mac).toMatch(/kThumbMaxImageBytes = 256LL \* 1024 \* 1024/);
    expect(mac).toMatch(/kThumbMaxSide = 256/);
    expect(mac).toMatch(/kCGImageSourceCreateThumbnailFromImageAlways : @YES/);
    expect(mac).toMatch(/kCGImageSourceShouldCacheImmediately : @YES/);
    expect(mac).toMatch(/appliesPreferredTrackTransform = YES/);
    expect(mac).toMatch(/kThumbDeadlineSeconds = 5/);
  });

  // Fix round 1 (I1): a decode that passes its deadline keeps its slot, so a
  // peer cannot start more than 3 decodes. The slot goes back at the real end.
  it('every platform caps the running decodes, also after a deadline', () => {
    expect(kotlinModule).toMatch(/MAX_DECODES = 3/);
    expect(kotlinModule).toMatch(/if \(!decodeGate\.tryEnter\(\)\) return promise\.resolve\(null\)/);
    expect(kotlinModule).toMatch(/try \{ thumbnail\(path\) \} finally \{ decodeGate\.leave\(\) \}/);
    expect(kotlinModule).toMatch(/SynchronousQueue\(\)/);
    expect(kotlinModule).toMatch(/ThreadPoolExecutor\.AbortPolicy\(\)/);
    expect(kotlinModule).toMatch(/catch \(_: RejectedExecutionException\)/);
    expect(kotlinModule).not.toMatch(/newCachedThreadPool/);

    expect(swift).toMatch(/maxDecodes = 3/);
    expect(swift).toMatch(/guard gate\.wait\(timeout: \.now\(\)\) == \.success else \{ return done\(nil\) \}/);
    expect(swift).toMatch(/timerQueue\.asyncAfter\(deadline: \.now\(\) \+ deadline\)/);
    // Fix round 2 (N1): the cancel runs off the serial timer queue.
    expect(swift).toMatch(/if let generator \{ queue\.async \{ generator\.cancelAllCGImageGeneration\(\) \} \}/);
    expect(swift).not.toMatch(/job\.generator\?\.cancelAllCGImageGeneration/);
    expect(swift).toMatch(/finish\(result\)\n\s+\/\/ The decode really ends here, so its slot goes back\.\n\s+gate\.signal\(\)/);

    expect(mac).toMatch(/kThumbMaxDecodes = 3/);
    expect(mac).toMatch(/dispatch_semaphore_wait\(DaakThumbGate\(\), DISPATCH_TIME_NOW\) != 0/);
    expect(mac).toMatch(/kThumbDeadlineSeconds \* NSEC_PER_SEC\), DaakThumbTimerQueue\(\)/);
    expect(mac).toMatch(/dispatch_async\(DaakThumbQueue\(\), \^\{ \[generator cancelAllCGImageGeneration\]; \}\)/);
    expect(mac).not.toMatch(/\[job\.generator cancelAllCGImageGeneration\]/);
    expect(mac).toMatch(/dispatch_semaphore_signal\(DaakThumbGate\(\)\)/);
  });

  // Fix round 1 (I2): a reference movie must not make the decoder read another file.
  it('the video decoder reads no file but the checked one', () => {
    expect(swift).toMatch(/AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions\.forbidAll\.rawValue/);
    expect(swift).not.toMatch(/AVURLAsset\(url: url\)/);
    expect(mac).toMatch(/AVURLAssetReferenceRestrictionsKey : @\(AVAssetReferenceRestrictionForbidAll\)/);
    expect(mac).not.toMatch(/URLAssetWithURL:url options:nil/);
    expect(kotlinModule).toMatch(/FileInputStream\(file\)\.use \{ retriever\.setDataSource\(it\.fd\) \}/);
    expect(kotlinModule).not.toMatch(/setDataSource\(file\.path\)/);
  });
});

// Task 3. A pin test: the notification thumbnail must not widen the roots.
describe('the makeThumbnail roots are unchanged', () => {
  it('iOS reads only daak/downloads and daak-send', () => {
    const roots = body(swift, 'private static func roots()');
    expect(roots.match(/appendingPathComponent\("[^"]+"/g)).toEqual([
      'appendingPathComponent("daak/downloads"',
      'appendingPathComponent("daak-send"',
    ]);
  });

  it('macOS reads only daak/downloads and daak-send', () => {
    const macos = body(mac, 'static NSString *DaakThumbResolve(') + body(mac, 'static NSURL *DaakThumbSendRoot(');
    expect(macos.match(/URLByAppendingPathComponent:@"[^"]+"/g)).toEqual([
      'URLByAppendingPathComponent:@"daak/downloads"',
      'URLByAppendingPathComponent:@"daak-send"',
    ]);
    // The roots are checked after realpath, as before.
    expect(body(mac, 'static NSString *DaakThumbResolve(')).toMatch(/DaakRealPath\(DaakThumbSendRoot\(\)\.path\)/);
  });

  it('Android reads only daak/downloads and daak-send', () => {
    expect(kotlinModule).toContain('val roots = listOf(File(ctx.filesDir, "daak/downloads"), sendRoot)');
    expect(kotlinModule).toContain('val sendRoot = File(ctx.cacheDir, "daak-send")');
    expect(kotlinModule.match(/val roots = /g)).toHaveLength(1);
  });
});

// Task 3: a notification thumbnail of a transfer that is gone is deleted.
describe('native discardThumbnail', () => {
  it('iOS and macOS export it', () => {
    expect(read('ios/DaakShare.mm')).toMatch(/RCT_EXTERN_METHOD\(discardThumbnail:\(NSString \*\)path/);
    expect(mac).toMatch(/RCT_EXPORT_METHOD\(discardThumbnail : \(NSString \*\)path/);
  });

  // Final review: the JS host makes a notification thumbnail on iOS and macOS
  // only. Android decodes savedPaths in the native post and never calls the
  // method. So Android has no delete rule. Rule B4 (nativeStoreAndPaths.test.ts)
  // still needs a Kotlin override: the codegen body of an optional method
  // never settles. The override deletes nothing and resolves at once.
  it('Android discardThumbnail deletes nothing and resolves, and no discard rule exists', () => {
    const fn = body(kotlinModule, 'override fun discardThumbnail(');
    expect(fn).toContain('promise.resolve(null)');
    expect(fn).not.toMatch(/delete\(|ThumbPath\.|File\(/);
    expect(kotlinRules).not.toContain('discardTarget');
    expect(read('js/NativeDaakShare.ts')).toMatch(/^ {2}discardThumbnail\?\(path: string\): Promise<void>;/m);
  });

  it('deletes only a cache name directly in <caches>/thumbs', () => {
    const ios = body(swift, 'static func discard(');
    expect(ios).toContain('^[0-9a-f]{32}\\\\.jpg$');
    expect(ios).toMatch(/realpath|realPath/);
    expect(ios).toContain('removeItem(at: dir.appendingPathComponent(name))');

    const macos = body(mac, 'static void DaakThumbDiscard(');
    expect(macos).toContain('^[0-9a-f]{32}\\\\.jpg$');
    expect(macos).toContain('DaakRealPath(');
    expect(macos).toContain('removeItemAtURL:[dir URLByAppendingPathComponent:name]');
  });
});

// Task 2 (picker thumbnails). The sender makes the thumbnail before the copy is
// deleted. The native side names it from the path alone and finds it again when
// the file is gone. The folder stays at 10 MiB or less.
describe('thumbnail of a staged copy and the folder cap', () => {
  it('a copy under daak-send gets a name from the path alone, after a lexical check', () => {
    const kotlin = body(kotlinRules, 'fun sendCopyName(');
    expect(kotlin).toMatch(/path\.contains\('\\u0000'\) \|\| !path\.startsWith\("\/"\)/);
    expect(kotlin).toMatch(/it == "\.\." \|\| it == "\."/);
    expect(kotlin).toMatch(/parts\.size >= r\.size \+ 2/);
    expect(kotlin).toMatch(/SHA-256/);
    expect(kotlin).not.toMatch(/canonicalFile|length\(\)|lastModified|isFile|exists\(/);

    const ios = body(swift, 'static func sendCopyName(');
    expect(ios).toMatch(/path\.hasPrefix\("\/"\), !path\.contains\("\\u\{0\}"\)/);
    expect(ios).toMatch(/given\.contains\("\.\."\) \|\| given\.contains\("\."\)/);
    expect(ios).toMatch(/given\.count >= \$0\.count \+ 2/);
    expect(ios).toMatch(/SHA256\.hash/);
    expect(ios).not.toMatch(/attributesOfItem|fileExists/);

    const macos = body(mac, 'static NSString *DaakThumbSendName(');
    expect(macos).toMatch(/\[path hasPrefix:@"\/"\]/);
    expect(macos).toMatch(/containsObject:@"\.\."\] \|\| \[parts containsObject:@"\."\]/);
    expect(macos).toMatch(/parts\.count >= r\.count \+ 2/);
    expect(macos).toMatch(/CC_SHA256/);
    expect(macos).not.toMatch(/attributesOfItem|fileExistsAtPath|lstat|stat\(/);
  });

  it('the send name rule uses the path only, and a download keeps the size and mtime rule', () => {
    expect(kotlinModule).toMatch(/val sendName = ThumbPath\.sendCopyName\(path, sendRoot\)/);
    expect(kotlinModule).toMatch(/val name = sendName \?: ThumbPath\.cacheName\(file\.path, size, file\.lastModified\(\)\)/);
    expect(swift).toMatch(/let sendName = sendCopyName\(path, sendRoot: sendRoot\(\)\)/);
    expect(swift).toMatch(/sendName \?\? cacheName\(file\.path, size: size, mtime: millis\)/);
    expect(mac).toMatch(/NSString \*sendName = DaakThumbSendName\(path\);/);
    expect(mac).toMatch(/sendName \?: DaakThumbCacheName\(file, size, millis\)/);
  });

  it('a missing file returns the thumbnail that exists, and the lookup follows the lexical check', () => {
    // The lookup uses sendName, which the lexical check made. No other path reaches it.
    expect(kotlinModule).toMatch(/val kept = File\(dir, sendName\)/);
    expect(kotlinModule).toMatch(/kept\.setLastModified\(System\.currentTimeMillis\(\)\)/);
    expect(swift).toMatch(/let kept = dir\.appendingPathComponent\(sendName\)/);
    expect(swift).toMatch(/\.modificationDate: Date\(\)\], ofItemAtPath: kept\.path/);
    expect(mac).toMatch(/NSURL \*kept = \[dir URLByAppendingPathComponent:sendName\];/);
    expect(mac).toMatch(/NSFileModificationDate : \[NSDate date\]\} ofItemAtPath:kept\.path/);
    // The lexical check runs before the resolve and before any read.
    expect(kotlinModule.indexOf('ThumbPath.sendCopyName(path')).toBeLessThan(kotlinModule.indexOf('ThumbPath.resolve(path, roots)'));
    expect(swift.indexOf('sendCopyName(path, sendRoot')).toBeLessThan(swift.indexOf('guard let file = resolve(path) else'));
    expect(mac.indexOf('DaakThumbSendName(path);')).toBeLessThan(mac.indexOf('NSString *file = DaakThumbResolve(path);'));
  });

  it('every platform caps <caches>/thumbs at 10 MiB, trims the oldest first, and keeps the new file', () => {
    expect(kotlinRules).toMatch(/THUMB_DIR_CAP_BYTES = 10L \* 1024 \* 1024/);
    expect(swift).toMatch(/thumbDirCapBytes: Int64 = 10 \* 1024 \* 1024/);
    expect(mac).toMatch(/kThumbDirCapBytes = 10LL \* 1024 \* 1024/);

    expect(body(kotlinRules, 'fun trim(')).toMatch(/sortedBy \{ it\.lastModified\(\) \}[\s\S]*absoluteFile == keepPath\) continue/);
    expect(body(swift, 'static func trim(')).toMatch(/sorted\(by: \{ \$0\.mtime < \$1\.mtime \}\)[\s\S]*file\.url\.path == keep\.path \{ continue \}/);
    expect(body(mac, 'static void DaakThumbTrim(')).toMatch(/compare:y\[@"mtime"\][\s\S]*isEqualToString:keep\.path\]\) continue/);

    // The trim runs after each new write, with the file just written as `keep`.
    expect(kotlinModule).toMatch(/ThumbPath\.trim\(dir, ThumbPath\.THUMB_DIR_CAP_BYTES, out\)/);
    expect(swift).toMatch(/trim\(out\.deletingLastPathComponent\(\), cap: thumbDirCapBytes, keep: out\)/);
    expect(mac).toMatch(/DaakThumbTrim\(out\.URLByDeletingLastPathComponent, kThumbDirCapBytes, out\)/);
  });

  it('the 7-day sweep stays', () => {
    expect(read('..', 'rn-fspaths', 'ios', 'DaakFsPaths.swift')).toMatch(/thumbnailMaxAge: TimeInterval = 7 \* 24 \* 60 \* 60/);
    expect(read('..', 'rn-fspaths', 'macos', 'DaakFsPaths.swift')).toMatch(/7 days/);
    expect(read('..', 'rn-fspaths', 'android', 'src', 'main', 'java', 'dev', 'darshit', 'daak', 'fspaths', 'DaakFsPathsModule.kt')).toMatch(/7 days/);
  });
});
