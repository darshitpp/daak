import { readFileSync } from 'fs';
import { join } from 'path';

// Source pins for the iOS notification content extension and the App Group
// storage (Task 13c). The XCTest classes NotificationThumbStoreTests and
// ThumbPathValidatorTests test the logic. These pins hold the project shape and
// the privacy rule where no iOS build runs.
const repo = join(__dirname, '../../../../');
const read = (p: string) => readFileSync(join(repo, p), 'utf8');
const pbxproj = read('apps/mobile/ios/Daak.xcodeproj/project.pbxproj');
const plist = read('apps/mobile/ios/DaakNotificationContent/Info.plist');
const validator = read('apps/mobile/ios/DaakNotificationContent/ThumbPathValidator.swift');
const viewController = read('apps/mobile/ios/DaakNotificationContent/NotificationViewController.swift');
const store = read('apps/mobile/ios/Daak/NotificationThumbStore.swift');
const appGroup = read('apps/mobile/ios/Daak/DaakAppGroup.swift');
const share = read('apps/mobile/ios/DaakShareExtension/ShareViewController.swift');
const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;
// Swift comments name the forbidden fields on purpose. Strip them first.
const code = (swift: string) => swift.replace(/\/\/.*$/gm, '');
const stripXmlComments = (xml: string) => xml.replace(/<!--[\s\S]*?-->/g, '');

describe('the DaakNotificationContent target', () => {
  it('is an app extension target with its own bundle id in 2 configurations', () => {
    expect(pbxproj).toMatch(/\/\* DaakNotificationContent \*\/ = \{\n\t+isa = PBXNativeTarget;/);
    expect(count(pbxproj, /PRODUCT_BUNDLE_IDENTIFIER = dev\.darshit\.daak\.NotificationContent;/g)).toBe(2);
    expect(count(pbxproj, /INFOPLIST_FILE = DaakNotificationContent\/Info\.plist;/g)).toBe(2);
  });

  it('is a target dependency of Daak, so it compiles in both modes', () => {
    expect(pbxproj).toMatch(/isa = PBXTargetDependency;\n\t+name = DaakNotificationContent;/);
  });

  it('is in the Embed App Extensions phase that the *.appex exclusion covers', () => {
    const start = pbxproj.indexOf('/* Embed App Extensions */ = {');
    const phase = pbxproj.slice(start, pbxproj.indexOf('};', start));
    expect(phase).toContain('DaakNotificationContent.appex in Embed App Extensions');
    expect(phase).toContain('DaakShareExtension.appex in Embed App Extensions');
    expect(phase).toContain('DaakLiveActivity.appex in Embed App Extensions');
  });

  it('selects its entitlements through DAAK_EMBED_PAID_TARGETS in 2 configurations', () => {
    expect(
      count(pbxproj, /CODE_SIGN_ENTITLEMENTS = "\$\(DAAK_CONTENT_ENTITLEMENTS_\$\(DAAK_EMBED_PAID_TARGETS\)\)";/g),
    ).toBe(2);
    expect(
      count(
        pbxproj,
        /^\t+DAAK_CONTENT_ENTITLEMENTS_YES = DaakNotificationContent\/DaakNotificationContent\.paid\.entitlements;$/gm,
      ),
    ).toBe(2);
  });

  it('requests only the App Group in the paid entitlements file', () => {
    const xml = stripXmlComments(read('apps/mobile/ios/DaakNotificationContent/DaakNotificationContent.paid.entitlements'));
    expect([...xml.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1])).toEqual([
      'com.apple.security.application-groups',
    ]);
    expect(xml).toContain('group.dev.darshit.daak');
  });

  it('declares the content extension point', () => {
    expect(plist).toMatch(
      /<key>NSExtensionPointIdentifier<\/key>\s*<string>com\.apple\.usernotifications\.content-extension<\/string>/,
    );
    expect(plist).toMatch(
      /<key>NSExtensionPrincipalClass<\/key>\s*<string>\$\(PRODUCT_MODULE_NAME\)\.NotificationViewController<\/string>/,
    );
  });

  it('uses the category of the received notification', () => {
    const category = read('packages/platform/src/notify.ts').match(/DAK_RECEIVED_CATEGORY = '([^']+)'/)?.[1];
    expect(category).toBe('daak.received');
    expect(plist).toMatch(
      new RegExp(`<key>UNNotificationExtensionCategory</key>\\s*<string>${category!.replace('.', '\\.')}</string>`),
    );
  });

  it('hides the default content', () => {
    expect(plist).toMatch(/<key>UNNotificationExtensionDefaultContentHidden<\/key>\s*<true\/>/);
  });
});

