import { readFileSync } from 'fs';
import { join } from 'path';

// Without a SheetProvider a Sheet draws in place. A photo preview then covers
// its own bubble on the phone. DaakUiApp mounts one for the desktop. The phone
// shell uses AppShell, so it must mount one too.
describe('the phone shell', () => {
  it('mounts SheetProvider round the app shell', () => {
    const src = readFileSync(join(__dirname, '..', 'App.tsx'), 'utf8');
    expect(src).toMatch(/import \{[^}]*\bSheetProvider\b[^}]*\} from '@daak\/ui'/);
    expect(src).toMatch(/<SheetProvider>[\s\S]*<AppShell[\s\S]*<\/SheetProvider>/);
  });
});
