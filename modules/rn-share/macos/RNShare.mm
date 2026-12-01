#import "RNShare.h"

#import <AVFoundation/AVFoundation.h>
#import <Cocoa/Cocoa.h>
#import <CommonCrypto/CommonDigest.h>
#import <ImageIO/ImageIO.h>
#import <PhotosUI/PhotosUI.h>
#import <React/RCTUtils.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#include <stdlib.h>
#include <sys/stat.h>

// The Services handler can run before the React bridge exists, so the list
// lives at class level. A lock guards it.
static NSMutableArray<NSString *> *sPendingFiles;
static NSString *const kServiceFilesPending = @"DaakServiceFilesPending";
static NSString *const kServiceFilesDismissed = @"DaakServiceFilesDismissed";


// MARK: - Thumbnails
//
// The rules of makeThumbnail. Android has the same rules in ThumbPath.kt, and
// iOS has them in DaakShare.swift (DaakThumb). Keep the three in step.

static const long long kThumbMaxPixels = 64000000LL;
static const long long kThumbMaxImageBytes = 256LL * 1024 * 1024;
static const int kThumbMaxSide = 256;
static const int64_t kThumbDeadlineSeconds = 5;

typedef NS_ENUM(NSInteger, DaakThumbKind) { DaakThumbNone, DaakThumbImage, DaakThumbVideo };

static dispatch_queue_t DaakThumbQueue(void) {
  static dispatch_queue_t queue;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    queue = dispatch_queue_create("dev.darshit.daak.thumb",
                                  dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_CONCURRENT, QOS_CLASS_UTILITY, 0));
  });
  return queue;
}

// At most this count of decodes run at one time, also after a deadline.
static const long kThumbMaxDecodes = 3;

// The deadline timers. A serial queue of its own, so a busy decode queue cannot
// make a deadline late. It also guards each DaakThumbJob.
static dispatch_queue_t DaakThumbTimerQueue(void) {
  static dispatch_queue_t queue;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    queue = dispatch_queue_create("dev.darshit.daak.thumb.deadline", DISPATCH_QUEUE_SERIAL);
  });
  return queue;
}

// One slot for each decode that runs. A decode that passes its deadline keeps
// its slot until it really ends, because ImageIO does not stop.
static dispatch_semaphore_t DaakThumbGate(void) {
  static dispatch_semaphore_t gate;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    gate = dispatch_semaphore_create(kThumbMaxDecodes);
  });
  return gate;
}

// The state of one call. Read and write it on DaakThumbTimerQueue only.
@interface DaakThumbJob : NSObject
@property(nonatomic) BOOL settled;
@property(nonatomic, strong, nullable) AVAssetImageGenerator *generator;
@end

@implementation DaakThumbJob
@end

// realpath(3) of an existing path, or nil.
static NSString *DaakRealPath(NSString *path) {
  char buf[PATH_MAX];
  if (realpath(path.fileSystemRepresentation, buf) == NULL) return nil;
  return [NSString stringWithUTF8String:buf];
}

// `<caches>/daak-send`: the Photos picker copies (pickMedia) go here.
static NSURL *DaakThumbSendRoot(void) {
  NSURL *caches = [NSFileManager.defaultManager URLsForDirectory:NSCachesDirectory inDomains:NSUserDomainMask].firstObject;
  return [caches URLByAppendingPathComponent:@"daak-send" isDirectory:YES];
}

// The canonical file of `path`, or nil. The result is a regular file below the
// receive store (its `staging` dir is below it) or below `<caches>/daak-send`
// after realpath. A file that the Files or Folders panel picked is read in
// place and is outside both roots, so it gives the tile. A path whose last part
// is a symlink gives nil. A path with a `quarantine` part gives nil.
static NSString *DaakThumbResolve(NSString *path) {
  if (![path hasPrefix:@"/"]) return nil;
  struct stat st;
  if (lstat(path.fileSystemRepresentation, &st) != 0 || S_ISLNK(st.st_mode)) return nil;
  NSString *target = DaakRealPath(path);
  if (target == nil) return nil;
  if ([target.pathComponents containsObject:@"quarantine"]) return nil;
  NSURL *docs = [NSFileManager.defaultManager URLsForDirectory:NSDocumentDirectory inDomains:NSUserDomainMask].firstObject;
  NSString *root = DaakRealPath([docs URLByAppendingPathComponent:@"daak/downloads" isDirectory:YES].path);
  NSString *sendRoot = DaakRealPath(DaakThumbSendRoot().path);
  BOOL inside = NO;
  for (NSString *r in @[ root ?: @"", sendRoot ?: @"" ]) {
    if (r.length == 0) continue;
    NSString *prefix = [r hasSuffix:@"/"] ? r : [r stringByAppendingString:@"/"];
    if ([target hasPrefix:prefix]) inside = YES;
  }
  if (!inside) return nil;
  if (stat(target.fileSystemRepresentation, &st) != 0 || !S_ISREG(st.st_mode)) return nil;
  return target;
}

// The cache name of a copy under `<caches>/daak-send`, or nil. The name comes
// from the path alone: the uuid folder makes the path unique, so the name stays
// the same after the copy is deleted. The check is lexical, so it reads no
// file. The path must be absolute, with no NUL and no `.` or `..` part, and at
// least a uuid folder and a name below the root. The root matches by its given
// path or by its realpath.
static NSString *DaakThumbSendName(NSString *path) {
  if (![path hasPrefix:@"/"] || [path containsString:[NSString stringWithFormat:@"%C", (unichar)0]]) return nil;
  NSMutableArray<NSString *> *parts = [NSMutableArray array];
  for (NSString *p in [path componentsSeparatedByString:@"/"]) {
    if (p.length > 0) [parts addObject:p];
  }
  if ([parts containsObject:@".."] || [parts containsObject:@"."]) return nil;
  NSURL *sendRoot = DaakThumbSendRoot();
  NSMutableArray<NSString *> *roots = [NSMutableArray arrayWithObject:sendRoot.path];
  NSString *real = DaakRealPath(sendRoot.path);
  if (real != nil) [roots addObject:real];
  BOOL under = NO;
  for (NSString *root in roots) {
    NSMutableArray<NSString *> *r = [NSMutableArray array];
    for (NSString *p in [root componentsSeparatedByString:@"/"]) {
      if (p.length > 0) [r addObject:p];
    }
    if (parts.count >= r.count + 2 && [[parts subarrayWithRange:NSMakeRange(0, r.count)] isEqualToArray:r]) under = YES;
  }
  if (!under) return nil;
  NSString *key = [NSString stringWithFormat:@"send%C%@", (unichar)0, [parts componentsJoinedByString:@"/"]];
  NSData *data = [key dataUsingEncoding:NSUTF8StringEncoding];
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
  NSMutableString *hex = [NSMutableString stringWithCapacity:36];
  for (int i = 0; i < 16; i++) [hex appendFormat:@"%02x", digest[i]];
  [hex appendString:@".jpg"];
  return hex;
}

// `<caches>/thumbs` holds at most this many bytes after each write.
static const long long kThumbDirCapBytes = 10LL * 1024 * 1024;

