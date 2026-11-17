import React from 'react';
import { FlatList } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { ThreadItem } from '@daak/core';
import { humanBytes } from '../screens/quarantine-facts';
import { pathsToThreadItems } from '../screens/thread-groups';
import { threadItem } from '../testing/threadFixtures';
import { cleanName, NAME_MAX } from './clean-name';
import { FileTree, FolderReview, TREE_FIRST_ROWS } from './FileTree';

const tree = (paths: { path: string; size: number }[]) => <FileTree items={pathsToThreadItems(paths)} maxHeight={320} />;

describe('cleanName', () => {
  it('a very long name is cut', () => {
    const long = `${'a'.repeat(300)}.txt`;
    const out = cleanName(long);
    expect(Array.from(out)).toHaveLength(NAME_MAX);
    expect(out.endsWith('…')).toBe(true);
    expect(cleanName('short.txt')).toBe('short.txt');
    expect(cleanName(null)).toBe('');
    // A cut never splits a surrogate pair.
    expect(cleanName('😀'.repeat(200)).includes('�')).toBe(false);
  });

  it('a name with a right-to-left mark is cleaned', () => {
    // "invoice‮gpj.exe" reads as "invoiceexe.jpg" without the clean.
    expect(cleanName('invoice‮gpj.exe')).toBe('invoicegpj.exe');
    expect(cleanName('a‏b‎c؜d⁦e⁩f​g h\u0000i\u001Fj\u007Fk')).toBe('abcdefghijk');
    // U+2029, the paragraph separator. The Android NotifyText removes the same set.
    expect(cleanName('a\u2029b\u2028c\u061Cd')).toBe('abcd');
  });

  it('the tree row shows the cleaned and cut name', () => {
    const long = `${'b'.repeat(300)}.txt`;
    render(tree([{ path: 'evil‮gpj.exe', size: 1 }, { path: long, size: 1 }]));
    expect(screen.getByText('evilgpj.exe')).toBeTruthy();
    expect(screen.getByText(cleanName(long))).toBeTruthy();
  });
});

describe('FileTree', () => {
  it('a name that is empty after the clean shows a placeholder', () => {
    // A folder name of only hidden characters, a file name of only hidden
    // characters, and a path with a trailing slash (an empty file name).
    render(tree([
      { path: '\u202E\u200F/a.txt', size: 1 },
      { path: '\u200B\u202E', size: 1 },
      { path: 'docs/', size: 1 },
    ]));
    expect(screen.getByText('folder/')).toBeTruthy();
    expect(screen.getByLabelText('Folder folder')).toBeTruthy();
    expect(screen.getAllByText('file')).toHaveLength(2);
    expect(screen.getByText('a.txt')).toBeTruthy();
  });

  it('the sub line of a row has one line', () => {
    render(tree([{ path: 'a.txt', size: 1 }, { path: 'sub/b.txt', size: 2 }]));
    expect(screen.getByText('1 B').props.numberOfLines).toBe(1);
    expect(screen.getByText('1 file').props.numberOfLines).toBe(1);
  });

  it('a 5000-file folder renders at most the window size', () => {
    const paths = Array.from({ length: 5000 }, (_, i) => ({ path: `big/f${String(i).padStart(4, '0')}.bin`, size: 10 }));
    render(tree(paths));
    const rendered = screen.queryAllByTestId(/^folder-file-/).length;
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThanOrEqual(TREE_FIRST_ROWS);
    const list = screen.UNSAFE_getByType(FlatList);
    // The list has a row for each file, but it renders only a window of them.
    expect(list.props.data).toHaveLength(5001);
    expect(list.props.initialNumToRender).toBe(TREE_FIRST_ROWS);
    expect(typeof list.props.getItemLayout).toBe('function');
  });

  it('collapsing hides them', () => {
    render(tree([{ path: 'sub/a.txt', size: 1 }, { path: 'sub/deeper/b.txt', size: 1 }, { path: 'top.txt', size: 1 }]));
    expect(screen.getByText('a.txt')).toBeTruthy();
    fireEvent.press(screen.getByTestId('folder-dir-sub'));
    expect(screen.queryByText('a.txt')).toBeNull();
    expect(screen.queryByText('b.txt')).toBeNull();
    expect(screen.getByText('top.txt')).toBeTruthy();
    expect(screen.getByTestId('folder-dir-sub').props.accessibilityState).toEqual({ expanded: false });
  });

  it('expanding a folder shows its children', () => {
    render(tree([{ path: 'sub/a.txt', size: 1 }, { path: 'sub/deeper/b.txt', size: 1 }]));
    fireEvent.press(screen.getByTestId('folder-dir-sub'));
    expect(screen.queryByText('a.txt')).toBeNull();
    fireEvent.press(screen.getByTestId('folder-dir-sub'));
    expect(screen.getByText('a.txt')).toBeTruthy();
    expect(screen.getByText('b.txt')).toBeTruthy();
    expect(screen.getByTestId('folder-dir-sub').props.accessibilityState).toEqual({ expanded: true });
  });

  it('a row shows the extension tile, the name, and the size', () => {
    render(tree([{ path: 'doc/report.pdf', size: 4096 }]));
    expect(screen.getByText('PDF')).toBeTruthy();
    expect(screen.getByText('report.pdf')).toBeTruthy();
    expect(screen.getByText(humanBytes(4096))).toBeTruthy();
    expect(screen.getByText('1 file')).toBeTruthy();
  });

  it('a tap on a file preview opens the larger view', () => {
    render(tree([{ path: 'report.pdf', size: 1 }]));
    fireEvent.press(screen.getByLabelText('Open the preview of report.pdf'));
    expect(screen.getByTestId('preview-large-tile')).toHaveTextContent('PDF');
  });

  it('only a viewable photo row asks for a thumbnail', async () => {
    const items = pathsToThreadItems([{ path: 'a.jpg', size: 1 }, { path: 'b.jpg', size: 1 }], '/copies/album');
    const thumb = jest.fn(async () => null);
    render(<FileTree items={items} maxHeight={320} thumb={thumb} />);
    expect(thumb).not.toHaveBeenCalled();
    const list = screen.UNSAFE_getByType(FlatList);
    const first = list.props.data[0];
    await act(async () => {
      list.props.onViewableItemsChanged({ viewableItems: [{ item: first, key: first.key, index: 0, isViewable: true }], changed: [] });
    });
    expect(thumb).toHaveBeenCalledTimes(1);
    expect(thumb).toHaveBeenCalledWith('/copies/album/a.jpg', 1);
  });

  it('a quarantined child asks for no thumbnail when it is on screen', async () => {
    const held: ThreadItem = threadItem({
      type: 'file', text: null, name: 'x.jpg', size: 1, destPath: '/d/x.jpg', state: 'quarantined',
      group: { name: 'album', rel: 'x.jpg', files: 1, bytes: 1 },
    });
    const thumb = jest.fn(async () => '/cache/t.jpg');
    render(<FileTree items={[held]} maxHeight={320} thumb={thumb} />);
    const list = screen.UNSAFE_getByType(FlatList);
    await act(async () => {
      list.props.onViewableItemsChanged({ viewableItems: list.props.data.map((item: { key: string }, index: number) => ({ item, key: item.key, index, isViewable: true })), changed: [] });
    });
    expect(thumb).not.toHaveBeenCalled();
    expect(screen.getByText('JPG')).toBeTruthy();
  });
});

