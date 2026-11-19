// Wave 4 fix round 1: the popover focus path. `ReactNativeElement.focus()` on a
// View sends no command while the flag `enableImperativeFocus` is off. The
// helper sends the View command 'focus' itself, through `codegenNativeCommands`.
describe('focusNative', () => {
  it('sends the View command focus to the given view, and ignores a missing view', () => {
    const focus = jest.fn();
    let options: { supportedCommands: readonly string[] } | undefined;
    jest.isolateModules(() => {
      jest.doMock('react-native', () => ({
        codegenNativeCommands: (o: { supportedCommands: readonly string[] }) => {
          options = o;
          return { focus };
        },
      }));
      const { focusNative } = require('./focusNative') as typeof import('./focusNative');
      const view = {};
      focusNative(view);
      expect(focus).toHaveBeenCalledWith(view);
      focusNative(null);
      expect(focus).toHaveBeenCalledTimes(1);
    });
    expect(options?.supportedCommands).toEqual(['focus']);
  });

  it('loads where react-native has no codegenNativeCommands (the desktop test mock)', () => {
    jest.isolateModules(() => {
      jest.doMock('react-native', () => ({}));
      const { focusNative } = require('./focusNative') as typeof import('./focusNative');
      expect(() => focusNative({})).not.toThrow();
    });
  });

  it('a renderer error does not break the screen', () => {
    jest.isolateModules(() => {
      jest.doMock('react-native', () => ({
        codegenNativeCommands: () => ({ focus: () => { throw new Error('no renderer'); } }),
      }));
      const { focusNative } = require('./focusNative') as typeof import('./focusNative');
      expect(() => focusNative({})).not.toThrow();
    });
  });
});