// Deletes the files of `dir` with the oldest modified time first, until the
// files total `cap` bytes or less. It never deletes `keep`. A `.tmp` file is a
// write that runs now, so it stays and does not count.
static void DaakThumbTrim(NSURL *dir, long long cap, NSURL *keep) {
  NSFileManager *fm = NSFileManager.defaultManager;
  NSArray<NSString *> *names = [fm contentsOfDirectoryAtPath:dir.path error:nil];
  NSMutableArray<NSDictionary *> *files = [NSMutableArray array];
  long long total = 0;
  for (NSString *name in names) {
    if ([name hasSuffix:@".tmp"]) continue;
    NSString *full = [dir.path stringByAppendingPathComponent:name];
    NSDictionary *attrs = [fm attributesOfItemAtPath:full error:nil];
    if (attrs == nil || ![attrs.fileType isEqualToString:NSFileTypeRegular]) continue;
    total += (long long)attrs.fileSize;
    [files addObject:@{@"path" : full, @"size" : @(attrs.fileSize), @"mtime" : attrs.fileModificationDate ?: [NSDate distantPast]}];
  }
  [files sortUsingComparator:^NSComparisonResult(NSDictionary *x, NSDictionary *y) {
    return [x[@"mtime"] compare:y[@"mtime"]];
  }];
  for (NSDictionary *f in files) {
    if (total <= cap) return;
    if ([f[@"path"] isEqualToString:keep.path]) continue;
    if ([fm removeItemAtPath:f[@"path"] error:nil]) total -= [f[@"size"] longLongValue];
  }
}

// The first 32 hex digits of SHA-256 over the canonical path, the size, and the
// mtime. The name never holds the peer file name.
static NSString *DaakThumbCacheName(NSString *path, long long size, long long mtimeMillis) {
  NSString *key = [NSString stringWithFormat:@"%@%C%lld%C%lld", path, (unichar)0, size, (unichar)0, mtimeMillis];
  NSData *data = [key dataUsingEncoding:NSUTF8StringEncoding];
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
  NSMutableString *hex = [NSMutableString stringWithCapacity:36];
  for (int i = 0; i < 16; i++) [hex appendFormat:@"%02x", digest[i]];
  [hex appendString:@".jpg"];
  return hex;
}

static BOOL DaakThumbTooLarge(long long width, long long height) {
  return width <= 0 || height <= 0 || width * height > kThumbMaxPixels;
}

// The type from the first 12 bytes of the file. The file name is not used.
static DaakThumbKind DaakThumbSniff(NSData *header) {
  const unsigned char *h = (const unsigned char *)header.bytes;
  NSUInteger n = header.length;
  BOOL (^at)(NSUInteger, const char *, NSUInteger) = ^BOOL(NSUInteger i, const char *b, NSUInteger len) {
    return n >= i + len && memcmp(h + i, b, len) == 0;
  };
  if (at(0, "\xFF\xD8\xFF", 3)) return DaakThumbImage;
  if (at(0, "\x89PNG\r\n\x1A\n", 8)) return DaakThumbImage;
  if (at(0, "GIF87a", 6) || at(0, "GIF89a", 6)) return DaakThumbImage;
  if (at(0, "RIFF", 4) && at(8, "WEBP", 4)) return DaakThumbImage;
  if (at(4, "ftyp", 4) && n >= 12) {
    NSString *brand = [[NSString alloc] initWithBytes:h + 8 length:4 encoding:NSASCIIStringEncoding];
    if (brand == nil) return DaakThumbNone;
    NSSet *heif = [NSSet setWithArray:@[ @"heic", @"heix", @"heim", @"heis", @"hevc", @"hevx", @"mif1", @"msf1" ]];
    if ([heif containsObject:brand]) return DaakThumbImage;
    if ([brand isEqualToString:@"avif"] || [brand isEqualToString:@"avis"]) return DaakThumbNone;
    return DaakThumbVideo;
  }
  return DaakThumbNone;
}

// The size first, then an ImageIO thumbnail, so a decompression bomb never gets
// a full-size buffer. The caller releases the result.
static CGImageRef DaakThumbDecodeImage(NSURL *url) {
  NSDictionary *noCache = @{(__bridge NSString *)kCGImageSourceShouldCache : @NO};
  CGImageSourceRef source = CGImageSourceCreateWithURL((__bridge CFURLRef)url, (__bridge CFDictionaryRef)noCache);
  if (source == NULL) return NULL;
  CGImageRef image = NULL;
  NSDictionary *props = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(source, 0, (__bridge CFDictionaryRef)noCache));
  NSNumber *w = props[(__bridge NSString *)kCGImagePropertyPixelWidth];
  NSNumber *h = props[(__bridge NSString *)kCGImagePropertyPixelHeight];
  if ([w isKindOfClass:NSNumber.class] && [h isKindOfClass:NSNumber.class] &&
      !DaakThumbTooLarge(w.longLongValue, h.longLongValue)) {
    NSDictionary *opts = @{
      (__bridge NSString *)kCGImageSourceCreateThumbnailFromImageAlways : @YES,
      (__bridge NSString *)kCGImageSourceThumbnailMaxPixelSize : @(kThumbMaxSide),
      (__bridge NSString *)kCGImageSourceShouldCacheImmediately : @YES,
      (__bridge NSString *)kCGImageSourceCreateThumbnailWithTransform : @YES,
    };
    image = CGImageSourceCreateThumbnailAtIndex(source, 0, (__bridge CFDictionaryRef)opts);
  }
  CFRelease(source);
  return image;
}

// Write a JPEG (quality 0.7) to a temporary file, then move it to `out`.
static NSString *DaakThumbWrite(CGImageRef image, NSURL *out) {
  if (image == NULL) return nil;
  NSFileManager *fm = NSFileManager.defaultManager;
  NSString *tmpName = [NSString stringWithFormat:@"%@.%@.tmp", out.lastPathComponent, NSUUID.UUID.UUIDString];
  NSURL *tmp = [out.URLByDeletingLastPathComponent URLByAppendingPathComponent:tmpName];
  CGImageDestinationRef dest = CGImageDestinationCreateWithURL((__bridge CFURLRef)tmp, CFSTR("public.jpeg"), 1, NULL);
  if (dest == NULL) return nil;
  NSDictionary *props = @{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality : @0.7};
  CGImageDestinationAddImage(dest, image, (__bridge CFDictionaryRef)props);
  BOOL ok = CGImageDestinationFinalize(dest);
  CFRelease(dest);
  // A second call for the same file can win the move. Its file is the same.
  if (ok && ![fm moveItemAtURL:tmp toURL:out error:nil] && ![fm fileExistsAtPath:out.path]) ok = NO;
  [fm removeItemAtURL:tmp error:nil];
  if (ok) DaakThumbTrim(out.URLByDeletingLastPathComponent, kThumbDirCapBytes, out);
  return ok ? out.absoluteString : nil;
}

// Deletes `<caches>/thumbs/<name>` when `raw` (a path or a file:// URL) names a
// cache name directly in that dir (Task 3). Any other path does nothing.
static void DaakThumbDiscard(NSString *raw) {
  NSString *path = [raw hasPrefix:@"file://"] ? [NSURL URLWithString:raw].path : raw;
  if (path.length == 0 || ![path hasPrefix:@"/"]) return;
  NSString *name = path.lastPathComponent;
  if ([name rangeOfString:@"^[0-9a-f]{32}\\.jpg$" options:NSRegularExpressionSearch].location == NSNotFound) return;
  NSFileManager *fm = NSFileManager.defaultManager;
  NSURL *caches = [fm URLsForDirectory:NSCachesDirectory inDomains:NSUserDomainMask].firstObject;
  NSURL *dir = [caches URLByAppendingPathComponent:@"thumbs" isDirectory:YES];
  NSString *root = DaakRealPath(dir.path);
  NSString *parent = DaakRealPath(path.stringByDeletingLastPathComponent);
  if (root == nil || parent == nil || ![root isEqualToString:parent]) return;
  [fm removeItemAtURL:[dir URLByAppendingPathComponent:name] error:nil];
}

