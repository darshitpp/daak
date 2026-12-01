import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

// No JVM/Android test source set exists in this module and there is no Android
// SDK in CI, so the manifests and the native sources are the parts of the
// notification path that can still be asserted here. Source-level pins, not
// behavioural tests: each one exists because the thing it guards is SILENT when
// wrong (a dropped notification, a module that is never registered, a button
// that does nothing).
const read = (p: string) => readFileSync(join(__dirname, p), 'utf8');

// __tests__ -> src -> mobile -> apps -> repo root.
const lib = read('../../../../modules/rn-notify/android/src/main/AndroidManifest.xml');
const app = read('../../android/app/src/main/AndroidManifest.xml');
const buildGradlePath = '../../../../modules/rn-notify/android/build.gradle';
const gradleExists = existsSync(join(__dirname, buildGradlePath));
const gradle = gradleExists ? read(buildGradlePath) : '';

function sourcesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(__dirname, dir))) {
    // node_modules holds a copy of react-native, which is not our source and
    // whose own vendored code would make this tripwire fire on nothing.
    if (name === 'node_modules' || name === 'Pods' || name === 'build') continue;
    const p = join(dir, name);
    if (statSync(join(__dirname, p)).isDirectory()) out.push(...sourcesUnder(p));
    else if (/\.(kt|swift|mm|ts)$/.test(name)) out.push(read(p));
  }
  return out;
}

const notifyNative = sourcesUnder('../../../../modules/rn-notify');
const appDelegate = read('../../ios/Daak/AppDelegate.mm');
const iosLaunchDelegate = existsSync(join(__dirname, '../../../../apps/mobile/ios/Daak/DaakNotificationDelegate.swift'))
  ? read('../../ios/Daak/DaakNotificationDelegate.swift')
  : '';
const iosModule = read('../../../../modules/rn-notify/ios/DaakNotify.swift');

