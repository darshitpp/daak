import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { desktopMedia, type MediaNative } from '../src/media';
import { parseMediaRefs } from '@daak/platform/src/picked';

// Task 4 (follow-up wave): the macOS Photos picker. The add menu of the
// dashboard shows `Photos or Videos` and `Files or Folders`. The native
// picker is PHPickerViewController in RNShare.mm. A Node test cannot run it,
// so the native rules are pinned on the source text.
const read = (...parts: string[]) => readFileSync(join(__dirname, '..', ...parts), 'utf8');
const stripJs = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const stripObjc = (s: string): string => s.replace(/\/\/.*$/gm, '');

const shells = stripJs(read('src', 'shells.tsx'));
const share = stripObjc(read('..', '..', 'modules', 'rn-share', 'macos', 'RNShare.mm'));
const spec = stripJs(read('..', '..', 'modules', 'rn-share', 'js', 'NativeDaakSystemShare.ts'));
const podspec = read('..', '..', 'modules', 'rn-share', 'DaakShare.podspec');
const mobileShare = stripJs(read('..', '..', 'packages', 'platform', 'src', 'share.ts'));

// The body of one exported Obj-C method, brace-balanced.
const objcMethod = (name: string): string => {
  const at = share.indexOf(`RCT_EXPORT_METHOD(${name} `);
  expect(at).toBeGreaterThan(-1);
  const rest = share.slice(at);
  let depth = 0;
  for (let i = rest.indexOf('{'); i < rest.length; i += 1) {
    if (rest[i] === '{') depth += 1;
    else if (rest[i] === '}' && --depth === 0) return rest.slice(0, i + 1);
  }
  throw new Error(`unbalanced braces in ${name}`);
};

// A fake native module. Each verb records its calls.
const fake = (over: Partial<MediaNative> = {}): MediaNative & { discarded: string[] } => {
  const discarded: string[] = [];
  return {
    discarded,
    pickMedia: async () => '[]',
    materialize: async (token) => `/caches/daak-send/slot/${token}.heic`,
    discardPickedCopy: async (path) => { discarded.push(path); },
    ...over,
  };
};