// Calls `done` exactly once, when the decode really ends.
static void DaakThumbRender(NSString *path, DaakThumbJob *job, void (^done)(NSString *_Nullable)) {
  NSFileManager *fm = NSFileManager.defaultManager;
  NSURL *caches = [fm URLsForDirectory:NSCachesDirectory inDomains:NSUserDomainMask].firstObject;
  NSURL *dir = [caches URLByAppendingPathComponent:@"thumbs" isDirectory:YES];
  [fm createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil];
  // A copy under daak-send has a name from its path alone. The check is
  // lexical, so it runs before any file is read.
  NSString *sendName = DaakThumbSendName(path);
  NSString *file = DaakThumbResolve(path);
  if (file == nil) {
    // The copy is deleted after the send. Its thumbnail stays.
    if (sendName == nil) return done(nil);
    NSURL *kept = [dir URLByAppendingPathComponent:sendName];
    NSDictionary *keptAttrs = [fm attributesOfItemAtPath:kept.path error:nil];
    if (keptAttrs == nil || keptAttrs.fileSize <= 0) return done(nil);
    [fm setAttributes:@{NSFileModificationDate : [NSDate date]} ofItemAtPath:kept.path error:nil];
    return done(kept.absoluteString);
  }
  NSDictionary *attrs = [fm attributesOfItemAtPath:file error:nil];
  NSDate *mtime = attrs.fileModificationDate;
  if (attrs == nil || mtime == nil) return done(nil);
  long long size = (long long)attrs.fileSize;
  NSFileHandle *handle = [NSFileHandle fileHandleForReadingAtPath:file];
  NSData *header = [handle readDataUpToLength:12 error:nil];
  [handle closeAndReturnError:nil];
  DaakThumbKind kind = header != nil ? DaakThumbSniff(header) : DaakThumbNone;
  if (kind == DaakThumbNone) return done(nil);

  long long millis = llround(mtime.timeIntervalSince1970 * 1000.0);
  NSURL *out = [dir URLByAppendingPathComponent:sendName ?: DaakThumbCacheName(file, size, millis)];
  NSDictionary *made = [fm attributesOfItemAtPath:out.path error:nil];
  if (made != nil && made.fileSize > 0) {
    // The sweep deletes a thumbnail that nobody used for 7 days.
    [fm setAttributes:@{NSFileModificationDate : [NSDate date]} ofItemAtPath:out.path error:nil];
    return done(out.absoluteString);
  }
  NSURL *url = [NSURL fileURLWithPath:file];
  if (kind == DaakThumbImage) {
    if (size > kThumbMaxImageBytes) return done(nil);
    CGImageRef image = DaakThumbDecodeImage(url);
    NSString *result = DaakThumbWrite(image, out);
    if (image != NULL) CGImageRelease(image);
    return done(result);
  }
  // The poster frame of a video. AVFoundation runs it off the main thread.
  // ForbidAll: a QuickTime reference movie cannot make AVFoundation read another
  // file. The default allows a local-to-local reference, and that file is not
  // under the path check.
  NSDictionary *assetOptions = @{AVURLAssetReferenceRestrictionsKey : @(AVAssetReferenceRestrictionForbidAll)};
  AVAssetImageGenerator *generator =
      [AVAssetImageGenerator assetImageGeneratorWithAsset:[AVURLAsset URLAssetWithURL:url options:assetOptions]];
  generator.appliesPreferredTrackTransform = YES;
  generator.maximumSize = CGSizeMake(kThumbMaxSide, kThumbMaxSide);
  // The deadline can cancel the generator only after it is in the job.
  __block BOOL late = NO;
  dispatch_sync(DaakThumbTimerQueue(), ^{
    late = job.settled;
    if (!late) job.generator = generator;
  });
  if (late) return done(nil);
  [generator generateCGImagesAsynchronouslyForTimes:@[ [NSValue valueWithCMTime:kCMTimeZero] ]
                                  completionHandler:^(CMTime requested, CGImageRef image, CMTime actual,
                                                      AVAssetImageGeneratorResult result, NSError *error) {
                                    // The block holds the generator until the frame is ready.
                                    (void)generator;
                                    done(result == AVAssetImageGeneratorSucceeded ? DaakThumbWrite(image, out) : nil);
                                  }];
}

// MARK: - Photos picker
//
// The rules of pickMedia and materialize. iOS has the same rules in
// DaakShare.swift (maxMedia, maxLeafBytes, maxExtChars, mediaMargin, safeLeaf,
// newSendSlot). macOS allows more items: the album limit of the UI is 8000.

static const NSInteger kMaxMedia = 8000;
static const NSUInteger kMaxLeafBytes = 200;
static const NSUInteger kMaxExtChars = 16;
static const long long kMediaMargin = 16LL * 1024 * 1024;

// The providers of the picks of this process, by token. A provider makes a new
// temporary file for each load, so a token stays good until the app quits.
static NSMutableDictionary<NSString *, NSItemProvider *> *sMediaProviders;

// The tokens that pickMedia gave out in this process, oldest first. The set is
// bounded: the oldest token goes when the count passes the cap. makeThumbnail
// decodes a token only when it is in this set.
static const NSUInteger kMaxGivenTokens = 20000;
static NSMutableOrderedSet<NSString *> *sGivenTokens;

// `<caches>/daak-send`. Only pickMedia copies go here on macOS.
static NSURL *DaakSendRoot(void) {
  NSURL *caches = [NSFileManager.defaultManager URLsForDirectory:NSCachesDirectory inDomains:NSUserDomainMask].firstObject;
  return [caches URLByAppendingPathComponent:@"daak-send" isDirectory:YES];
}

// A new slot `<caches>/daak-send/<uuid>`. The caller makes the folder.
static NSURL *DaakNewSendSlot(void) {
  return [DaakSendRoot() URLByAppendingPathComponent:NSUUID.UUID.UUIDString isDirectory:YES];
}

// Deletes the slot of a copy: `<caches>/daak-send/<uuid>/...`. The path must
// resolve below the root, and the slot name must be a UUID. Any other path does
// nothing. A user file is never below the root.
static void DaakDiscardSendSlot(NSString *path) {
  if (![path hasPrefix:@"/"]) return;
  NSFileManager *fm = NSFileManager.defaultManager;
  NSURL *rootURL = DaakSendRoot();
  [fm createDirectoryAtURL:rootURL withIntermediateDirectories:YES attributes:nil error:nil];
  NSString *root = DaakRealPath(rootURL.path);
  if (root == nil) return;
  NSString *target = [NSURL fileURLWithPath:path].URLByStandardizingPath.URLByResolvingSymlinksInPath.path;
  NSString *prefix = [root stringByAppendingString:@"/"];
  if (![target hasPrefix:prefix]) return;
  NSString *slotName = [target substringFromIndex:prefix.length].pathComponents.firstObject;
  if (slotName == nil || [[NSUUID alloc] initWithUUIDString:slotName] == nil) return;
  NSString *slot = [root stringByAppendingPathComponent:slotName];
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    // A copy that is already gone is the wanted result.
    [NSFileManager.defaultManager removeItemAtPath:slot error:nil];
  });
}

