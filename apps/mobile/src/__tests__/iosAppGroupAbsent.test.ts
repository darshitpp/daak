import { readFileSync } from 'fs';
import { join } from 'path';

// A free Apple team grants no App Group, so a sideload .ipa must request none.
// The codesign half of iosSimulatorEntitlements.test.ts and
// iosAdhocSigningLaunch.test.ts only runs when a built product exists, so it
// SKIPS in CI. Nothing there stops a future edit from re-adding the key to the
// SHIPPED files with a green CI run. This file reads the SOURCE directly and
// always runs.
//
// The iOS 26 simulator keychain is the other half. Measured on the iPhone 17
// simulator with an adhoc "Sign to Run Locally" signature:
//   - an empty entitlements file launches, and SecItemCopyMatching returns
//     -34018 (errSecMissingEntitlement);
//   - keychain-access-groups SIGKILLs the app at exec, launch denied by
//     SBMainWorkspace, with or without a team prefix;
//   - only com.apple.security.application-groups makes the read succeed.
// So the App Group is the SIMULATOR keychain grant. It lives in
// Daak.simulator.entitlements, selected with
// CODE_SIGN_ENTITLEMENTS[sdk=iphonesimulator*], and NOT in the shipped files.
const repo = '../../../../';
const read = (p: string) => readFileSync(join(__dirname, repo, p), 'utf8');

// The explanatory XML comment names the key and the group on purpose. Strip
// every XML comment first, or the comment alone would satisfy the pin.
const stripXmlComments = (xml: string) => xml.replace(/<!--[\s\S]*?-->/g, '');
const uncommented = (p: string) => stripXmlComments(read(p));

const app = 'apps/mobile/ios/Daak/Daak.entitlements';
const appex = 'apps/mobile/ios/DaakShareExtension/DaakShareExtension.entitlements';
const widget = 'apps/mobile/ios/DaakLiveActivity/DaakLiveActivity.entitlements';
const content = 'apps/mobile/ios/DaakNotificationContent/DaakNotificationContent.entitlements';
const sim = 'apps/mobile/ios/Daak/Daak.simulator.entitlements';
const pbxproj = 'apps/mobile/ios/Daak.xcodeproj/project.pbxproj';

describe('the shipped iOS entitlements request no App Group', () => {
  // keychain-access-groups is deliberately NOT forbidden here. The keychain
  // needs an access-group entitlement, and the pin must not be the reason the
  // next person cannot try one. It is also not used: measured, it SIGKILLs an
  // adhoc-signed simulator app at exec, so it cannot be the simulator grant.
  it.each([
    [app],
    [appex],
    [widget],
    [content],
  ])('holds no application-groups key and no group string in %s', (path) => {
    const xml = uncommented(path);
    expect(xml).not.toMatch(/<key>com\.apple\.security\.application-groups<\/key>/);
    expect(xml).not.toContain('group.dev.darshit.daak');
  });
});

describe('the SIMULATOR build carries the App Group the keychain needs', () => {
  it('selects the simulator entitlements file for the iphonesimulator SDK', () => {
    expect(read(pbxproj)).toMatch(
      /"CODE_SIGN_ENTITLEMENTS\[sdk=iphonesimulator\*\]" = Daak\/Daak\.simulator\.entitlements;/,
    );
  });

  // This is the check that fails if the keychain-access entitlement is removed:
  // delete the App Group from the simulator file and the -34018 banner returns.
  it('grants the App Group in Daak.simulator.entitlements', () => {
    const xml = uncommented(sim);
    expect(xml).toMatch(/<key>com\.apple\.security\.application-groups<\/key>/);
    expect(xml).toContain('group.dev.darshit.daak');
  });
});

// The build setting DAAK_EMBED_PAID_TARGETS decides the embed and the
// entitlements. It is NO, so the release .ipa embeds no extension and requests
// no App Group. The extension target stays a dependency, so it still compiles.
// apps/mobile/scripts/check-ipa-targets.sh checks the built app.
describe('DAAK_EMBED_PAID_TARGETS is off', () => {
  const file = read(pbxproj);
  const count = (re: RegExp) => (file.match(re) ?? []).length;

  it('sets the setting to NO in both project configurations', () => {
    expect(count(/^\t+DAAK_EMBED_PAID_TARGETS = NO;$/gm)).toBe(2);
    expect(file).not.toMatch(/DAAK_EMBED_PAID_TARGETS = YES;/);
  });

  it('removes every .appex from the embed phase when the setting is NO', () => {
    expect(count(/^\t+DAAK_PAID_EXCLUDED_NO = "\*\.appex";$/gm)).toBe(2);
    expect(
      count(/EXCLUDED_SOURCE_FILE_NAMES = "\$\(DAAK_PAID_EXCLUDED_\$\(DAAK_EMBED_PAID_TARGETS\)\)";/g),
    ).toBe(2);
  });

  it.each([
    ['DAAK_APP_ENTITLEMENTS_NO', 'Daak/Daak.entitlements'],
    ['DAAK_SHARE_ENTITLEMENTS_NO', 'DaakShareExtension/DaakShareExtension.entitlements'],
    ['DAAK_CONTENT_ENTITLEMENTS_NO', 'DaakNotificationContent/DaakNotificationContent.entitlements'],
  ])('maps %s to the file with no App Group', (name, path) => {
    expect(count(new RegExp(`^\\t+${name} = ${path.replace(/[./]/g, '\\$&')};$`, 'gm'))).toBe(2);
  });

  it('selects the device entitlements through the setting in all 6 configurations', () => {
    expect(
      count(/CODE_SIGN_ENTITLEMENTS = "\$\(DAAK_(APP|SHARE|CONTENT)_ENTITLEMENTS_\$\(DAAK_EMBED_PAID_TARGETS\)\)";/g),
    ).toBe(6);
  });
});
