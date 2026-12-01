import { execFileSync, spawnSync } from 'child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// These tests run apps/mobile/scripts/check-ipa-targets.sh on small fixture
// bundles. The script uses codesign and plutil, so the tests run on macOS only.
const script = join(__dirname, '../../scripts/check-ipa-targets.sh');
const describeOnMac = process.platform === 'darwin' ? describe : describe.skip;

const plist = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${body}</dict></plist>
`;
const GROUP =
  '<key>com.apple.security.application-groups</key><array><string>group.dev.darshit.daak</string></array>';
const KEYCHAIN = '<key>keychain-access-groups</key><array><string>X.dev.darshit.daak</string></array>';
const APS = '<key>aps-environment</key><string>development</string>';
const DEV_KEY = '<key>com.apple.developer.usernotifications.time-sensitive</key><true/>';

describeOnMac('check-ipa-targets.sh', () => {
  let dir: string;
  let n = 0;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'daak-check-ipa-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function file(name: string, body: string): string {
    const p = join(dir, name);
    writeFileSync(p, body);
    return p;
  }

  // A fixture .app. "sign" gives an ad-hoc signature, with the entitlements
  // body when one is given.
  function app(opts: {
    platform?: 'iPhoneOS' | 'iPhoneSimulator';
    appex?: string[];
    sign?: boolean;
    signedEntitlements?: string;
  }): string {
    n += 1;
    const path = join(dir, `A${n}.app`);
    mkdirSync(path);
    // /usr/bin/true carries an Apple signature. Remove it, so that a fixture
    // without "sign" is unsigned.
    copyFileSync('/usr/bin/true', join(path, 'Daak'));
    execFileSync('codesign', ['--remove-signature', join(path, 'Daak')], { stdio: 'ignore' });
    writeFileSync(
      join(path, 'Info.plist'),
      plist(
        '<key>CFBundleExecutable</key><string>Daak</string>' +
          '<key>CFBundleIdentifier</key><string>dev.darshit.daak</string>' +
          `<key>CFBundleSupportedPlatforms</key><array><string>${opts.platform ?? 'iPhoneOS'}</string></array>`,
      ),
    );
    for (const name of opts.appex ?? []) mkdirSync(join(path, 'PlugIns', name), { recursive: true });
    if (opts.sign) {
      const args = ['-f', '-s', '-'];
      if (opts.signedEntitlements !== undefined) {
        args.push('--entitlements', file(`ent${n}.plist`, plist(opts.signedEntitlements)));
      }
      execFileSync('codesign', [...args, path], { stdio: 'ignore' });
    }
    return path;
  }

  function run(...args: string[]) {
    const r = spawnSync('bash', [script, ...args], { encoding: 'utf8' });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  }

  // The existing cases.
  it('fails in off mode when the app embeds an .appex', () => {
    const r = run(app({ appex: ['DaakShareExtension.appex'] }), 'off', file('e0.plist', plist('')));
    expect(r.code).toBe(1);
    expect(r.out).toContain('the mode is off, but the app embeds');
  });

  it('fails in off mode when the entitlements file has an App Group', () => {
    const r = run(app({}), 'off', file('e1.plist', plist(GROUP)));
    expect(r.code).toBe(1);
    expect(r.out).toContain('com.apple.security.application-groups');
  });

  it('fails in off mode when the entitlements file has a keychain access group', () => {
    const r = run(app({}), 'off', file('e2.plist', plist(KEYCHAIN)));
    expect(r.code).toBe(1);
    expect(r.out).toContain('keychain-access-groups');
  });

  it('passes in off mode for an unsigned device app and an empty entitlements file', () => {
    const r = run(app({}), 'off', file('e3.plist', plist('')));
    expect(r.code).toBe(0);
    expect(r.out).toContain('PASS');
  });

  it('fails in on mode when the share extension is missing', () => {
    const r = run(app({}), 'on');
    expect(r.code).toBe(1);
    expect(r.out).toContain('PlugIns/DaakShareExtension.appex is missing');
  });

  it('fails in on mode when the Live Activity widget is missing', () => {
    const r = run(app({ appex: ['DaakShareExtension.appex'] }), 'on');
    expect(r.code).toBe(1);
    expect(r.out).toContain('PlugIns/DaakLiveActivity.appex is missing');
  });

  it('fails in off mode when the app embeds the Live Activity widget', () => {
    const r = run(app({ appex: ['DaakLiveActivity.appex'] }), 'off', file('e9.plist', plist('')));
    expect(r.code).toBe(1);
    expect(r.out).toContain('PlugIns/DaakLiveActivity.appex');
  });

  it('fails in on mode when the notification content extension is missing', () => {
    const r = run(app({ appex: ['DaakShareExtension.appex', 'DaakLiveActivity.appex'] }), 'on');
    expect(r.code).toBe(1);
    expect(r.out).toContain('PlugIns/DaakNotificationContent.appex is missing');
  });

  it('fails in off mode when the app embeds the notification content extension', () => {
    const r = run(app({ appex: ['DaakNotificationContent.appex'] }), 'off', file('e10.plist', plist('')));
    expect(r.code).toBe(1);
    expect(r.out).toContain('PlugIns/DaakNotificationContent.appex');
  });

  it('fails in off mode when the app embeds the share extension', () => {
    const r = run(app({ appex: ['DaakShareExtension.appex'] }), 'off', file('e11.plist', plist('')));
    expect(r.code).toBe(1);
    expect(r.out).toContain('PlugIns/DaakShareExtension.appex');
  });

  it('fails in off mode when a signed device app embeds all three extensions', () => {
    const all = ['DaakShareExtension.appex', 'DaakLiveActivity.appex', 'DaakNotificationContent.appex'];
    const r = run(app({ appex: all, sign: true }), 'off', file('e12.plist', plist('')));
    expect(r.code).toBe(1);
    expect(r.out).toContain('the mode is off, but the app embeds');
  });

  it('passes in on mode when the three extensions are embedded', () => {
    const all = ['DaakShareExtension.appex', 'DaakLiveActivity.appex', 'DaakNotificationContent.appex'];
    expect(run(app({ appex: all }), 'on').code).toBe(0);
  });

  it('fails on a mode that is not off or on', () => {
    expect(run(app({}), 'maybe').code).toBe(1);
  });

  // The fail-open cases.
  it('an unsigned device app with no entitlements argument fails in off mode', () => {
    const r = run(app({}), 'off');
    expect(r.code).toBe(1);
    expect(r.out).toContain('no entitlements source: give the entitlements file as the third argument');
  });

  it('a signed app and a third argument with an App Group in the argument file fails', () => {
    const argFile = file('e4.plist', plist(GROUP));
    const r = run(app({ sign: true }), 'off', argFile);
    expect(r.code).toBe(1);
    expect(r.out).toContain(argFile);
    expect(r.out).toContain('com.apple.security.application-groups');
  });

  it('a signed app with an App Group and a clean third argument fails and names the signature', () => {
    const r = run(app({ sign: true, signedEntitlements: GROUP }), 'off', file('e5.plist', plist('')));
    expect(r.code).toBe(1);
    expect(r.out).toContain('code signature');
  });

  it('a signed app and a clean third argument passes', () => {
    expect(run(app({ sign: true }), 'off', file('e6.plist', plist(''))).code).toBe(0);
  });

  it('an unreadable third argument fails', () => {
    const p = file('e7.plist', plist(''));
    chmodSync(p, 0o000);
    const r = run(app({}), 'off', p);
    chmodSync(p, 0o600);
    expect(r.code).toBe(1);
    expect(r.out).toContain('cannot read');
  });

  it('a third argument that is not a property list fails', () => {
    const r = run(app({}), 'off', file('e8.plist', 'not a plist'));
    expect(r.code).toBe(1);
    expect(r.out).toContain('not a valid property list');
  });

  it('a third argument that does not exist fails', () => {
    expect(run(app({}), 'off', join(dir, 'missing.plist')).code).toBe(1);
  });

  // Final review B8. A free Apple ID cannot sign push or any other
  // capability of the com.apple.developer namespace. Mode off refuses them in
  // every entitlements source. The message names the source.
  it('off mode fails on aps-environment', () => {
    const argFile = file('e13.plist', plist(APS));
    const r = run(app({}), 'off', argFile);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`the mode is off, but the ${argFile} requests aps-environment.`);
  });

  it('off mode fails on a com.apple.developer key', () => {
    const argFile = file('e14.plist', plist(DEV_KEY));
    const r = run(app({}), 'off', argFile);
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      `the mode is off, but the ${argFile} requests com.apple.developer.usernotifications.time-sensitive.`,
    );
  });

  it('off mode fails on aps-environment in the code signature, also for a simulator app', () => {
    const r = run(app({ platform: 'iPhoneSimulator', sign: true, signedEntitlements: GROUP + APS }), 'off');
    expect(r.code).toBe(1);
    expect(r.out).toContain('the mode is off, but the code signature requests aps-environment.');
  });

  it('off mode fails on a com.apple.developer key in the code signature', () => {
    const r = run(app({ sign: true, signedEntitlements: DEV_KEY }), 'off', file('e15.plist', plist('')));
    expect(r.code).toBe(1);
    expect(r.out).toContain('code signature requests com.apple.developer.usernotifications.time-sensitive.');
  });

  it('a key that only starts like the namespace passes', () => {
    // `com.apple.developerX` is not in the com.apple.developer. namespace.
    const r = run(app({}), 'off', file('e16.plist', plist('<key>com.apple.developerX</key><true/>')));
    expect(r.code).toBe(0);
  });

  // The simulator exception: the simulator keychain needs the App Group.
  it('a signed simulator app with the App Group passes in off mode', () => {
    const r = run(app({ platform: 'iPhoneSimulator', sign: true, signedEntitlements: GROUP }), 'off');
    expect(r.code).toBe(0);
    expect(r.out).toContain('Allowed');
  });

  it('a signed simulator app with a keychain access group fails in off mode', () => {
    const r = run(app({ platform: 'iPhoneSimulator', sign: true, signedEntitlements: KEYCHAIN }), 'off');
    expect(r.code).toBe(1);
  });
});

// A source pin that runs on every platform. Mode on must require each paid-team
// extension. Removing the share extension from the list would let an ON build
// ship without it, with a green check.
describe('EXPECTED_APPEX in check-ipa-targets.sh', () => {
  it('names the share extension, the Live Activity widget, and the content extension', () => {
    const src = readFileSync(script, 'utf8');
    const line = src.match(/^EXPECTED_APPEX=\(([^)]*)\)$/m);
    expect(line?.[1].split(/\s+/)).toEqual([
      'DaakShareExtension.appex',
      'DaakLiveActivity.appex',
      'DaakNotificationContent.appex',
    ]);
  });
});