describe('the macOS media host', () => {
  it('the desktop app passes a media host', () => {
    const at = shells.indexOf('function DaakDashboardShell(');
    expect(at).toBeGreaterThan(-1);
    const dashboard = shells.slice(at);
    expect(dashboard).toMatch(/media=\{\s*desktopMediaHost\s*\}/);
    expect(dashboard).toMatch(/discardPickedCopy=\{\s*desktopDiscardPickedCopy\s*\}/);
    // macOS has no album list (ruling 4). Without `albums` Photos or Videos opens the system picker.
    expect(shells).not.toMatch(/albums=\{/);
    expect(shells).toMatch(/import \{[^}]*desktopMediaHost[^}]*\} from '\.\/media'/);
  });

  it('the picker result has the same shape as the mobile picker', async () => {
    const raw = JSON.stringify([
      { token: 'provider:1', name: 'IMG_1.HEIC', size: null },
      { token: 'provider:2', name: 'clip.mov', size: 42 },
      { token: 3, name: 'bad token' },
      { token: 'provider:4', name: 'neg.jpg', size: -1 },
    ]);
    const host = desktopMedia(fake({ pickMedia: async () => raw }));
    const refs = await host.pick();
    expect(refs).toEqual([
      { token: 'provider:1', name: 'IMG_1.HEIC', size: null },
      { token: 'provider:2', name: 'clip.mov', size: 42 },
    ]);
    // One parser for both platforms, so the shapes cannot drift.
    expect(refs).toEqual(parseMediaRefs(raw));
    expect(mobileShare).toMatch(/parseMediaRefs\(/);
  });

  it('a cancelled pick gives an empty list and no error', async () => {
    await expect(desktopMedia(fake({ pickMedia: async () => '[]' })).pick()).resolves.toEqual([]);
    await expect(desktopMedia(fake({ pickMedia: async () => null })).pick()).resolves.toEqual([]);
    await expect(desktopMedia(fake({ pickMedia: async () => 'not json' })).pick()).resolves.toEqual([]);
  });

  it('maps the native pick errors to the mobile error words', async () => {
    const reject = (code: string) => async () => { throw Object.assign(new Error('x'), { code }); };
    await expect(desktopMedia(fake({ pickMedia: reject('E_TOO_MANY') })).pick()).rejects.toThrow('E_TOO_MANY');
    await expect(desktopMedia(fake({ pickMedia: reject('E_PICK_BUSY') })).pick()).rejects.toThrow('E_PICK_BUSY');
  });

  it('maps the native copy errors and never passes a name or a path', async () => {
    const reject = (code: string, message: string) => async () => { throw Object.assign(new Error(message), { code }); };
    const host = (code: string, message: string) => desktopMedia(fake({ materialize: reject(code, message) }));
    await expect(host('NO_SPACE', 'NO_SPACE:123').materialize('t')).rejects.toThrow('NO_SPACE:123');
    await expect(host('NOT_DOWNLOADED', 'NOT_DOWNLOADED').materialize('t')).rejects.toThrow('NOT_DOWNLOADED');
    await expect(host('E_SOURCE_GONE', 'E_SOURCE_GONE').materialize('t')).rejects.toThrow('E_SOURCE_GONE');
    await expect(host('E_X', '/Users/d/secret.heic').materialize('t')).rejects.toThrow(/^E_MATERIALIZE$/);
  });

  it('a load error that is not a download error keeps its domain and code', async () => {
    const reject = (code: string, message: string) => async () => { throw Object.assign(new Error(message), { code }); };
    const host = (code: string, message: string) => desktopMedia(fake({ materialize: reject(code, message) }));
    await expect(host('E_LOAD', 'E_LOAD:NSCocoaErrorDomain:257').materialize('t')).rejects.toThrow(/^E_LOAD:NSCocoaErrorDomain:257$/);
    await expect(host('E_LOAD', 'E_LOAD:NSPOSIXErrorDomain:-1').materialize('t')).rejects.toThrow(/^E_LOAD:NSPOSIXErrorDomain:-1$/);
    // A message with a path or other text gives the bare code.
    await expect(host('E_LOAD', 'E_LOAD:/Users/d/a.heic:1').materialize('t')).rejects.toThrow(/^E_LOAD$/);
    await expect(host('E_LOAD', 'x').materialize('t')).rejects.toThrow(/^E_LOAD$/);
  });

  it('a pick always fits, because macOS has no batch driver', async () => {
    await expect(desktopMedia(fake()).fits([{ token: 't', name: 'a.jpg', size: null }])).resolves.toBe(true);
  });

  it('makes the thumbnail of a copy before it deletes the copy', async () => {
    const order: string[] = [];
    const native = fake({ discardPickedCopy: async (path) => { order.push(`delete ${path}`); } });
    const host = desktopMedia(native, async (path) => { order.push(`thumb ${path}`); return null; });
    const made = await host.materialize('t1');
    // A file that the host did not make gets no thumbnail and no delete.
    await host.discardPickedCopy('/Users/d/Documents/report.pdf');
    await host.discardPickedCopy(made);
    expect(order).toEqual([`thumb ${made}`, `delete ${made}`]);
    // A thumbnail that rejects does not stop the delete.
    const order2: string[] = [];
    const host2 = desktopMedia(
      fake({ discardPickedCopy: async (path) => { order2.push(`delete ${path}`); } }),
      async () => { throw new Error('boom'); },
    );
    const made2 = await host2.materialize('t2');
    await host2.discardPickedCopy(made2);
    expect(order2).toEqual([`delete ${made2}`]);
  });

  it('deletes only a copy that the host made', async () => {
    const native = fake();
    const host = desktopMedia(native);
    const made = await host.materialize('t1');
    await host.discardPickedCopy('/Users/d/Documents/report.pdf');
    await host.discardPickedCopy(made);
    expect(native.discarded).toEqual([made]);
    // A second delete of the same copy does nothing.
    await host.discardPickedCopy(made);
    expect(native.discarded).toEqual([made]);
  });
});

