import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

// The Android module unit tests run in CI. They read JUnit from mavenCentral
// only. A mavenLocal repository makes the result depend on the local
// machine, so no module build may declare it.
//
// Every assertion strips comment lines first. A comment can name the very
// strings under test, and a raw match would pass on a comment alone.
const repo = join(__dirname, '../../../../');
const stripComments = (s: string): string =>
  s
    .split('\n')
    .filter((l) => !/^\s*(#|\/\/)/.test(l))
    .join('\n');

// The Gradle project names come from the autolinking. `./gradlew projects`
// lists them as ':daak_<module directory>'.
const unitTestModules = ['rn-bgsched', 'rn-share', 'rn-fspaths', 'rn-notify'];

const ci = stripComments(readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8'));

// The text of one job: from its key line to the next job key line.
const jobText = (name: string): string => {
  const lines = ci.split('\n');
  const start = lines.findIndex((l) => l === `  ${name}:`);
  if (start < 0) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^ {2}\S/.test(l));
  return [lines[start], ...(end < 0 ? rest : rest.slice(0, end))].join('\n');
};

describe('the Android module unit tests in CI', () => {
  it('no module build uses mavenLocal', () => {
    const modules = readdirSync(join(repo, 'modules'));
    const offenders = modules.filter((m) => {
      let text = '';
      try {
        text = readFileSync(join(repo, 'modules', m, 'android/build.gradle'), 'utf8');
      } catch {
        return false;
      }
      return /mavenLocal/.test(stripComments(text));
    });
    expect(offenders).toEqual([]);
  });

  it('ci.yml has an android-unit job that runs testDebugUnitTest for the four modules', () => {
    const job = jobText('android-unit');
    expect(job).not.toBe('');
    expect(job).toMatch(/runs-on: ubuntu-latest/);
    expect(job).toMatch(/pnpm install --frozen-lockfile/);
    expect(job).toMatch(/working-directory: apps\/mobile\/android/);
    expect(job).toMatch(/JAVA_HOME_21_X64/);
    for (const m of unitTestModules) {
      expect(job).toContain(`:daak_${m}:testDebugUnitTest`);
    }
  });

  it('every uses: in ci.yml is pinned by a 40 character SHA', () => {
    const uses = ci.split('\n').filter((l) => /^\s*-?\s*uses:/.test(l));
    expect(uses.length).toBeGreaterThan(0);
    const unpinned = uses.filter((l) => !/uses:\s*[\w.-]+\/[\w./-]+@[0-9a-f]{40}(\s|$)/.test(l));
    expect(unpinned).toEqual([]);
  });

  it('the android-unit job sets timeout-minutes and persist-credentials false', () => {
    const job = jobText('android-unit');
    expect(job).toMatch(/^ {4}timeout-minutes: 30$/m);
    expect(job).toMatch(/persist-credentials: false/);
    expect(job).not.toMatch(/permissions:/);
  });
});