describe('the App Group names live in one Swift file', () => {
  it('compiles DaakAppGroup.swift into the app, the 2 extensions, and the tests from 1 reference', () => {
    expect(count(pbxproj, /\/\* DaakAppGroup\.swift in Sources \*\/ = \{isa = PBXBuildFile;/g)).toBe(4);
    expect(count(pbxproj, /\/\* DaakAppGroup\.swift \*\/ = \{isa = PBXFileReference;/g)).toBe(1);
  });

  it('compiles ThumbPathValidator.swift into the app, the content extension, and the tests', () => {
    expect(count(pbxproj, /\/\* ThumbPathValidator\.swift in Sources \*\/ = \{isa = PBXBuildFile;/g)).toBe(3);
  });

  it('names the group, the content dir, and the JSON file', () => {
    expect(appGroup).toContain('static let identifier = "group.dev.darshit.daak"');
    expect(appGroup).toContain('static let notificationContentDir = "notification-content"');
    expect(appGroup).toContain('static let thumbName = "thumb.json"');
  });

  it('is the only App Group string in the share extension', () => {
    expect(code(share)).not.toContain('group.dev.darshit.daak');
    expect(code(share)).toContain('DaakAppGroup.identifier');
    expect(code(share)).toContain('DaakAppGroup.shareInboxDir');
  });
});

describe('the App Group holds only a thumbnail path and a generic title', () => {
  it('reads only the path and the title from thumb.json', () => {
    const keys = [...code(validator).matchAll(/\["([A-Za-z]+)"\]/g)].map((m) => m[1]);
    expect([...new Set(keys)].sort()).toEqual(['path', 'title']);
  });

  it.each([['fileName'], ['deviceName'], ['"name"']])('has no %s in the extension or the store', (name) => {
    expect(code(validator)).not.toContain(name);
    expect(code(viewController)).not.toContain(name);
    expect(code(store)).not.toContain(name);
  });

  it('accepts only a relative path with no dot-dot part, and caps the size at 512 KiB', () => {
    const v = code(validator);
    expect(v).toContain('relative.hasPrefix("/")');
    expect(v).toContain('== ".."');
    expect(v).toContain('static let maxBytes: Int64 = 512 * 1024');
    expect(v).toMatch(/lstat\(/);
    expect(v).toMatch(/realpath\(/);
  });

  it('decodes with ImageIO only: the size from the header first, a 64 MP cap, and a 256 px thumbnail', () => {
    const vc = code(viewController);
    expect(vc).toContain('static let maxPixels = 64_000_000');
    expect(vc).toContain('static let maxSide = 256');
    expect(vc.indexOf('CGImageSourceCopyPropertiesAtIndex')).toBeLessThan(
      vc.indexOf('CGImageSourceCreateThumbnailAtIndex'),
    );
    expect(vc).toContain('kCGImageSourceThumbnailMaxPixelSize: maxSide');
    expect(vc).not.toMatch(/UIImage\(contentsOfFile|UIImage\(data/);
  });

  // Task 3: always on. No setting exists.
  it('is always on: the notify module posts the thumbnail and the app writes it', () => {
    expect(code(store)).not.toMatch(/\benabled\b/);
    const name = 'dev.darshit.daak.notificationThumb';
    expect(code(read('modules/rn-notify/ios/DaakNotify.swift'))).toContain(`"${name}"`);
    expect(code(store)).toContain(`"${name}"`);
    expect(code(read('apps/mobile/ios/Daak/DaakNotificationDelegate.swift'))).toContain('NotificationThumbStore.install()');
  });

  // The lock rule (a ruling of Task 3): the copy and thumb.json use the file
  // protection `completeUnlessOpen`. A locked device cannot open them, so the
  // extension shows no picture on a locked screen.
  it('writes with a file protection that a locked device cannot read', () => {
    expect(code(store)).toContain('.completeFileProtectionUnlessOpen');
  });

  it('the extension shows the picture only for its own notification', () => {
    expect(code(viewController)).toContain('NotificationThumbLoader.load(for: notification.request.identifier)');
    expect(code(validator)).toContain('static func copyName(for id: String) -> String');
  });
});