describe('the macOS PHPicker native source', () => {
  it('declares the media verbs in the module spec', () => {
    expect(spec).toMatch(/pickMedia\?\(\): Promise<string>;/);
    expect(spec).toMatch(/materialize\?\(token: string\): Promise<string>;/);
    expect(spec).toMatch(/discardPickedCopy\?\(path: string\): Promise<void>;/);
  });

  it('shows the picker in a window with its own size, because the system sheet ignores preferredContentSize', () => {
    // Device test 2026-11-19: with presentViewControllerAsSheet and a preferredContentSize
    // the picker still opened at about 170 x 115 pt. An own NSWindow with setContentSize wins.
    const body = objcMethod('pickMedia');
    expect(body).not.toMatch(/presentViewControllerAsSheet/);
    expect(body).toMatch(/beginSheet:/);
    expect(body).toMatch(/setContentSize:/);
    expect(body).toMatch(/contentMinSize/);
    // The size follows the window and has a floor, so a small window still gets a usable picker.
    expect(body).toMatch(/MIN\(/);
    expect(body).toMatch(/MAX\(/);
  });

  it('closes the picker window on a pick and on a cancel', () => {
    const at = share.indexOf('didFinishPicking');
    const end = share.indexOf('self.resolve = nil', at);
    const head = share.slice(at, end);
    expect(head).toMatch(/endSheet:/);
    expect(head).not.toMatch(/dismissViewController/);
  });

  it('attaches the Files or Folders panel to the visible app window, not to the status item window', () => {
    // Device test 2026-11-19: the panel opened at the top of the screen and a Cancel left the
    // composer at Preparing. anchorView.window is the status item window and it always exists,
    // so it was chosen before the real window.
    const body = objcMethod('pickDocuments');
    const main = body.indexOf('canBecomeMainWindow');
    const choose = body.search(/NSWindow \*window\s*=/);
    expect(main).toBeGreaterThan(-1);
    expect(choose).toBeGreaterThan(-1);
    const line = body.slice(choose, body.indexOf(';', choose));
    // A visible main window comes first. The status item window is only the fallback.
    expect(line.indexOf('anchorView.window')).toBeGreaterThan(line.indexOf('dash') > -1 ? line.indexOf('dash') : -1);
    expect(line).not.toMatch(/^NSWindow \*window\s*=\s*anchorView\.window/);
  });

  it('treats anything but Open as a cancel in the Files or Folders panel', () => {
    // Device test 2026-11-19: a Cancel was read as a pick of the folder the panel shows, and the
    // composer said it could not prepare that folder. The completion handler ignored its response.
    const body = objcMethod('pickDocuments');
    expect(body).toMatch(/NSModalResponseOK/);
    // The sheet arm hands its response on, and the modal arm hands on the value runModal returns.
    expect(body).toMatch(/resolvePaths\(response\)/);
    expect(body).toMatch(/resolvePaths\(\[panel runModal\]\)|NSModalResponse \w+ = \[panel runModal\]/);
    expect(body).not.toMatch(/resolvePaths\(\)/);
  });

  it('uses PHPickerViewController for images and videos and caps the count at 8000', () => {
    const body = objcMethod('pickMedia');
    expect(share).toMatch(/#import <PhotosUI\/PhotosUI\.h>/);
    expect(body).toMatch(/PHPickerViewController/);
    expect(body).toMatch(/PHPickerFilter\.imagesFilter/);
    expect(body).toMatch(/PHPickerFilter\.videosFilter/);
    expect(body).toMatch(/selectionLimit = kMaxMedia/);
    expect(share).toMatch(/static const NSInteger kMaxMedia = 8000;/);
    expect(share).toMatch(/results\.count > kMaxMedia/);
    expect(share).toMatch(/E_TOO_MANY/);
    expect(body).toMatch(/E_PICK_BUSY/);
    expect(podspec).toMatch(/"PhotosUI"/);
  });

  it('a cancel resolves an empty list', () => {
    expect(share).toMatch(/results\.count == 0\)\s*\{?\s*resolve\(@"\[\]"\)/);
  });

  it('exports only into the daak-send root', () => {
    const body = objcMethod('materialize');
    expect(body).toMatch(/DaakNewSendSlot\(\)/);
    expect(share).toMatch(/URLByAppendingPathComponent:@"daak-send"/);
    expect(share).toMatch(/URLByAppendingPathComponent:NSUUID\.UUID\.UUIDString/);
    expect(body).toMatch(/DaakSafeLeaf\(/);
    expect(body).toMatch(/loadFileRepresentationForTypeIdentifier/);
  });

  it('only a download error gives NOT_DOWNLOADED; any other load error gives E_LOAD', () => {
    const body = objcMethod('materialize');
    expect(body).toMatch(/DaakLoadNotDownloaded\(error\) \? @"NOT_DOWNLOADED" : @"E_LOAD"/);
    expect(share).toMatch(/static BOOL DaakLoadNotDownloaded\(NSError \*error\)/);
    // The message holds the domain and the code only.
    expect(share).toMatch(/reject\(@"E_LOAD", \[NSString stringWithFormat:@"E_LOAD:%@:%ld", error\.domain, \(long\)error\.code\], nil\)/);
  });

  it('discardPickedCopy deletes only a slot below daak-send', () => {
    const body = objcMethod('discardPickedCopy');
    expect(body).toMatch(/DaakDiscardSendSlot\(/);
    expect(share).toMatch(/static void DaakDiscardSendSlot\(/);
  });

  it('does not widen the makeThumbnail roots', () => {
    const at = share.indexOf('static NSString *DaakThumbResolve(');
    expect(at).toBeGreaterThan(-1);
    const resolve = share.slice(at, share.indexOf('\n}\n', at));
    expect(resolve).toMatch(/daak\/downloads/);
    expect(resolve).not.toMatch(/daak-send/);
  });

  // Task 8: a staged photo has the token `provider:<uuid>`, not a path. The
  // shared UI calls makeThumbnail(token). Native decodes only a token that
  // pickMedia gave out in this process.
  it('makeThumbnail decodes only a token that pickMedia gave out', () => {
    const body = objcMethod('makeThumbnail');
    expect(body).toMatch(/DaakMediaTokenGiven\(/);
    expect(body).toMatch(/DaakThumbRenderToken\(/);
    expect(share).toMatch(/kMaxGivenTokens = 20000/);
    // pickMedia records each token that it gives out.
    expect(share).toMatch(/DaakMediaRememberTokens\(/);
    // The cache name is the SHA-256 of "token" + NUL + token.
    const at = share.indexOf('static NSString *DaakThumbTokenName(');
    expect(at).toBeGreaterThan(-1);
    const name = share.slice(at, share.indexOf('\n}\n', at));
    expect(name).toMatch(/@"token%C%@", \(unichar\)0/);
    expect(name).toMatch(/CC_SHA256\(/);
    // The token path asks the provider for a file only after the given check.
    const render = share.slice(share.indexOf('static void DaakThumbRenderToken('));
    expect(render.indexOf('DaakMediaProvider(')).toBeLessThan(render.indexOf('loadFileRepresentationForTypeIdentifier'));
  });

  // Pin: PHPicker runs out of process. The app needs no Photos entitlement
  // and no Photos usage text.
  it('adds no Photos entitlement and no Photos usage text', () => {
    expect(read('macos', 'Daak-macOS', 'Daak.entitlements')).not.toMatch(/photos-library/);
    expect(read('macos', 'Daak-macOS', 'Info.plist')).not.toMatch(/NSPhotoLibrary/);
  });
});