// Clean one file name. The rule is the same as iOS DaakShare.safeLeaf: keep the
// last path part, replace control characters and `/:*?"<>|\` with `_`, and cut
// to kMaxLeafBytes of UTF-8. A short extension stays. An empty result gives
// `media`.
static NSString *DaakSafeLeaf(NSString *name) {
  NSString *leaf = [name componentsSeparatedByString:@"/"].lastObject ?: @"";
  leaf = [leaf componentsSeparatedByString:@"\\"].lastObject ?: @"";
  NSCharacterSet *bad = [NSCharacterSet characterSetWithCharactersInString:@"/:*?\"<>|\\"];
  NSMutableString *replaced = [NSMutableString stringWithCapacity:leaf.length];
  for (NSUInteger i = 0; i < leaf.length; i++) {
    unichar c = [leaf characterAtIndex:i];
    if (c < 0x20 || [bad characterIsMember:c]) [replaced appendString:@"_"];
    else [replaced appendFormat:@"%C", c];
  }
  NSString *cleaned = [replaced stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  if (cleaned.length == 0 || [cleaned isEqualToString:@"."] || [cleaned isEqualToString:@".."]) return @"media";
  if ([cleaned lengthOfBytesUsingEncoding:NSUTF8StringEncoding] <= kMaxLeafBytes) return cleaned;
  NSString *ext = @"";
  NSRange dot = [cleaned rangeOfString:@"." options:NSBackwardsSearch];
  if (dot.location != NSNotFound && dot.location > 0 && cleaned.length - dot.location - 1 <= kMaxExtChars) {
    ext = [cleaned substringFromIndex:dot.location];
  }
  NSString *stem = [cleaned substringToIndex:cleaned.length - ext.length];
  NSUInteger budget = kMaxLeafBytes - [ext lengthOfBytesUsingEncoding:NSUTF8StringEncoding];
  NSMutableString *out = [NSMutableString string];
  __block NSUInteger used = 0;
  [stem enumerateSubstringsInRange:NSMakeRange(0, stem.length)
                           options:NSStringEnumerationByComposedCharacterSequences
                        usingBlock:^(NSString *part, NSRange r, NSRange er, BOOL *stop) {
                          NSUInteger n = [part lengthOfBytesUsingEncoding:NSUTF8StringEncoding];
                          if (used + n > budget) { *stop = YES; return; }
                          [out appendString:part];
                          used += n;
                        }];
  return [out stringByAppendingString:ext];
}

// The first registered type that is an image or a movie.
static NSString *DaakMediaType(NSItemProvider *provider) {
  for (NSString *identifier in provider.registeredTypeIdentifiers) {
    UTType *type = [UTType typeWithIdentifier:identifier];
    if ([type conformsToType:UTTypeImage] || [type conformsToType:UTTypeMovie]) return identifier;
  }
  return nil;
}

// The suggested name plus the extension of the media type, cleaned.
static NSString *DaakMediaName(NSItemProvider *provider) {
  NSString *base = provider.suggestedName.length > 0 ? provider.suggestedName : @"media";
  NSString *type = DaakMediaType(provider);
  NSString *ext = type != nil ? [UTType typeWithIdentifier:type].preferredFilenameExtension : nil;
  if (ext == nil || [base.pathExtension.lowercaseString isEqualToString:ext.lowercaseString]) return DaakSafeLeaf(base);
  return DaakSafeLeaf([base stringByAppendingPathExtension:ext] ?: base);
}

static NSItemProvider *DaakMediaProvider(NSString *token) {
  @synchronized(RNShare.class) {
    return sMediaProviders[token];
  }
}

// Records tokens that this module gave out. Drops the oldest above the cap.
static void DaakMediaRememberTokens(NSArray<NSString *> *tokens) {
  @synchronized(RNShare.class) {
    if (sGivenTokens == nil) sGivenTokens = [NSMutableOrderedSet orderedSet];
    [sGivenTokens addObjectsFromArray:tokens];
    while (sGivenTokens.count > kMaxGivenTokens) [sGivenTokens removeObjectAtIndex:0];
  }
}

static BOOL DaakMediaTokenGiven(NSString *token) {
  @synchronized(RNShare.class) {
    return [sGivenTokens containsObject:token];
  }
}

// The cache name of a token: the SHA-256 of "token" + NUL + token.
static NSString *DaakThumbTokenName(NSString *token) {
  NSString *key = [NSString stringWithFormat:@"token%C%@", (unichar)0, token];
  NSData *data = [key dataUsingEncoding:NSUTF8StringEncoding];
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
  NSMutableString *hex = [NSMutableString stringWithCapacity:36];
  for (int i = 0; i < 16; i++) [hex appendFormat:@"%02x", digest[i]];
  [hex appendString:@".jpg"];
  return hex;
}

// The thumbnail of a picked item that has no copy yet. The caller has checked
// DaakMediaTokenGiven. The provider gives a temporary file that lives only
// inside the handler, so the decode runs there. Calls `done` exactly once.
static void DaakThumbRenderToken(NSString *token, DaakThumbJob *job, void (^done)(NSString *_Nullable)) {
  NSFileManager *fm = NSFileManager.defaultManager;
  NSURL *caches = [fm URLsForDirectory:NSCachesDirectory inDomains:NSUserDomainMask].firstObject;
  NSURL *dir = [caches URLByAppendingPathComponent:@"thumbs" isDirectory:YES];
  [fm createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil];
  NSURL *out = [dir URLByAppendingPathComponent:DaakThumbTokenName(token)];
  NSDictionary *made = [fm attributesOfItemAtPath:out.path error:nil];
  if (made != nil && made.fileSize > 0) {
    [fm setAttributes:@{NSFileModificationDate : [NSDate date]} ofItemAtPath:out.path error:nil];
    return done(out.absoluteString);
  }
  NSItemProvider *provider = DaakMediaProvider(token);
  NSString *type = provider != nil ? DaakMediaType(provider) : nil;
  if (type == nil) return done(nil);
  [provider loadFileRepresentationForTypeIdentifier:type
                                  completionHandler:^(NSURL *url, NSError *error) {
                                    if (url == nil || error != nil) return done(nil);
                                    NSFileHandle *handle = [NSFileHandle fileHandleForReadingFromURL:url error:nil];
                                    NSData *header = [handle readDataUpToLength:12 error:nil];
                                    [handle closeAndReturnError:nil];
                                    DaakThumbKind kind = header != nil ? DaakThumbSniff(header) : DaakThumbNone;
                                    NSNumber *bytes = nil;
                                    [url getResourceValue:&bytes forKey:NSURLFileSizeKey error:nil];
                                    if (kind == DaakThumbImage) {
                                      if (bytes == nil || bytes.longLongValue > kThumbMaxImageBytes) return done(nil);
                                      CGImageRef image = DaakThumbDecodeImage(url);
                                      NSString *result = DaakThumbWrite(image, out);
                                      if (image != NULL) CGImageRelease(image);
                                      return done(result);
                                    }
                                    if (kind != DaakThumbVideo) return done(nil);
                                    // The temporary file goes when this handler returns, so wait here.
                                    NSDictionary *opts = @{AVURLAssetReferenceRestrictionsKey : @(AVAssetReferenceRestrictionForbidAll)};
                                    AVAssetImageGenerator *generator =
                                        [AVAssetImageGenerator assetImageGeneratorWithAsset:[AVURLAsset URLAssetWithURL:url options:opts]];
                                    generator.appliesPreferredTrackTransform = YES;
                                    generator.maximumSize = CGSizeMake(kThumbMaxSide, kThumbMaxSide);
                                    __block BOOL late = NO;
                                    dispatch_sync(DaakThumbTimerQueue(), ^{
                                      late = job.settled;
                                      if (!late) job.generator = generator;
                                    });
                                    if (late) return done(nil);
                                    __block NSString *result = nil;
                                    dispatch_semaphore_t finished = dispatch_semaphore_create(0);
                                    [generator generateCGImagesAsynchronouslyForTimes:@[ [NSValue valueWithCMTime:kCMTimeZero] ]
                                                                    completionHandler:^(CMTime requested, CGImageRef image, CMTime actual,
                                                                                        AVAssetImageGeneratorResult status, NSError *failure) {
                                                                      if (status == AVAssetImageGeneratorSucceeded) result = DaakThumbWrite(image, out);
                                                                      dispatch_semaphore_signal(finished);
                                                                    }];
                                    dispatch_semaphore_wait(finished, dispatch_time(DISPATCH_TIME_NOW, (kThumbDeadlineSeconds + 1) * NSEC_PER_SEC));
                                    done(result);
                                  }];
}

// A full disk gives NO_SPACE with the size plus kMediaMargin, or 0 for an
// unknown size. Any other error gives `other`. No message holds a name, a
// token, or a path.
static void DaakMediaReject(NSError *error, long long size, NSString *other, RCTPromiseRejectBlock reject) {
  NSError *under = error.userInfo[NSUnderlyingErrorKey];
  BOOL full = (error != nil && [error.domain isEqualToString:NSCocoaErrorDomain] && error.code == NSFileWriteOutOfSpaceError) ||
              (error != nil && [error.domain isEqualToString:NSPOSIXErrorDomain] && error.code == ENOSPC) ||
              ([under.domain isEqualToString:NSPOSIXErrorDomain] && under.code == ENOSPC);
  if (full) {
    long long needed = size >= 0 ? size + kMediaMargin : 0;
    reject(@"NO_SPACE", [NSString stringWithFormat:@"NO_SPACE:%lld", needed], nil);
  } else if ([other isEqualToString:@"NOT_DOWNLOADED"]) {
    reject(@"NOT_DOWNLOADED", @"NOT_DOWNLOADED", nil);
  } else if ([other isEqualToString:@"E_LOAD"]) {
    // The domain and the code only. An NSError description can hold a path.
    reject(@"E_LOAD", [NSString stringWithFormat:@"E_LOAD:%@:%ld", error.domain, (long)error.code], nil);
  } else {
    reject(@"E_MATERIALIZE", @"Daak could not prepare a file for sending.", nil);
  }
}

// True when a load error means that the item is not on this Mac yet: no
// error and no file, a network error, the Photos "network access required"
// error (PHPhotosErrorDomain 3164), or an iCloud file error (NSCocoaErrorDomain
// 4353 to 4355). Any other error is E_LOAD, so a sandbox refusal does not show
// the iCloud text.
static BOOL DaakLoadNotDownloaded(NSError *error) {
  if (error == nil) return YES;
  if ([error.domain isEqualToString:NSURLErrorDomain]) return YES;
  if ([error.domain isEqualToString:@"PHPhotosErrorDomain"] && error.code == 3164) return YES;
  if ([error.domain isEqualToString:NSCocoaErrorDomain] && error.code >= NSUbiquitousFileUnavailableError &&
      error.code <= NSUbiquitousFileUbiquityServerNotAvailable) {
    return YES;
  }
  return NO;
}

// One open Photos pick. The picker holds its delegate weakly, so RNShare holds
// this object until the pick ends.
API_AVAILABLE(macos(13.0))
@interface DaakMediaPick : NSObject <PHPickerViewControllerDelegate>
@property(nonatomic, strong, nullable) PHPickerViewController *picker;
// The window that shows the picker as a sheet. Closed in didFinishPicking.
@property(nonatomic, strong, nullable) NSWindow *sheet;
@property(nonatomic, copy, nullable) RCTPromiseResolveBlock resolve;
@property(nonatomic, copy, nullable) RCTPromiseRejectBlock reject;
@property(nonatomic, copy, nullable) void (^onEnd)(DaakMediaPick *pick);
@end

@implementation DaakMediaPick

// The system calls this on the main thread for a pick and for a cancel.
- (void)picker:(PHPickerViewController *)picker didFinishPicking:(NSArray<PHPickerResult *> *)results {
  NSWindow *sheet = self.sheet;
  self.sheet = nil;
  if (sheet != nil && sheet.sheetParent != nil) [sheet.sheetParent endSheet:sheet];
  RCTPromiseResolveBlock resolve = self.resolve;
  RCTPromiseRejectBlock reject = self.reject;
  self.resolve = nil;
  self.reject = nil;
  self.picker = nil;
  if (self.onEnd != nil) self.onEnd(self);
  self.onEnd = nil;
  if (resolve == nil || reject == nil) return;
  // A cancel is not an error. JS gets an empty list and sends nothing.
  if (results.count == 0) { resolve(@"[]"); return; }
  // A cut list sends fewer items than the user picked, in silence.
  if (results.count > kMaxMedia) {
    reject(@"E_TOO_MANY", @"too many items; pick fewer", nil);
    return;
  }
  // The pick copies no bytes and reads no size. The copy runs at send time.
  NSMutableArray *items = [NSMutableArray arrayWithCapacity:results.count];
  NSMutableDictionary<NSString *, NSItemProvider *> *found = [NSMutableDictionary dictionary];
  for (PHPickerResult *result in results) {
    NSString *token = [@"provider:" stringByAppendingString:NSUUID.UUID.UUIDString];
    found[token] = result.itemProvider;
    [items addObject:@{@"token" : token, @"name" : DaakMediaName(result.itemProvider), @"size" : [NSNull null]}];
  }
  @synchronized(RNShare.class) {
    if (sMediaProviders == nil) sMediaProviders = [NSMutableDictionary dictionary];
    [sMediaProviders addEntriesFromDictionary:found];
  }
  DaakMediaRememberTokens(found.allKeys);
  NSData *data = [NSJSONSerialization dataWithJSONObject:items options:0 error:nil];
  NSString *json = data != nil ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : nil;
  if (json == nil) {
    reject(@"E_PICK", @"the media selection could not be read", nil);
    return;
  }
  resolve(json);
}

@end

@implementation RNShare {
  NSSharingServicePicker *_picker;
  NSOpenPanel *_panel;
  // A DaakMediaPick while a Photos pick is open. `id`, because the class needs macOS 13.
  id _mediaPick;
}

RCT_EXPORT_MODULE(DaakSystemShare)

- (instancetype)init {
  if (self = [super init]) {
    // Delete the copies that an earlier run left in <caches>/daak-send. The
    // engine stages each file before a send resolves, so no send reads them.
    // The list is read now, so a copy of this run is never in it.
    static dispatch_once_t once;
    dispatch_once(&once, ^{
      NSURL *root = DaakSendRoot();
      NSArray<NSURL *> *old = [NSFileManager.defaultManager contentsOfDirectoryAtURL:root
                                                          includingPropertiesForKeys:nil
                                                                             options:0
                                                                               error:nil];
      if (old.count == 0) return;
      dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        for (NSURL *url in old) [NSFileManager.defaultManager removeItemAtURL:url error:nil];
      });
    });
  }
  return self;
}