describe('rn-notify Android library build', () => {
  // autolinkLibrariesFromCommand() requires an android/build.gradle per
  // library. Without one the module is never compiled, DaakNotify is never in
  // the TurboModule registry, getEnforcing throws at import -- and
  // packages/platform/src/index.ts re-exports ./notify at module scope, so the
  // whole app dies at startup. This is the identical Critical Task 4 shipped.
  it('has an android/build.gradle at all', () => {
    expect(gradleExists).toBe(true);
  });

  // Omitting the plugin means library codegen never registers, so
  // NativeDaakNotifySpec is never generated and nothing compiles. Also a Task 4
  // Critical, so it is pinned rather than trusted.
  it('applies com.facebook.react so codegen registers the library', () => {
    expect(gradle).toMatch(/apply plugin: 'com\.facebook\.react'/);
  });

  it('uses the notify namespace, minSdk 26 and a repositories block', () => {
    expect(gradle).toMatch(/namespace 'dev\.darshit\.daak\.notify'/);
    expect(gradle).toMatch(/minSdkVersion 26/);
    expect(gradle).toMatch(/^repositories \{\s*google\(\)[;\s]+mavenCentral\(\)/m);
  });

  // Task 3: NotifyPictureTest runs under JUnit, with the rn-bgsched setup.
  it('has the JUnit test dependency', () => {
    expect(gradle).toContain("testImplementation 'junit:junit:4.13.2'");
  });
});

describe('rn-notify Android manifest', () => {
  // R34: POST_NOTIFICATIONS is a RUNTIME permission on API 33+. Without this
  // entry requestPermissions can never grant, and a post with no grant is
  // silently dropped -- no error, no banner, nothing to debug from.
  it('declares POST_NOTIFICATIONS', () => {
    expect(lib).toMatch(/<uses-permission android:name="android\.permission\.POST_NOTIFICATIONS"/);
  });

  // A library cannot see the app's resources, so @style/Theme.Daak.* (what
  // the brief used) would not resolve at manifest-merge time. It has to be a
  // platform theme, and the activity must be private: it is not a share
  // target, and ShareTargetActivity in the app is the exported inbound one.
  it('registers the trampoline activity, privately and with no UI of its own', () => {
    const start = lib.indexOf('android:name=".ShareTrampolineActivity"');
    expect(start).toBeGreaterThan(-1);
    const block = lib.slice(start, lib.indexOf('/>', start));
    expect(block).toMatch(/android:exported="false"/);
    expect(block).toMatch(/android:theme="@android:style\//);
  });

  // Every actionPending() PendingIntent is an EXPLICIT intent at
  // NotificationActionReceiver. A receiver that is not in the manifest cannot
  // be resolved by the system, so all three buttons are dead broadcasts and the
  // whole trampoline/stash path is unreachable. The previous version of this
  // pin named only the activity and MISSED this, so it is widened.
  it('registers NotificationActionReceiver, and privately', () => {
    const start = lib.indexOf('android:name=".NotificationActionReceiver"');
    expect(start).toBeGreaterThan(-1);
    const block = lib.slice(start, lib.indexOf('/>', start));
    // exported=false: the intents are explicit and intra-app only, so nothing
    // outside the app can start this receiver.
    expect(block).toMatch(/android:exported="false"/);
  });
});

describe('every registered action has a handler (R37)', () => {
  const notify = read('../../../../packages/platform/src/notify.ts');
  const match = /export const DAK_REGISTERED_ACTIONS = (\[[^\]]*\])/.exec(notify);
  // Single-quoted TS literals, not JSON, so the source under test is read as
  // written rather than reformatted to suit the assertion.
  const registered: string[] = match
    ? (match[1].match(/'([^']+)'/g) ?? []).map((q) => q.slice(1, -1))
    : [];

  // daak.folder has no reveal implementation on either platform, so a button
  // that does nothing is worse than no button: it is WITHHELD from the
  // installed category while staying in the frozen id vocabulary.
  it('does not register daak.folder while reveal is unimplemented', () => {
    expect(registered).toContain('daak.open');
    expect(registered).toContain('daak.share');
    expect(registered).not.toContain('daak.folder');
  });

  it('still keeps every id in the frozen vocabulary', () => {
    expect(notify).toMatch(/DAK_RECEIVED_ACTIONS = \['daak\.open', 'daak\.share', 'daak\.folder'\]/);
  });

  // Both platforms install their action lists independently of the TS one, so
  // neither may register a button the other has withheld.
  it('installs no daak.folder button on either platform', () => {
    for (const source of [iosModule, ...notifyNative]) {
      const buttons = source.match(/addAction\([^\n]*/g) ?? [];
      for (const line of buttons) expect(line).not.toMatch(/ACTION_FOLDER|daak\.folder/);
    }
    // iOS registers from its own (id, title) table. Comments are stripped so a
    // COMMENT that names the withheld id does not read as installing it.
    const raw = /actionTitles[^=]*= \[([\s\S]*?)\n  \]/.exec(iosModule)?.[1] ?? '';
    const table = raw
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('//'))
      .join('\n');
    expect(table).not.toMatch(/daak\.folder/);
    expect(table).toMatch(/daak\.open/);
    expect(table).toMatch(/daak\.share/);
  });
});

describe('the notify module has no second send path', () => {
  // A cheap tripwire on the one rule that cannot be verified without a build.
  // Scoped to the WHOLE module, not one file: ShareTrampolineActivity is a
  // second chooser in Kotlin and a pin that reads only bootstrap.ts is silent
  // about it. `Intent.ACTION_SEND` is the OS sheet, not a transport, so only
  // engine/crypto/transport tokens are banned here.
  const transport =
    /engine\.send|sendText|sendFiles|uniffi|DaakEngine|\bTCP\b|chacha|Cipher|Ka|\.connect\(/;

  it('names no transport or crypto anywhere in modules/rn-notify', () => {
    for (const source of notifyNative) expect(source).not.toMatch(transport);
  });

  it('routes the JS action wiring through presentShare, not a transport', () => {
    const bootstrap = read('../bootstrap.ts');
    const section = bootstrap.slice(bootstrap.indexOf('wireNotificationActions'));
    expect(section).toContain('presentShare');
    expect(section).not.toMatch(/engine\.send|sendText|sendFiles/);
  });

  // The chooser in ShareTrampolineActivity duplicates DaakShare.present
  // because a BroadcastReceiver runs with no React context. That ceiling has
  // to be written down where the copy lives, or it drifts silently.
  it('names the duplication and its ceiling at the copy', () => {
    const trampoline = read(
      '../../../../modules/rn-notify/android/src/main/java/dev/darshit/daak/notify/ShareTrampolineActivity.kt',
    );
    expect(trampoline).toMatch(/ponytail:/);
    expect(trampoline).toMatch(/DaakShare/);
  });
});

describe('an un-listened emit falls through to the stash', () => {
  const module = read(
    '../../../../modules/rn-notify/android/src/main/java/dev/darshit/daak/notify/DaakNotifyModule.kt',
  );

  // reactContext is non-null from construction, so reporting `true` from it
  // alone claims delivery into nothing. A tapped action during the boot gap is
  // then silently lost -- the same defect R32 is about.
  it('gates emitToJs on a listener count, not on the context', () => {
    expect(module).toMatch(/listenerCount\s*>\s*0/);
    expect(module).toMatch(/override fun addListener\(eventName: String\)/);
    expect(module).toMatch(/override fun removeListeners\(count: Double\)/);
  });

  // Fire-and-forget: a process kill right after the tap loses the write, which
  // is the whole reason the stash exists.
  it('commits the stash write synchronously', () => {
    const stash = read(
      '../../../../modules/rn-notify/android/src/main/java/dev/darshit/daak/notify/NotifyStash.kt',
    );
    const put = stash.slice(stash.indexOf('fun put('), stash.indexOf('fun take('));
    expect(put).toMatch(/\.commit\(\)/);
    expect(put).not.toMatch(/\.apply\(\)/);
  });
});

describe('the failed-send category has its own channel and its own buttons', () => {
  const kotlin = read(
    '../../../../modules/rn-notify/android/src/main/java/dev/darshit/daak/notify/DaakNotifyModule.kt',
  );

  it('Android creates the channel daak.failed named Send failures, beside daak.received', () => {
    const ensure = kotlin.slice(
      kotlin.indexOf('private fun ensureChannel'),
      kotlin.indexOf('override fun registerCategories'),
    );
    expect(kotlin).toMatch(/const val CH_RECEIVED_V2 = "daak\.received\.v2"/);
    expect(kotlin).toMatch(/const val CH_FAILED_V2 = "daak\.failed\.v2"/);
    expect(kotlin).toMatch(/LEGACY_CHANNELS = listOf\("daak\.received", "daak\.failed"\)/);
    expect(ensure).toContain('setSound(');
    expect(ensure).toContain('DEFAULT_NOTIFICATION_URI');
    expect(ensure).toContain('USAGE_NOTIFICATION');
    expect(ensure).toContain('IMPORTANCE_NONE');
    expect(ensure).toContain('deleteNotificationChannel');
    expect(ensure).toContain('"Received files"');
    expect(kotlin).toMatch(/const val CHANNEL_FAILED = "daak\.failed"/);
    expect(ensure).toContain('CH_FAILED_V2');
    expect(ensure).toContain('"Send failures"');
    expect(ensure).toMatch(/IMPORTANCE_DEFAULT/);
  });

  it('Android creates the channels on registration and falls back to daak.received on a post', () => {
    const register = kotlin.slice(
      kotlin.indexOf('override fun registerCategories'),
      kotlin.indexOf('override fun post('),
    );
    expect(register).toMatch(/ensureChannels?\(/);
    const post = kotlin.slice(kotlin.indexOf('override fun post('), kotlin.indexOf('override fun cancel('));
    expect(post).toMatch(/channelFor\(category\)/);
    expect(kotlin).toMatch(/private fun channelFor\(category: String\)[^\n]*\n?[^\n]*CH_FAILED_V2[^\n]*CH_RECEIVED_V2/);
    expect(post).not.toMatch(/category\.ifEmpty/);
    // Task 7: the one button is Open, for a receive of one saved file.
    expect(post.match(/addAction\(/g) ?? []).toHaveLength(1);
  });

  it('iOS builds one category for each JSON entry and keeps Share off daak.failed', () => {
    const register = iosModule.slice(
      iosModule.indexOf('func registerCategories('),
      iosModule.indexOf('func post('),
    );
    expect(register).toMatch(/JSONSerialization\.jsonObject/);
    expect(register).toMatch(/UNNotificationCategory\(\s*identifier: id/);
    expect(register).toMatch(/let categories = try\? JSONSerialization/);
    expect(register).toMatch(/reject\("E_NOTIFY"/);
    expect(register).not.toContain('daak.share');
    expect(iosModule).not.toMatch(/receivedCategory/);
  });
});

describe('iOS cold-start action taps', () => {
  it('installs the notification delegate at app launch, not from JS', () => {
    expect(iosLaunchDelegate).not.toBe('');
    expect(iosLaunchDelegate).toMatch(/UNUserNotificationCenterDelegate/);
    expect(appDelegate).toMatch(/DaakNotificationDelegate/);
  });

  // registerCategories ran only after the bridge booted, so on a killed app the
  // delegate was nil and didReceive never fired at all.
  it('does not install the centre delegate from registerCategories', () => {
    const register = iosModule.slice(
      iosModule.indexOf('func registerCategories('),
      iosModule.indexOf('func post('),
    );
    expect(register).not.toMatch(/delegate\s*=/);
  });

  // An in-memory static cannot survive the gap between the tap and JS booting,
  // which is the whole case the stash exists for. The stash has to be on disk in
  // the App Group, written atomically like every other stager here.
  it('persists the stashed action in the App Group instead of memory only', () => {
    expect(iosLaunchDelegate).toMatch(/group\.dev\.darshit\.daak/);
    // Atomic write-then-rename on the FINAL path. The old tmp + fileExists +
    // replaceItemAt dance could leave the destination empty on a container
    // filesystem, which is the silent loss this file exists to prevent; the
    // atomic write is the same guarantee without the swap.
    expect(iosLaunchDelegate).toMatch(/\.write\(to: final, options: \.atomic\)/);
    expect(iosLaunchDelegate).not.toMatch(/replaceItemAt/);
    expect(iosModule).toMatch(/group\.dev\.darshit\.daak/);
    expect(iosModule).not.toMatch(/private static var stashed: String\?/);
  });

  // The readers live in the pod, not the app target. A second copy in the app
  // target is 19 duplicated lines that can drift without anything failing.
  it('keeps the stash readers in the pod only', () => {
    expect(iosLaunchDelegate).not.toMatch(/static func peek\(/);
    expect(iosLaunchDelegate).not.toMatch(/static func clear\(/);
  });

  // Two unsynchronised peek()-then-clear() blocks read ONE file from two
  // threads (module queue vs the Darwin posting thread), both peek before
  // either clears, and one tap opens the share sheet twice. Exactly one drain,
  // under exactly one lock, with both call sites routed through it.
  it('drains the App Group stash through one locked drain', () => {
    expect(iosModule).toMatch(/private static let stashLock = NSLock\(\)/);
    expect(iosModule.match(/DaakNotifyActionFile\.peek\(\)/g) ?? []).toHaveLength(1);
    expect(iosModule.match(/DaakNotifyActionFile\.clear\(\)/g) ?? []).toHaveLength(1);
    for (const fn of ['func consumePendingAction(', 'private func deliverStashed(']) {
      const start = iosModule.indexOf(fn);
      expect(start).toBeGreaterThan(-1);
      expect(iosModule.slice(start, iosModule.indexOf('\n  }', start))).toMatch(/drainStashed/);
    }
  });

  // deliverStashed is the path the stash exists for, so it must not clear a
  // value it could not deliver (no listener, or unparseable JSON).
  it('keeps the stash on disk when the emit path cannot deliver it', () => {
    expect(iosModule).toMatch(/if !json\.isEmpty && !keeping\(json\)/);
  });

  // UNUserNotificationCenterDelegate conformance lives in the app target, so a
  // willPresent note parked on DaakNotify is advice about a method the class
  // cannot implement.
  it('documents willPresent on the class that can implement it', () => {
    expect(iosModule).not.toMatch(/willPresent/);
    expect(iosLaunchDelegate).toMatch(/willPresent/);
  });

  // The Darwin name is duplicated on purpose (same precedent as the 3-way
  // dev.darshit.daak.share.inbox.changed), because the two targets cannot
  // import each other. A rename on one side is silent: the file is written and
  // nobody is woken, so the warm-app tap is delivered only by luck.
  it('uses an identical Darwin notification name in both targets', () => {
    const appSide = /static let changed = "([^"]+)"/.exec(iosLaunchDelegate)?.[1];
    const podSide = /static let actionChanged = "([^"]+)"/.exec(iosModule)?.[1];
    expect(appSide).toBeTruthy();
    expect(podSide).toBeTruthy();
    expect(appSide).toBe(podSide);
  });
});

describe('Android notify module state', () => {
  const module = read(
    '../../../../modules/rn-notify/android/src/main/java/dev/darshit/daak/notify/DaakNotifyModule.kt',
  );

  // A dev-bridge reload leaves the static counter above zero while the new
  // instance registers fresh listeners, so emitToJs can claim delivery into a
  // torn-down context and the tapped action is neither emitted nor stashed.
  it('clears the listener count in invalidate, not just the context', () => {
    const invalidate = module.slice(
      module.indexOf('override fun invalidate()'),
      module.indexOf('super.invalidate()'),
    );
    expect(invalidate).toMatch(/reactContext = null/);
    expect(invalidate).toMatch(/listenerCount = 0/);
  });

  // Nothing reads launch extras (MainActivity is a bare ReactActivity, no
  // onNewIntent, and bootstrap.ts never reads them), so putting them on the
  // content intent asserts a path that does not exist. A body tap and the Open
  // button are the same thing -- both open the app to the inbox -- and daak.open
  // is already wired end to end.
  it('puts no unreadable extras on the notification body intent', () => {
    const post = module.slice(
      module.indexOf('override fun post('),
      module.indexOf('override fun cancel('),
    );
    expect(post).not.toMatch(/putExtra\(EXTRA_/);
    expect(post).not.toMatch(/cold-start body tap reaches JS/);
  });
});

describe('App manifest', () => {
  // The library manifest supplies the permission and the trampoline, so the app
  // manifest must not need a second copy. Pinned so a future merge conflict is
  // visible here rather than at manifest-merger time.
  it('does not duplicate what the library manifest already declares', () => {
    expect(app).not.toMatch(/POST_NOTIFICATIONS/);
    expect(app).not.toMatch(/ShareTrampolineActivity/);
  });
});

describe('an Android action tap reaches a foreground surface', () => {
  const receiver = read(
    '../../../../modules/rn-notify/android/src/main/java/dev/darshit/daak/notify/NotificationActionReceiver.kt',
  );
  const trampoline = read(
    '../../../../modules/rn-notify/android/src/main/java/dev/darshit/daak/notify/ShareTrampolineActivity.kt',
  );

  // A BroadcastReceiver that a notification tap triggers cannot start an
  // activity on Android 12 or higher. The body tap launches the trampoline
  // directly, so the trampoline delivers the Open event. The receiver keeps its
  // code, but a body tap no longer reaches it.
  it('delivers Open from the trampoline, not from a receiver start', () => {
    expect(trampoline).toContain('action == DaakNotifyModule.ACTION_OPEN');
    expect(trampoline).toContain('DaakNotifyModule.emitToJs(action, payload)');
    expect(trampoline).toContain('NotifyStash.put(this, action, payload)');
    expect(receiver).toContain('A body tap no longer reaches this receiver');
  });

  // Share is presented natively by the trampoline. Emitting it to JS as well
  // would present a SECOND sheet from a warm app.
  it('builds the chooser only for Share', () => {
    expect(trampoline).toContain('action == DaakNotifyModule.ACTION_SHARE');
  });

  // The download-folder move records a SAF content:// document URI, and
  // File(p).exists() is false for it: the old guard SKIPPED every moved file,
  // so the sheet opened with nothing attached.
  it('passes a content:// path through instead of a File', () => {
    expect(trampoline).toContain('startsWith("content://")');
  });

  it('opens the chooser with the document type, not a hardcoded wildcard', () => {
    expect(trampoline).not.toContain('type = "*/*"');
    expect(trampoline).toContain('contentResolver.getType(');
  });
});

describe('the received banner shows an image thumbnail', () => {
  const module = read(
    '../../../../modules/rn-notify/android/src/main/java/dev/darshit/daak/notify/DaakNotifyModule.kt',
  );

  // Task 3: the collapsed row shows the large icon. The expanded view shows a
  // BigPictureStyle of the same bitmap with the large icon hidden: one picture.
  // NotifyPictureTest (JUnit) tests the decision.
  it('sets a large icon and a big picture from the first image the entry saved', () => {
    const post = module.slice(
      module.indexOf('override fun post('),
      module.indexOf('override fun cancel('),
    );
    // Final review 1: a locked keyguard gives no picture and no decode.
    expect(post).toContain('val picture = NotifyPicture.forPost(keyguardLocked()) { thumbnailOf(payloadJson) }');
    expect(post).toContain('picture.largeIcon?.let { setLargeIcon(it) }');
    expect(post).toContain('.setStyle(pictureStyle(picture, body))');
    expect(module).toContain('NotificationCompat.BigPictureStyle().bigPicture(big)');
    expect(module).toContain('style.bigLargeIcon(null as Bitmap?)');
  });

  // Final review 1: the default Android lock screen shows the private version.
  // No KeyguardManager counts as locked (the safe side).
  it('reads the keyguard at post time, and no manager counts as locked', () => {
    expect(module).toContain(
      '(ctx.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager)?.isKeyguardLocked ?: true',
    );
  });

  // Final review 3, rule B4: the codegen body of the optional hasAppGroup
  // never settles. JS calls it on iOS only. The Android override resolves
  // false, so a call can never hang.
  it('overrides hasAppGroup and resolves false', () => {
    expect(module).toContain('override fun hasAppGroup(promise: Promise) = promise.resolve(false)');
  });

  it('gives the public version no picture', () => {
    const pub = module.slice(module.indexOf('.setPublicVersion('), module.indexOf('.build())', module.indexOf('.setPublicVersion(')));
    expect(pub).toContain('NotifyPicture.forPublic<Bitmap>()');
    expect(pub).not.toContain('thumbnailOf');
    expect(pub).not.toContain('BigPictureStyle');
  });

  // A modern phone photo decoded at full size is tens of megabytes, and this
  // runs on the receive path. The decode MUST be downsampled before the bitmap
  // is allocated.
  it('downsamples the preview before it allocates the bitmap', () => {
    // The CODE SHAPE, not bare words: a comment that names inSampleSize does
    // not run it.
    expect(module).toContain('inJustDecodeBounds = true');
    expect(module).toContain('inSampleSize = sampleSize(bounds.outWidth, bounds.outHeight, THUMB_PX)');
  });
});

describe('the Android banner carries no action buttons', () => {
  const module = read(
    '../../../../modules/rn-notify/android/src/main/java/dev/darshit/daak/notify/DaakNotifyModule.kt',
  );
  const post = module.slice(
    module.indexOf('override fun post('),
    module.indexOf('override fun cancel('),
  );

  // Share stays REMOVED: it built a URI for a path the download-folder move
  // had deleted. Task 7 adds ONE button, Open, for a receive of one saved
  // file. It starts the non-exported DaakOpenActivity, which checks the item
  // state and the path before it grants a read.
  it('adds only the Open button, for the received channel', () => {
    const buttons = post.match(/addAction\([^\n]*/g) ?? [];
    expect(buttons).toEqual(['addAction(0, "Open", openFilePending(id, it))']);
    expect(post).toMatch(/if \(channel == CH_RECEIVED_V2\) singleSavedFile\(payloadJson\)/);
    expect(module).toMatch(/setClassName\(ctx\.packageName, "dev\.darshit\.daak\.bgsched\.DaakOpenActivity"\)/);
  });

  // A secure lock screen shows no file name and no device name.
  it('sets a private visibility with a generic public version', () => {
    expect(post).toContain('setVisibility(NotificationCompat.VISIBILITY_PRIVATE)');
    expect(post).toContain('setPublicVersion(');
  });

  // The BODY tap keeps the one useful verb -- land on the Inbox -- by launching
  // the trampoline activity directly: a receiver cannot start an activity from
  // a notification tap on Android 12 or higher. The activity brings the app up
  // and delivers the open event, which the shell turns into the Inbox tab.
  it('routes a body tap through the open action', () => {
    expect(post).toContain('setContentIntent(openPending(id, payloadJson))');
  });
});

describe('the notify modules answer appInfo from the app bundle', () => {
  const kt = read(
    '../../../../modules/rn-notify/android/src/main/java/dev/darshit/daak/notify/DaakNotifyModule.kt',
  );
  const swift = read('../../../../modules/rn-notify/ios/DaakNotify.swift');
  const mm = read('../../../../modules/rn-notify/ios/DaakNotify.mm');
  const mac = read('../../../../modules/rn-notify/macos/RNNotify.mm');

  it('reads versionName and the long versionCode on Android', () => {
    const fn = kt.slice(kt.indexOf('override fun appInfo('), kt.indexOf('private fun openPending('));
    expect(fn).toContain('versionName');
    expect(fn).toContain('PackageInfoCompat.getLongVersionCode');
    expect(fn).toContain('promise.reject("E_APPINFO"');
  });

  it('reads the two bundle keys on iOS and declares the method in the table', () => {
    expect(swift).toContain('func appInfo(');
    expect(swift).toContain('"CFBundleShortVersionString"');
    expect(swift).toContain('"CFBundleVersion"');
    expect(mm).toMatch(/RCT_EXTERN_METHOD\(appInfo:/);
  });

  it('reads the two bundle keys on macOS', () => {
    expect(mac).toContain('RCT_EXPORT_METHOD(appInfo');
    expect(mac).toContain('CFBundleShortVersionString');
    expect(mac).toContain('CFBundleVersion');
  });
});

describe('the Android post can be silent and can replace a notification in place', () => {
  const kt = read(
    '../../../../modules/rn-notify/android/src/main/java/dev/darshit/daak/notify/DaakNotifyModule.kt',
  );
  const post = kt.slice(kt.indexOf('override fun post('), kt.indexOf('override fun cancel('));
  const cancel = kt.slice(kt.indexOf('override fun cancel('), kt.indexOf('override fun consumePendingAction('));
  // These pins prove that a call is present. A device must prove that the sound plays.

  it('post calls setSilent with the silent flag', () => {
    expect(post).toContain('silent: Boolean');
    expect(post).toContain('.setSilent(silent)');
  });

  it('post uses the string id as the notification tag and 0 as the id', () => {
    expect(post).toContain('.notify(id, 0, notification)');
  });

  it('cancel uses the same tag', () => {
    expect(cancel).toContain('.cancel(id, 0)');
  });

  it('the file never calls setOnlyAlertOnce(true)', () => {
    expect(kt).not.toContain('setOnlyAlertOnce(true)');
  });

  it('the received channel stays daak.received.v2', () => {
    expect(kt).toContain('const val CH_RECEIVED_V2 = "daak.received.v2"');
  });

  it('no notify call uses hashCode as the notification id', () => {
    expect(kt).not.toContain('notify(id.hashCode()');
    expect(kt).not.toContain('cancel(id.hashCode()');
  });
});

describe('the native notify spec has the silent parameter', () => {
  const spec = read('../../../../modules/rn-notify/js/NativeDaakNotify.ts');

  // D1 added a seventh parameter, thread: string, after silent.
  it('post has a sixth parameter silent: boolean and a seventh parameter thread: string', () => {
    expect(spec).toMatch(/post\(id: string, title: string, body: string, category: string, payloadJson: string, silent: boolean, thread: string\): Promise<void>/);
  });
});

describe('the rn-bgsched notification receivers (final review B2, B7)', () => {
  const bg = '../../../../modules/rn-bgsched/android/src/main/java/dev/darshit/daak/bgsched/';
  const code = (src: string) =>
    src
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l))
      .join('\n');

  // The message of a throwable can hold the content URI with the peer file
  // name, or the absolute path. Logcat must get the class name only.
  it('DaakOpenActivity logs no throwable and no message', () => {
    const open = code(read(bg + 'DaakOpenActivity.kt'));
    expect(open).toContain('Log.w(TAG, "open failed: ${t.javaClass.simpleName}")');
    expect(open).not.toMatch(/Log\.\w\([^\n]*,\s*t\)/);
    expect(open).not.toMatch(/t\.message|localizedMessage|stackTrace/);
  });

  // With no engine in this process, a Cancel tap must not consume the token.
  // Else the progress line and the Cancel button go, and nothing is canceled.
  it('a cancel with no engine keeps the token', () => {
    const rx = code(read(bg + 'DaakCancelReceiver.kt'));
    const body = rx.slice(rx.indexOf('override fun onReceive('));
    const hook = body.indexOf('val cancel = DaakWake.cancel ?: return');
    const take = body.indexOf('DaakSyncService.takeCancelToken(');
    expect(hook).toBeGreaterThan(-1);
    expect(take).toBeGreaterThan(hook);
  });
});