describe('FolderReview', () => {
  it('the sheet without a file list keeps the count and size view', () => {
    render(<FolderReview name="album" count={42} bytes={380 * 1024 * 1024} />);
    expect(screen.getByText('album')).toBeTruthy();
    expect(screen.getByText(`42 files · ${humanBytes(380 * 1024 * 1024)}`)).toBeTruthy();
    expect(screen.queryByTestId('file-tree')).toBeNull();
  });

  it('the sheet says how many files it shows when the list is cut', () => {
    const files = [{ path: 'a.txt', size: 1 }, { path: 'b.txt', size: 2 }];
    const { rerender } = render(<FolderReview name="album" count={5000} bytes={3} files={files} />);
    expect(screen.getByText('Showing the first 2 of 5000 files')).toBeTruthy();
    expect(screen.getByText('Showing the first 2 of 5000 files').props.numberOfLines).toBe(1);
    rerender(<FolderReview name="album" count={2} bytes={3} files={files} />);
    expect(screen.queryByText(/Showing the first/)).toBeNull();
  });

  it('a shut folder review hides its tree, and a tap on the name opens it', () => {
    const onToggle = jest.fn();
    const files = [{ path: 'a.txt', size: 1 }];
    const { rerender } = render(<FolderReview name="album" count={1} bytes={1} files={files} open={false} onToggle={onToggle} />);
    expect(screen.queryByTestId('file-tree')).toBeNull();
    expect(screen.getByText('▸')).toBeTruthy();
    fireEvent.press(screen.getByTestId('review-folder-album'));
    expect(onToggle).toHaveBeenCalledTimes(1);
    rerender(<FolderReview name="album" count={1} bytes={1} files={files} open onToggle={onToggle} />);
    expect(screen.getByTestId('file-tree')).toBeTruthy();
    expect(screen.getByText('▾')).toBeTruthy();
  });

  it('the sheet with a file list shows the tree', () => {
    render(<FolderReview name="album" count={2} bytes={3} files={[{ path: 'a.txt', size: 1 }, { path: 'sub/b.txt', size: 2 }]} root="/copies/album" />);
    expect(screen.getByText('2 files · 3 B')).toBeTruthy();
    expect(screen.getByTestId('file-tree')).toBeTruthy();
    expect(screen.getByText('a.txt')).toBeTruthy();
    expect(screen.getByText('sub/')).toBeTruthy();
  });
});