// Same one-liner as RNTray.mm/RNWindowHost.mm: this drives AppKit from an
// RCT_EXPORT_METHOD, so without it the bridge synthesises a background queue
// and every RCTAssertMainQueue below is a Debug abort.
+ (BOOL)requiresMainQueueSetup { return YES; }
- (dispatch_queue_t)methodQueue { return dispatch_get_main_queue(); }

+ (void)addPendingFiles:(NSArray<NSString *> *)paths {
  // A new delivery replaces the old one. The user sees only the newest share.
  @synchronized(RNShare.class) {
    sPendingFiles = [NSMutableArray arrayWithArray:paths];
  }
  [[NSNotificationCenter defaultCenter] postNotificationName:kServiceFilesPending object:nil];
}

// The dashboard window closed. Clear the list, then tell JavaScript to drop its copy.
+ (void)dismissPendingFiles {
  @synchronized(RNShare.class) {
    [sPendingFiles removeAllObjects];
  }
  [[NSNotificationCenter defaultCenter] postNotificationName:kServiceFilesDismissed object:nil];
}

- (NSArray<NSString *> *)supportedEvents { return @[ @"DaakServiceFilesPending", @"DaakServiceFilesDismissed" ]; }

- (void)startObserving {
  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(servicePathsPending:)
                                               name:kServiceFilesPending
                                             object:nil];
  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(servicePathsDismissed:)
                                               name:kServiceFilesDismissed
                                             object:nil];
  // Paths can arrive between the first pull and this listener. Send the event
  // now, so those paths do not wait for the next delivery.
  BOOL hasPending;
  @synchronized(RNShare.class) {
    hasPending = sPendingFiles.count > 0;
  }
  if (hasPending) {
    [self sendEventWithName:kServiceFilesPending body:nil];
  }
}

