import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// JUnit tests the pure rule (ReceivedNameTest.kt). This gate reads the Android
// source of rn-fspaths and checks that each name goes through it before the system sees it.

const dir = join(__dirname, '..', '..', 'rn-fspaths', 'android/src/main/java/dev/darshit/daak/fspaths');
const module = readFileSync(join(dir, 'DaakFsPathsModule.kt'), 'utf8');


describe('Android received file names', () => {
  it('saveDocument and saveOne pick a free name before resolver.insert', () => {
    const doc = module.slice(module.indexOf('private fun saveDocument('));
    const one = module.slice(module.indexOf('private fun saveOne('));
    for (const body of [doc, one]) {
      const free = body.indexOf('ReceivedName.free(');
      const insert = body.indexOf('resolver.insert(');
      expect(free).toBeGreaterThanOrEqual(0);
      expect(insert).toBeGreaterThan(free);
    }
  });

  it('moveReceivedFiles picks a free name before createDocument', () => {
    const body = module.slice(module.indexOf('override fun moveReceivedFiles('));
    const free = body.indexOf('ReceivedName.free(src.name)');
    const create = body.indexOf('DocumentsContract.createDocument(resolver, parent');
    expect(free).toBeGreaterThanOrEqual(0);
    expect(create).toBeGreaterThan(free);
    expect(body).toMatch(/guessMime\(name\), name\)/);
  });

  it('the MediaStore lookup binds its arguments', () => {
    expect(module).toMatch(/DISPLAY_NAME\} = \? AND \$\{MediaStore\.MediaColumns\.RELATIVE_PATH\} IN \(\?, \?\)/);
    expect(module).toMatch(/arrayOf\(name, bare, "\$bare\/"\)/);
  });

  it('apk maps to the package archive type', () => {
    expect(module).toMatch(/"apk" -> "application\/vnd\.android\.package-archive"/);
  });
});
