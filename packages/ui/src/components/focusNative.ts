import { codegenNativeCommands } from 'react-native';

/**
 * Sends the View command `focus` to a host view. On react-native-macos the
 * view then becomes the first responder of the window
 * (`RCTViewComponentView.mm`, `handleCommand:` and `focus`), so its
 * `onKeyDown` gets the keys. `ref.focus()` on a View sends no command while
 * the flag `enableImperativeFocus` is off (`ReactNativeElement.focus`).
 * The view must be `focusable`. Best effort: an error changes nothing.
 */
type ViewCommands = { focus: (view: never) => void };
// Made at the first call, so a host or a test whose react-native has no
// `codegenNativeCommands` can still load this module.
let commands: ViewCommands | null = null;

export function focusNative(view: unknown): void {
  if (view == null) return;
  try {
    commands ??= codegenNativeCommands<ViewCommands>({ supportedCommands: ['focus'] });
    commands.focus(view as never);
  } catch {
    // See above.
  }
}