- (void)stopObserving {
  [[NSNotificationCenter defaultCenter] removeObserver:self name:kServiceFilesPending object:nil];
  [[NSNotificationCenter defaultCenter] removeObserver:self name:kServiceFilesDismissed object:nil];
}

- (void)servicePathsPending:(NSNotification *)note {
  [self sendEventWithName:kServiceFilesPending body:nil];
}

- (void)servicePathsDismissed:(NSNotification *)note {
  [self sendEventWithName:kServiceFilesDismissed body:nil];
}

// Returns the stored paths, then clears the list.
RCT_EXPORT_METHOD(takePendingFiles : (RCTPromiseResolveBlock)resolve reject : (RCTPromiseRejectBlock)reject) {
  NSArray<NSString *> *paths;
  @synchronized(RNShare.class) {
    paths = sPendingFiles != nil ? [sPendingFiles copy] : @[];
    [sPendingFiles removeAllObjects];
  }
  resolve(paths);
}

RCT_EXPORT_METHOD(share : (NSString *)payloadJson resolve : (RCTPromiseResolveBlock)resolve reject : (RCTPromiseRejectBlock)reject) {
  RCTAssertMainQueue();
  NSData *data = [payloadJson dataUsingEncoding:NSUTF8StringEncoding];
  NSDictionary *payload = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];

  NSMutableArray *items = [NSMutableArray array];
  id text = payload[@"text"];
  if ([text isKindOfClass:[NSString class]] && [text length] > 0) {
    [items addObject:text];
  }
  // isKindOfClass, not a bare cast: a non-string here is JSON the caller hand
  // wrote, and the plan's cast was silent. normalizeShareItems already
  // guarantees NSString, so this is a one-line trust-boundary guard, not
  // validation.
  id paths = payload[@"paths"];
  if ([paths isKindOfClass:[NSArray class]]) {
    for (id path in paths) {
      if ([path isKindOfClass:[NSString class]]) {
        [items addObject:[NSURL fileURLWithPath:path]];
      }
    }
  }
  if (items.count == 0) {
    reject(@"E_EMPTY", @"nothing to share", nil);
    return;
  }

  // R5-B. Task 4 ordered the dashboard window out at launch, so NSApp.keyWindow
  // is nil whenever only the popover is up -- and a hidden window is not a legal
  // anchor either. RNTray owns the one piece of
  // chrome that is always on screen (the status item button), so that is the
  // anchor; the DaakTray pod is not a declared dependency here, so the class is
  // looked up by name and a nil status item (install() has not run) falls
  // through to the app's own windows.
  NSView *anchorView = nil;
  // The lookup is by NAME on purpose: DaakShare declares no dependency on the
  // DaakTray pod, so RNTray.h is not importable here. But NSClassFromString
  // returns a Class, and sending a CLASS METHOD through it is a compile error
  // ("no known class method for selector 'statusItem'") -- the compiler has no
  // interface to check against. So the class method is invoked through
  // -performSelector:, which is untyped, and the result is cast to the one type
  // actually needed. respondsToSelector: keeps a missing tray a graceful
  // fallback rather than an unrecognised-selector throw.
  Class trayClass = NSClassFromString(@"RNTray");
  SEL statusItemSelector = NSSelectorFromString(@"statusItem");
  if (trayClass != nil && [trayClass respondsToSelector:statusItemSelector]) {
    NSStatusItem *statusItem = (NSStatusItem *)[trayClass performSelector:statusItemSelector];
    anchorView = statusItem.button;
  }
  NSWindow *window = anchorView.window ?: NSApp.keyWindow ?: NSApp.mainWindow;
  if (window == nil || (!window.isVisible && anchorView == nil)) {
    reject(@"E_NO_WINDOW", @"no visible window to anchor the share sheet", nil);
    return;
  }

  NSRect rect = anchorView != nil ? anchorView.bounds : window.contentView.bounds;
  NSView *view = anchorView != nil ? anchorView : window.contentView;

  // R5-C. The header states no ownership contract, but the picker is presented
  // by showRelativeToRect: (the document says: call it on mouseDown) and a
  // deallocated picker takes its share menu down with it, so it is held here
  // and replaced by the next share.
  NSSharingServicePicker *picker = [[NSSharingServicePicker alloc] initWithItems:items];
  _picker = picker;
  [picker showRelativeToRect:rect ofView:view preferredEdge:NSRectEdgeMinY];
  resolve(nil);
}

// Puts text on the general pasteboard. The method queue is the main queue (see
// methodQueue above), which is where AppKit wants NSPasteboard calls.
// setString returns NO when the pasteboard refuses the write: resolve that
// BOOL, so the caller can show a note.
RCT_EXPORT_METHOD(copyText : (NSString *)text resolve : (RCTPromiseResolveBlock)resolve reject : (RCTPromiseRejectBlock)reject) {
  RCTAssertMainQueue();
  NSPasteboard *pasteboard = NSPasteboard.generalPasteboard;
  [pasteboard clearContents];
  BOOL ok = [pasteboard setString:text forType:NSPasteboardTypeString];
  resolve(@(ok));
}

