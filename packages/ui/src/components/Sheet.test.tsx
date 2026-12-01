import React from 'react';
import { BackHandler, Modal, StyleSheet, Text, View } from 'react-native';
import { fireEvent, render, screen, within } from '@testing-library/react-native';
import { Sheet, SheetProvider } from './Sheet';
import { colors } from '../theme';

// react-native-macos 0.83 compiles the whole Fabric Modal host view out
// (`#if !TARGET_OS_OSX`). A Modal on the Mac crashed the app when a pairing was
// removed. The sheet must not use it on any platform.
it('does not use the react-native Modal', () => {
  render(<Sheet open title="T" onClose={() => {}} />);
  expect(screen.UNSAFE_queryByType(Modal)).toBeNull();
  render(
    <SheetProvider>
      <Sheet open title="T2" onClose={() => {}} />
    </SheetProvider>,
  );
  expect(screen.UNSAFE_queryByType(Modal)).toBeNull();
});

describe('with a SheetProvider', () => {
  const page = (open: boolean, body = 'body') => (
    <SheetProvider>
      <View testID="page">
        <Sheet open={open} title="Host sheet" onClose={() => {}}>
          <Text>{body}</Text>
        </Sheet>
      </View>
    </SheetProvider>
  );

  it('draws the sheet in the host, outside the page that asked for it', () => {
    render(page(true));
    expect(screen.getByText('Host sheet')).toBeTruthy();
    // A sheet inside a scrolling page would cover only the scrolled content.
    expect(within(screen.getByTestId('page')).queryByText('Host sheet')).toBeNull();
  });

  it('removes the sheet from the host when it closes', () => {
    const view = render(page(true));
    expect(screen.getByText('Host sheet')).toBeTruthy();
    view.rerender(page(false));
    expect(screen.queryByText('Host sheet')).toBeNull();
  });

  it('shows a changed body while the sheet stays open', () => {
    const view = render(page(true, 'first'));
    expect(screen.getByText('first')).toBeTruthy();
    view.rerender(page(true, 'second'));
    expect(screen.getByText('second')).toBeTruthy();
    expect(screen.queryByText('first')).toBeNull();
  });

  it('a sheet opened from inside a sheet draws over it, and the first sheet comes back when it closes', () => {
    // The larger preview opens from a row inside the folder sheet.
    function Inner() {
      const [open, setOpen] = React.useState(false);
      return (
        <>
          <Text onPress={() => setOpen(true)}>open inner</Text>
          <Sheet open={open} title="Inner sheet" onClose={() => setOpen(false)} />
        </>
      );
    }
    render(
      <SheetProvider>
        <Sheet open title="Outer sheet" onClose={() => {}}>
          <Inner />
        </Sheet>
      </SheetProvider>,
    );
    fireEvent.press(screen.getByText('open inner'));
    expect(screen.getByText('Inner sheet')).toBeTruthy();
    expect(screen.getByText('Outer sheet')).toBeTruthy();
    fireEvent.press(screen.getAllByLabelText('Close')[1]);
    expect(screen.queryByText('Inner sheet')).toBeNull();
    expect(screen.getByText('Outer sheet')).toBeTruthy();
  });

  it('removes the sheet when the page that asked for it goes away', () => {
    // The provider stays mounted; only the page unmounts (a route change).
    const tree = (showPage: boolean) => (
      <SheetProvider>
        {showPage ? <Sheet open title="Host sheet" onClose={() => {}} /> : null}
      </SheetProvider>
    );
    const view = render(tree(true));
    expect(screen.getByText('Host sheet')).toBeTruthy();
    view.rerender(tree(false));
    expect(screen.queryByText('Host sheet')).toBeNull();
  });
});

it('closes on the Android back button while open, and not while closed', () => {
  const handlers: Array<() => boolean> = [];
  const spy = jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_e, h) => {
    handlers.push(h as () => boolean);
    return { remove: () => { handlers.splice(handlers.indexOf(h as () => boolean), 1); } };
  });
  const onClose = jest.fn();
  const view = render(<Sheet open title="T" onClose={onClose} />);
  expect(handlers).toHaveLength(1);
  expect(handlers[0]()).toBe(true);
  expect(onClose).toHaveBeenCalledTimes(1);
  view.rerender(<Sheet open={false} title="T" onClose={onClose} />);
  expect(handlers).toHaveLength(0);
  spy.mockRestore();
});

it('renders the title, the body, and the actions when open', () => {
  render(<Sheet open title="Unpair Pixel?" onClose={() => {}} actions={<Text>act</Text>}><Text>body</Text></Sheet>);
  expect(screen.getByText('Unpair Pixel?')).toBeTruthy();
  expect(screen.getByText('body')).toBeTruthy();
  expect(screen.getByText('act')).toBeTruthy();
});

it('renders nothing when closed', () => {
  render(<Sheet open={false} title="Hidden" onClose={() => {}} />);
  expect(screen.queryByText('Hidden')).toBeNull();
});

it('closes from the close button and from the scrim', () => {
  const onClose = jest.fn();
  render(<Sheet open title="T" onClose={onClose} />);
  fireEvent.press(screen.getByLabelText('Close'));
  // The scrim is a sibling of the sheet, which sets `accessibilityViewIsModal`,
  // so React Native Testing Library hides it from an accessibility query by
  // default. The press still has to work.
  fireEvent.press(screen.getByTestId('sheet-scrim', { includeHiddenElements: true }));
  expect(onClose).toHaveBeenCalledTimes(2);
});


// Design add-sheet.html `.sheet`, `.grab`, `.sheet-title`, and `.scrim`: the plain sheet of the Add menu.
describe('the plain sheet', () => {
  const flat = (el: { props: { style?: unknown } }): Record<string, unknown> => StyleSheet.flatten(el.props.style as never) ?? {};
  const all = { includeHiddenElements: true };

  it('has a grab handle, no close button, and the scrim still closes it', () => {
    const onClose = jest.fn();
    render(<Sheet open variant="plain" title="Add" onClose={onClose}><Text>rows</Text></Sheet>);
    expect(screen.queryByLabelText('Close')).toBeNull();
    expect(flat(screen.getByTestId('sheet-grab'))).toMatchObject({
      width: 36, height: 4, borderRadius: 4, backgroundColor: colors.meta, marginTop: 4, marginBottom: 8, alignSelf: 'center',
    });
    const scrim = screen.getByTestId('sheet-scrim', all);
    expect(scrim.props.accessibilityLabel).toBe('Close sheet');
    fireEvent.press(scrim);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('uses the design padding, border, scrim, and title values', () => {
    render(<Sheet open variant="plain" title="Add" onClose={() => {}}><Text>rows</Text></Sheet>);
    expect(flat(screen.getByTestId('sheet-body'))).toMatchObject({
      paddingTop: 8, paddingHorizontal: 16, paddingBottom: 12, borderTopWidth: 1, borderTopColor: colors.border, gap: 0,
    });
    expect(flat(screen.getByTestId('sheet-scrim-back', all))).toMatchObject({ backgroundColor: 'rgba(28, 28, 28, 0.45)' });
    expect(flat(screen.getByText('Add'))).toMatchObject({
      fontSize: 20, fontWeight: '600', letterSpacing: -0.2, lineHeight: 24, paddingTop: 8, paddingBottom: 12,
    });
  });

  it('the default sheet keeps its close button', () => {
    render(<Sheet open title="T" onClose={() => {}} />);
    expect(screen.getByLabelText('Close')).toBeTruthy();
    expect(screen.queryByTestId('sheet-grab')).toBeNull();
  });
});
