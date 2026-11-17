#import "RNShare.h"

#import <AVFoundation/AVFoundation.h>
#import <Cocoa/Cocoa.h>
#import <CommonCrypto/CommonDigest.h>
#import <ImageIO/ImageIO.h>
#import <React/RCTUtils.h>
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

// The canonical file of `path`, or nil. The result is a regular file below the
// receive store (its `staging` dir is below it) after realpath. macOS makes no
// picked copy: the engine reads a picked file in place, so a sent file outside
// the store gives the tile. A path whose last part is a symlink gives nil. A
// path with a `quarantine` part gives nil.
static NSString *DaakThumbResolve(NSString *path) {
  if (![path hasPrefix:@"/"]) return nil;
  struct stat st;
  if (lstat(path.fileSystemRepresentation, &st) != 0 || S_ISLNK(st.st_mode)) return nil;
  NSString *target = DaakRealPath(path);
  if (target == nil) return nil;
  if ([target.pathComponents containsObject:@"quarantine"]) return nil;
  NSURL *docs = [NSFileManager.defaultManager URLsForDirectory:NSDocumentDirectory inDomains:NSUserDomainMask].firstObject;
  NSString *root = DaakRealPath([docs URLByAppendingPathComponent:@"daak/downloads" isDirectory:YES].path);
  if (root == nil) return nil;
  NSString *prefix = [root hasSuffix:@"/"] ? root : [root stringByAppendingString:@"/"];
  if (![target hasPrefix:prefix]) return nil;
  if (stat(target.fileSystemRepresentation, &st) != 0 || !S_ISREG(st.st_mode)) return nil;
  return target;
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
  NSString *file = DaakThumbResolve(path);
  if (file == nil) return done(nil);
  NSDictionary *attrs = [fm attributesOfItemAtPath:file error:nil];
  NSDate *mtime = attrs.fileModificationDate;
  if (attrs == nil || mtime == nil) return done(nil);
  long long size = (long long)attrs.fileSize;
  NSFileHandle *handle = [NSFileHandle fileHandleForReadingAtPath:file];
  NSData *header = [handle readDataUpToLength:12 error:nil];
  [handle closeAndReturnError:nil];
  DaakThumbKind kind = header != nil ? DaakThumbSniff(header) : DaakThumbNone;
  if (kind == DaakThumbNone) return done(nil);

  NSURL *caches = [fm URLsForDirectory:NSCachesDirectory inDomains:NSUserDomainMask].firstObject;
  NSURL *dir = [caches URLByAppendingPathComponent:@"thumbs" isDirectory:YES];
  [fm createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil];
  long long millis = llround(mtime.timeIntervalSince1970 * 1000.0);
  NSURL *out = [dir URLByAppendingPathComponent:DaakThumbCacheName(file, size, millis)];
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

@implementation RNShare {
  NSSharingServicePicker *_picker;
  NSOpenPanel *_panel;
}

RCT_EXPORT_MODULE(DaakSystemShare)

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
  NSWindow *window = anchorView.window ?: NSApp.keyWindow ?: NSApp.mainWindow;

  // One reader for both shapes, so the sheet and the modal arm cannot disagree
  // about paths, order, or what a Cancel means.
  void (^resolvePaths)(void) = ^{
    if (panel.URLs == nil || panel.URLs.count == 0) {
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
      resolvePaths();
    }];
  } else {
    // No window to anchor to. runModal blocks this nested loop and RETURNS the
    // response, so the result is read here and not in a handler.
    [panel runModal];
    resolvePaths();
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
      DaakThumbRender(path, job, ^(NSString *_Nullable result) {
        __block BOOL first = NO;
        dispatch_sync(DaakThumbTimerQueue(), ^{
          first = !job.settled;
          job.settled = YES;
        });
        if (first) resolve(result ?: (id)[NSNull null]);
        // The decode really ends here, so its slot goes back.
        dispatch_semaphore_signal(DaakThumbGate());
      });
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