// The Photos picker. PHPickerViewController runs out of process, so the app
// needs no Photos access and no usage text. Resolves the JSON text of
// `[{ token, name, size }]`, the shape of the mobile pickMedia. The pick copies
// no bytes. A cancel gives `[]`. Rejects E_PICK_BUSY while a pick is open.
RCT_EXPORT_METHOD(pickMedia : (RCTPromiseResolveBlock)resolve reject : (RCTPromiseRejectBlock)reject) {
  RCTAssertMainQueue();
  if (@available(macOS 13.0, *)) {
    DaakMediaPick *open = _mediaPick;
    if (open != nil) {
      if (open.sheet.sheetParent != nil) {
        reject(@"E_PICK_BUSY", @"a pick is open", nil);
        return;
      }
      // The old picker closed without a delegate call. The old promise gets an
      // empty pick, and the new call continues.
      if (open.resolve != nil) open.resolve(@"[]");
      open.resolve = nil;
      open.reject = nil;
      open.onEnd = nil;
      _mediaPick = nil;
    }
    // The dashboard window shows the composer. The popover has no media row.
    NSWindow *window = NSApp.mainWindow ?: NSApp.keyWindow;
    if (window == nil || !window.isVisible) {
      reject(@"E_NO_WINDOW", @"no visible window for the media picker", nil);
      return;
    }
    PHPickerConfiguration *config = [[PHPickerConfiguration alloc] init];
    config.filter = [PHPickerFilter anyFilterMatchingSubfilters:@[ PHPickerFilter.imagesFilter, PHPickerFilter.videosFilter ]];
    // The picker itself stops the user at the limit, so no pick is cut.
    config.selectionLimit = kMaxMedia;
    // Current gives the original bytes. Compatible transcodes (iOS device test 2026-11-11).
    config.preferredAssetRepresentationMode = PHPickerConfigurationAssetRepresentationModeCurrent;
    PHPickerViewController *picker = [[PHPickerViewController alloc] initWithConfiguration:config];
    DaakMediaPick *pick = [DaakMediaPick new];
    pick.picker = picker;
    pick.resolve = resolve;
    pick.reject = reject;
    __weak RNShare *weakSelf = self;
    pick.onEnd = ^(DaakMediaPick *ended) {
      RNShare *strongSelf = weakSelf;
      if (strongSelf != nil && strongSelf->_mediaPick == ended) strongSelf->_mediaPick = nil;
    };
    picker.delegate = pick;
    _mediaPick = pick;
    // The system sheet ignores preferredContentSize: the picker opened at about
    // 170 x 115 pt (device test 2026-11-19). An own window with its own content
    // size wins. The size follows the app window and has a floor.
    NSSize room = window.contentLayoutRect.size;
    NSSize size = NSMakeSize(MAX(480.0, MIN(900.0, room.width - 80.0)),
                             MAX(360.0, MIN(680.0, room.height - 80.0)));
    NSWindow *sheet = [NSWindow windowWithContentViewController:picker];
    sheet.styleMask = NSWindowStyleMaskTitled | NSWindowStyleMaskResizable;
    sheet.contentMinSize = NSMakeSize(480.0, 360.0);
    [sheet setContentSize:size];
    pick.sheet = sheet;
    [window beginSheet:sheet completionHandler:nil];
  } else {
    reject(@"E_PICK", @"the media picker needs macOS 13", nil);
  }
}

// Copy ONE picked item into `<caches>/daak-send/<uuid>/<cleaned name>` and
// resolve the absolute path of the copy. Rejects NO_SPACE:<needed bytes>,
// E_SOURCE_GONE, NOT_DOWNLOADED, E_LOAD:<domain>:<code>, or E_MATERIALIZE.
RCT_EXPORT_METHOD(materialize : (NSString *)token resolve : (RCTPromiseResolveBlock)resolve reject : (RCTPromiseRejectBlock)reject) {
  NSItemProvider *provider = DaakMediaProvider(token);
  // A token of an earlier run has no provider.
  if (provider == nil) {
    reject(@"E_SOURCE_GONE", @"E_SOURCE_GONE", nil);
    return;
  }
  NSString *type = DaakMediaType(provider);
  if (type == nil) {
    reject(@"E_MATERIALIZE", @"Daak could not prepare a file for sending.", nil);
    return;
  }
  NSString *name = DaakSafeLeaf(DaakMediaName(provider));
  NSURL *slot = DaakNewSendSlot();
  [provider loadFileRepresentationForTypeIdentifier:type
                                  completionHandler:^(NSURL *url, NSError *error) {
                                    NSFileManager *fm = NSFileManager.defaultManager;
                                    // A download error is NOT_DOWNLOADED. Any other load error is E_LOAD.
                                    if (url == nil || error != nil) {
                                      [fm removeItemAtURL:slot error:nil];
                                      DaakMediaReject(error, -1, DaakLoadNotDownloaded(error) ? @"NOT_DOWNLOADED" : @"E_LOAD", reject);
                                      return;
                                    }
                                    // The system deletes the temporary file when this handler returns.
                                    // So the move must be here.
                                    NSNumber *bytes = nil;
                                    [url getResourceValue:&bytes forKey:NSURLFileSizeKey error:nil];
                                    long long size = bytes != nil ? bytes.longLongValue : -1;
                                    NSURL *dest = [slot URLByAppendingPathComponent:name isDirectory:NO];
                                    NSError *failure = nil;
                                    BOOL ok = [fm createDirectoryAtURL:slot withIntermediateDirectories:YES attributes:nil error:&failure];
                                    if (ok && ![fm moveItemAtURL:url toURL:dest error:nil]) {
                                      ok = [fm copyItemAtURL:url toURL:dest error:&failure];
                                    }
                                    if (!ok) {
                                      [fm removeItemAtURL:slot error:nil];
                                      DaakMediaReject(failure, size, @"E_MATERIALIZE", reject);
                                      return;
                                    }
                                    resolve(dest.path);
                                  }];
}

// Deletes the slot of a copy that materialize made. DaakDiscardSendSlot holds
// the rules. It always resolves null.
RCT_EXPORT_METHOD(discardPickedCopy : (NSString *)path resolve : (RCTPromiseResolveBlock)resolve reject : (RCTPromiseRejectBlock)reject) {
  DaakDiscardSendSlot(path);
  resolve([NSNull null]);
}

