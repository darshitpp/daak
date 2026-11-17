import { readFileSync } from 'fs';
import { join } from 'path';
import { titleFor } from '@daak/platform/src/notifyTitle';

// Source pins for the iOS Live Activity (Task 13b). The XCTest class
// LiveActivityGateTests tests the gate. These pins hold the project shape and
// the privacy rule where no iOS build runs.
const repo = join(__dirname, '../../../../');
const read = (p: string) => readFileSync(join(repo, p), 'utf8');
const pbxproj = read('apps/mobile/ios/Daak.xcodeproj/project.pbxproj');
const attrs = read('apps/mobile/ios/DaakLiveActivity/DaakTransferAttributes.swift');
const feed = read('apps/mobile/ios/Daak/DaakLiveActivityFeed.swift');
const pod = read('modules/rn-bgsched/ios/DaakBgSched.swift');
const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;
// Swift comments name the forbidden fields on purpose. Strip them first.
const code = (swift: string) => swift.replace(/\/\/.*$/gm, '');

describe('the DaakLiveActivity widget target', () => {
  it('is an app extension target with its own bundle id in 2 configurations', () => {
    expect(pbxproj).toMatch(/\/\* DaakLiveActivity \*\/ = \{\n\t+isa = PBXNativeTarget;/);
    expect(count(pbxproj, /PRODUCT_BUNDLE_IDENTIFIER = dev\.darshit\.daak\.LiveActivity;/g)).toBe(2);
    expect(count(pbxproj, /INFOPLIST_FILE = DaakLiveActivity\/Info\.plist;/g)).toBe(2);
    expect(count(pbxproj, /IPHONEOS_DEPLOYMENT_TARGET = 16\.2;/g)).toBe(2);
  });

  it('is a target dependency of Daak, so it compiles in both modes', () => {
    expect(pbxproj).toMatch(/isa = PBXTargetDependency;\n\t+name = DaakLiveActivity;/);
  });

  it('is in the Embed App Extensions phase that the *.appex exclusion covers', () => {
    const start = pbxproj.indexOf('/* Embed App Extensions */ = {');
    const phase = pbxproj.slice(start, pbxproj.indexOf('};', start));
    expect(phase).toContain('DaakLiveActivity.appex in Embed App Extensions');
    expect(phase).toContain('DaakShareExtension.appex in Embed App Extensions');
  });

  it('compiles the ONE attributes file into the app, the widget, and the tests', () => {
    expect(count(pbxproj, /\/\* DaakTransferAttributes\.swift in Sources \*\/ = \{isa = PBXBuildFile;/g)).toBe(3);
    expect(count(pbxproj, /\/\* DaakTransferAttributes\.swift \*\/ = \{isa = PBXFileReference;/g)).toBe(1);
  });

  it('weak-links ActivityKit, because the app runs on iOS 16.0', () => {
    expect(pbxproj).toMatch(/ActivityKit\.framework in Frameworks \*\/ = \{[^}]*ATTRIBUTES = \(Weak, \);/);
  });

  it('declares the widgetkit extension point', () => {
    expect(read('apps/mobile/ios/DaakLiveActivity/Info.plist')).toMatch(
      /<key>NSExtensionPointIdentifier<\/key>\s*<string>com\.apple\.widgetkit-extension<\/string>/,
    );
  });

  it('lets the app start a Live Activity', () => {
    expect(read('apps/mobile/ios/Daak/Info.plist')).toMatch(/<key>NSSupportsLiveActivities<\/key>\s*<true\/>/);
  });
});

describe('the Live Activity carries no name', () => {
  it('has exactly the 6 content fields and the 1 attribute field', () => {
    const vars = [...code(attrs).matchAll(/^\s*var (\w+):/gm)].map((m) => m[1]);
    expect(vars).toEqual(['percent', 'transferCount', 'itemCount', 'sending', 'receiving', 'title', 'direction']);
  });

  it.each([['deviceName'], ['fileName'], ['thumbnail']])('has no %s in the attributes or the feed', (name) => {
    expect(code(attrs)).not.toContain(name);
    expect(code(feed)).not.toContain(name);
  });

  it('drops the names in the TurboModule before the post', () => {
    const start = pod.indexOf('@objc func updateForegroundSync');
    const body = pod.slice(start, pod.indexOf('\n  }\n', start));
    expect(body).toContain('DaakBgSched.post(');
    expect(code(body.slice(body.indexOf('{')))).not.toMatch(/deviceName|fileName/);
  });

  it('posts the end of one transfer and the app feeds it to the gate', () => {
    expect(code(pod)).toMatch(/@objc func finishForegroundSync\(_ transferId: String\)/);
    expect(code(pod)).toContain('"op": "finish"');
    expect(code(feed)).toContain('case "finish":');
    expect(code(feed)).toContain('gate.finish(transferId:');
  });

  it('uses the same notification name in the pod and the app', () => {
    const re = /Notification\.Name\("([^"]+)"\)/;
    expect(pod.match(re)?.[1]).toBe('dev.darshit.daak.liveActivity');
    expect(feed.match(re)?.[1]).toBe('dev.darshit.daak.liveActivity');
  });

  it('labels the count as files, and as transfers when the feed has no file count', () => {
    const widget = code(read('apps/mobile/ios/DaakLiveActivity/DaakLiveActivity.swift'));
    expect(widget).toContain('"1 file"');
    expect(widget).toContain('"\\(s.itemCount) files"');
    expect(widget).toContain('"1 transfer"');
    expect(widget).toContain('"\\(s.transferCount) transfers"');
  });

  it('mirrors titleFor in the 3 Swift titles', () => {
    expect(attrs).toContain(`static let sending = "${titleFor(true, false)}"`);
    expect(attrs).toContain(`static let receiving = "${titleFor(false, true)}"`);
    expect(attrs).toContain(`static let both = "${titleFor(true, true)}"`);
  });
});