// The document picker. Same signature as the mobile DaakShare.pickDocuments, so
// the composer's injected picker is one `() => Promise<string[]>` on every
// platform and packages/ui cannot tell them apart.
//
// Settles in the panel's COMPLETION, never around a blocking run: NSOpenPanel
// presents a SHEET, which has no return value at all, so the completion handler
// is the only place the selection can be read. runModal is the fallback for no
// window (the dashboard is ordered out at launch), and it runs its own nested
// event loop -- so its result is read AFTER it returns, inside
// this method, which is the one place a modal response is legal.
RCT_EXPORT_METHOD(pickDocuments : (BOOL)multiple resolve : (RCTPromiseResolveBlock)resolve reject : (RCTPromiseRejectBlock)reject) {
  RCTAssertMainQueue();

  NSOpenPanel *panel = [NSOpenPanel openPanel];
  panel.allowsMultipleSelection = multiple;
  // The user can pick a folder as well as files. NSURL.path gives the folder's
  // path, and the engine sends the whole tree.
  panel.canChooseFiles = YES;
  panel.canChooseDirectories = YES;
  // A REPLACING panel: the previous one is held so it is not deallocated under
  // the sheet, and replaced by the next pick, exactly like _picker above.
  _panel = panel;

  // The tray anchor, reused verbatim from share() above for the reason that
  // comment gives: NSApp.keyWindow is nil whenever only the status item is up.
  // The lookup is by NAME (no declared DaakTray dependency here) and the class
  // method goes through -performSelector: because sending it through a Class is
  // a compile error -- see the full note in share().
  NSView *anchorView = nil;
  Class trayClass = NSClassFromString(@"RNTray");
  SEL statusItemSelector = NSSelectorFromString(@"statusItem");
  if (trayClass != nil && [trayClass respondsToSelector:statusItemSelector]) {
    NSStatusItem *statusItem = (NSStatusItem *)[trayClass performSelector:statusItemSelector];
    anchorView = statusItem.button;
  }
  // The visible app window comes first. The status item window always exists and
  // sits at the top of the screen, so a sheet on it opened the panel there and a
  // Cancel never settled the pick (device test 2026-11-19). The status item
  // stays the fallback for the menu-bar-only run, where no app window is up.
  NSWindow *dash = NSApp.mainWindow ?: NSApp.keyWindow;
  if (dash != nil && !(dash.isVisible && dash.canBecomeMainWindow)) dash = nil;
  NSWindow *window = dash ?: anchorView.window ?: NSApp.keyWindow ?: NSApp.mainWindow;

  // One reader for both shapes, so the sheet and the modal arm cannot disagree
  // about paths, order, or what a Cancel means.
  // Only Open is a pick. Anything else is a cancel: with folders allowed and
  // nothing selected, the panel can still report the folder it shows, and the
  // composer then tried to prepare that folder (device test 2026-11-19).
  void (^resolvePaths)(NSModalResponse) = ^(NSModalResponse response) {
    if (response != NSModalResponseOK || panel.URLs == nil || panel.URLs.count == 0) {
      // Cancelled. An EMPTY LIST, never a reject: dismissing a picker is an
      // ordinary user action and a reject here is a red box in the app.
      resolve(@[]);
      return;
    }
    // -path, not absoluteString: engine.send takes filesystem paths and the
    // composer's remove-<path> label reads them back. NSURL.filePath is the
    // Swift bridge name and does not exist in Objective-C.
    NSMutableArray<NSString *> *paths = [NSMutableArray arrayWithCapacity:panel.URLs.count];
    for (NSURL *url in panel.URLs) {
      [paths addObject:url.path];
    }
    resolve(paths);
  };

  // The sheet needs a window that is actually ON SCREEN. anchorView alone does not
  // say that: the tray button exists from install() onward, so once it is present
  // it satisfies an `anchorView != nil` test even when `window` came from
  // NSApp.mainWindow and that window is ordered out -- this app's normal state
  // (AppDelegate orderOut at launch). beginSheetModalForWindow: on an offscreen
  // window throws NSInvalidArgumentException, so the first "Add
  // files" click of a menu-bar-only run would crash.
  //
  // share() gates the same way and REJECTS the no-window case. Here the picker
  // must still work with no window, so this falls through to runModal instead of
  // rejecting -- that is the only difference from share().
  if (window != nil && window.isVisible) {
    // The SHEET. completionHandler: is not optional in practice: with a nil
    // handler there is nowhere to answer, and the promise would never settle.
    [panel beginSheetModalForWindow:window completionHandler:^(NSModalResponse response) {
      resolvePaths(response);
    }];
  } else {
    // No window to anchor to. runModal blocks this nested loop and RETURNS the
    // response, so the result is read here and not in a handler.
    resolvePaths([panel runModal]);
  }
}

// The merged Files or Folders picker. The same panel as pickDocuments, with
// more than one item. The answer is the JSON text of { files, folders }, the
// shape of the iOS merged picker, or null on Cancel. macOS makes no copy: the
// engine reads each path in place. Never rejects.
RCT_EXPORT_METHOD(pickFilesOrFolders : (RCTPromiseResolveBlock)resolve reject : (RCTPromiseRejectBlock)reject) {
  [self pickDocuments:YES
              resolve:^(id result) {
                NSArray<NSString *> *paths = [result isKindOfClass:[NSArray class]] ? result : @[];
                if (paths.count == 0) {
                  resolve([NSNull null]);
                  return;
                }
                NSMutableArray<NSString *> *files = [NSMutableArray array];
                NSMutableArray<NSString *> *folders = [NSMutableArray array];
                for (NSString *path in paths) {
                  BOOL isDir = NO;
                  if (![NSFileManager.defaultManager fileExistsAtPath:path isDirectory:&isDir]) continue;
                  [(isDir ? folders : files) addObject:path];
                }
                NSData *data = [NSJSONSerialization dataWithJSONObject:@{@"files" : files, @"folders" : folders} options:0 error:nil];
                NSString *json = data != nil ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : nil;
                resolve(json != nil ? json : (id)[NSNull null]);
              }
               reject:reject];
}

// A JPEG thumbnail of `path` in `<caches>/thumbs`, as a `file://` URI, or null.
// The rules are above this class. Each failure resolves null, so the UI shows
// the extension tile. This never rejects and logs nothing, because a path is
// user data. The work runs on a background queue; the method queue is main.
RCT_EXPORT_METHOD(makeThumbnail : (NSString *)path resolve : (RCTPromiseResolveBlock)resolve reject : (RCTPromiseRejectBlock)reject) {
  // At the cap, resolve null at once and start no decode.
  if (dispatch_semaphore_wait(DaakThumbGate(), DISPATCH_TIME_NOW) != 0) {
    resolve([NSNull null]);
    return;
  }
  DaakThumbJob *job = [DaakThumbJob new];
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, kThumbDeadlineSeconds * NSEC_PER_SEC), DaakThumbTimerQueue(), ^{
    // The video decode stops here. An image decode runs to its end. The cancel
    // runs OFF this queue: AVFoundation can call the handler inside the cancel,
    // and the handler does a dispatch_sync onto this queue.
    AVAssetImageGenerator *generator = job.generator;
    job.generator = nil;
    if (generator != nil) dispatch_async(DaakThumbQueue(), ^{ [generator cancelAllCGImageGeneration]; });
    if (!job.settled) {
      job.settled = YES;
      resolve([NSNull null]);
    }
  });
  dispatch_async(DaakThumbQueue(), ^{
    @autoreleasepool {
      // A token that pickMedia gave out has no copy yet. Any other string is a path.
      void (^finish)(NSString *_Nullable) = ^(NSString *_Nullable result) {
        __block BOOL first = NO;
        dispatch_sync(DaakThumbTimerQueue(), ^{
          first = !job.settled;
          job.settled = YES;
        });
        if (first) resolve(result ?: (id)[NSNull null]);
        // The decode really ends here, so its slot goes back.
        dispatch_semaphore_signal(DaakThumbGate());
      };
      if (DaakMediaTokenGiven(path)) {
        DaakThumbRenderToken(path, job, finish);
      } else {
        DaakThumbRender(path, job, finish);
      }
    }
  });
}

// Deletes one thumbnail of a notification whose transfer is gone (Task 3).
// DaakThumbDiscard holds the rules. It always resolves null.
RCT_EXPORT_METHOD(discardThumbnail : (NSString *)path resolve : (RCTPromiseResolveBlock)resolve reject : (RCTPromiseRejectBlock)reject) {
  DaakThumbDiscard(path);
  resolve([NSNull null]);
}

@end
