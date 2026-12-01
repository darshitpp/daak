import React from 'react';
import { ScrollView } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { DeviceInfo, ThreadItem } from '@daak/core';
import { EngineProvider } from '../EngineContext';
import { fakeEngine } from '../testing/fakeEngine';
import { threadItem, threadPage } from '../testing/threadFixtures';
import { ToastProvider } from './Toast';
import { ThreadScreen } from '../screens/ThreadScreen';
import { Preview, extLabel, memoThumbs, previewKind, previewPath, visibleKeys } from './Preview';

const settle = (ms = 30) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

const photo = (p: Partial<ThreadItem> = {}): ThreadItem => threadItem({
  type: 'file', text: null, name: 'beach.jpg', size: 3_000_000, destPath: '/d/beach.jpg', ...p,
});

const peer: DeviceInfo = {
  deviceId: 'aa'.repeat(16), name: 'Pixel 9', addr: '', online: true, presence: 'online', paired: true,
};

const layout = (y: number, height: number) => ({ nativeEvent: { layout: { x: 0, y, width: 320, height } } });

describe('Preview', () => {
  afterEach(async () => { await settle(0); });

  it('previewKind maps extensions', () => {
    expect(previewKind('a.JPG')).toBe('image');
    expect(previewKind('a.heic')).toBe('image');
    expect(previewKind('clip.mov')).toBe('video');
    expect(previewKind('clip.3gp')).toBe('video');
    expect(previewKind('report.pdf')).toBe('file');
    expect(previewKind('photo.cr2')).toBe('file');
    expect(previewKind('noext')).toBe('file');
    expect(previewKind(null)).toBe('file');
  });

  it('the extension label is trimmed and cut', () => {
    expect(extLabel('report.pdf')).toBe('PDF');
    expect(extLabel('  report.pdf  ')).toBe('PDF');
    // A bidi mark and a control character from a peer name go away.
    expect(extLabel('report.p‮df‏')).toBe('PDF');
    expect(extLabel('a.\u0007zip\u0000')).toBe('ZIP');
    expect(extLabel(`a.${'x'.repeat(40)}`)).toBe('XXXX');
    expect(extLabel('archive.tar.gz')).toBe('GZ');
    expect(extLabel(null)).toBe('FILE');
    expect(extLabel('noext')).toBe('FILE');
    expect(extLabel('a.‮')).toBe('FILE');
  });

  it('a null result shows the extension tile', async () => {
    const make = jest.fn(async () => null);
    render(<Preview item={photo()} visible thumb={memoThumbs(make)} />);
    await settle();
    expect(make).toHaveBeenCalledWith('/d/beach.jpg');
    expect(screen.getByTestId('preview-tile')).toHaveTextContent('JPG');
    expect(screen.queryByTestId('preview-image')).toBeNull();
  });

  it('a path result shows the thumbnail image', async () => {
    const make = jest.fn(async () => '/cache/t1.jpg');
    render(<Preview item={photo()} visible thumb={memoThumbs(make)} />);
    await settle();
    expect(screen.getByTestId('preview-image').props.source).toEqual({ uri: 'file:///cache/t1.jpg' });
    expect(screen.queryByTestId('preview-tile')).toBeNull();
  });

  it('no call for an off-screen row', async () => {
    const make = jest.fn(async () => '/cache/t.jpg');
    render(<Preview item={photo()} visible={false} thumb={memoThumbs(make)} />);
    await settle();
    expect(make).not.toHaveBeenCalled();
    expect(screen.getByTestId('preview-tile')).toHaveTextContent('JPG');
  });

  it('no call for an off-screen row in the thread', async () => {
    const engine = fakeEngine([peer]);
    const near = photo({ transferId: 'c1'.repeat(16), name: 'near.jpg', destPath: '/d/near.jpg' });
    const far = photo({ transferId: 'c2'.repeat(16), name: 'far.jpg', destPath: '/d/far.jpg' });
    jest.spyOn(engine, 'listThread').mockResolvedValue(threadPage([near, far]));
    const make = jest.fn(async () => null);
    render(
      <EngineProvider engine={engine}>
        <ToastProvider>
          <ThreadScreen peerDeviceId={peer.deviceId} onBack={() => {}} makeThumbnail={make} />
        </ToastProvider>
      </EngineProvider>,
    );
    expect(await screen.findByText('near.jpg')).toBeTruthy();
    fireEvent(screen.UNSAFE_getAllByType(ScrollView)[0], 'layout', layout(0, 800));
    fireEvent(screen.getByTestId(`bubble-${near.transferId}:0`), 'layout', layout(100, 80));
    fireEvent(screen.getByTestId(`bubble-${far.transferId}:0`), 'layout', layout(5000, 80));
    await settle();
    expect(make).toHaveBeenCalledTimes(1);
    expect(make).toHaveBeenCalledWith('/d/near.jpg');
    // The reader scrolls down. The far row comes into view.
    fireEvent.scroll(screen.UNSAFE_getAllByType(ScrollView)[0], {
      nativeEvent: { contentOffset: { y: 4500 }, contentSize: { height: 6000 }, layoutMeasurement: { height: 800 } },
    });
    await settle();
    expect(make).toHaveBeenCalledTimes(2);
    expect(make).toHaveBeenLastCalledWith('/d/far.jpg');
  });

  it('no call for a quarantined item', async () => {
    const make = jest.fn(async () => '/cache/t.jpg');
    render(<Preview item={photo({ state: 'quarantined', destPath: '/held/beach.jpg' })} visible thumb={memoThumbs(make)} />);
    await settle();
    expect(make).not.toHaveBeenCalled();
    expect(screen.getByTestId('preview-tile')).toHaveTextContent('JPG');
  });

  it('no receiver call before done', async () => {
    const make = jest.fn(async () => '/cache/t.jpg');
    for (const state of ['pending', 'receiving', 'verifying', 'failed'] as const) {
      const { unmount } = render(<Preview item={photo({ state })} visible thumb={memoThumbs(make)} />);
      await settle(0);
      unmount();
    }
    expect(make).not.toHaveBeenCalled();
    // The sender has the file. A sent item that waits can show its preview.
    render(<Preview item={photo({ direction: 'out', state: 'pending', transferState: 'queued', destPath: null, sourcePath: '/stage/beach.jpg' })} visible thumb={memoThumbs(make)} />);
    await settle();
    expect(make).toHaveBeenCalledTimes(1);
  });

  it('a sent photo with a sourcePath gives a preview path', async () => {
    const item = photo({ direction: 'out', state: 'done', destPath: null, sourcePath: '/stage/beach.jpg' });
    expect(previewPath(item)).toBe('/stage/beach.jpg');
    const make = jest.fn(async () => '/cache/s.jpg');
    render(<Preview item={item} visible thumb={memoThumbs(make)} />);
    await settle();
    expect(make).toHaveBeenCalledWith('/stage/beach.jpg');
    expect(screen.getByTestId('preview-image')).toBeTruthy();
  });

  it('a received photo still uses destPath', () => {
    expect(previewPath(photo({ direction: 'in', state: 'done', sourcePath: '/other.jpg' }))).toBe('/d/beach.jpg');
  });

  it('a sent item with no sourcePath gives the tile', async () => {
    const item = photo({ direction: 'out', state: 'done', destPath: '/d/beach.jpg', sourcePath: null });
    expect(previewPath(item)).toBeNull();
    expect(previewPath({ ...item, sourcePath: undefined })).toBeNull();
    const make = jest.fn(async () => '/cache/s.jpg');
    render(<Preview item={item} visible thumb={memoThumbs(make)} />);
    await settle();
    expect(make).not.toHaveBeenCalled();
    expect(screen.getByTestId('preview-tile')).toHaveTextContent('JPG');
  });

  it('a sent item whose decode returns null shows the tile', async () => {
    const make = jest.fn(async () => null);
    render(<Preview item={photo({ direction: 'out', state: 'done', destPath: null, sourcePath: '/gone/beach.jpg' })} visible thumb={memoThumbs(make)} />);
    await settle();
    expect(make).toHaveBeenCalledWith('/gone/beach.jpg');
    expect(screen.getByTestId('preview-tile')).toHaveTextContent('JPG');
    expect(screen.queryByTestId('preview-image')).toBeNull();
  });

  it('a file that is not a photo or a video makes no call', async () => {
    const make = jest.fn(async () => '/cache/t.jpg');
    render(<Preview item={photo({ name: 'report.pdf', destPath: '/d/report.pdf' })} visible thumb={memoThumbs(make)} />);
    await settle();
    expect(make).not.toHaveBeenCalled();
    expect(screen.getByTestId('preview-tile')).toHaveTextContent('PDF');
  });

  it('no host function shows the tile only', async () => {
    render(<Preview item={photo()} visible />);
    await settle();
    expect(screen.getByTestId('preview-tile')).toHaveTextContent('JPG');
  });

  it('the memo decodes the same file once', async () => {
    const make = jest.fn(async () => '/cache/t.jpg');
    const thumb = memoThumbs(make);
    await Promise.all([thumb('/d/a.jpg', 10), thumb('/d/a.jpg', 10)]);
    expect(make).toHaveBeenCalledTimes(1);
    // A changed size is a changed file.
    await thumb('/d/a.jpg', 11);
    expect(make).toHaveBeenCalledTimes(2);
  });

  it('a folder of 5000 files makes no more calls than the visible rows', async () => {
    const ROW = 64;
    const VIEW = 800;
    const items = Array.from({ length: 5000 }, (_, i) => photo({ itemIndex: i, name: `p${i}.jpg`, destPath: `/d/p${i}.jpg` }));
    const boxes = new Map(items.map((it, i) => [`${it.transferId}:${it.itemIndex}`, { y: i * ROW, h: ROW }]));
    const seen = visibleKeys(boxes, 2000 * ROW, VIEW);
    const bound = Math.ceil(VIEW / ROW) + 1;
    expect(seen.size).toBeGreaterThan(0);
    expect(seen.size).toBeLessThanOrEqual(bound);
    const make = jest.fn(async () => null);
    const thumb = memoThumbs(make);
    render(
      <>
        {items.map((it) => (
          <Preview key={it.itemIndex} item={it} visible={seen.has(`${it.transferId}:${it.itemIndex}`)} thumb={thumb} />
        ))}
      </>,
    );
    await settle();
    expect(make.mock.calls.length).toBe(seen.size);
    expect(make.mock.calls.length).toBeLessThanOrEqual(bound);
  });

  it('a tap opens the larger view', async () => {
    const make = jest.fn(async () => '/cache/t.jpg');
    render(<Preview item={photo()} visible thumb={memoThumbs(make)} />);
    await settle();
    expect(screen.queryByTestId('preview-large')).toBeNull();
    fireEvent.press(screen.getByLabelText('Open the preview of beach.jpg'));
    expect(screen.getByTestId('preview-large-image').props.source).toEqual({ uri: 'file:///cache/t.jpg' });
    expect(screen.getByText('2.9 MB')).toBeTruthy();
  });

  it('the larger view uses the cleaned name in the title and the label', async () => {
    render(<Preview item={photo({ name: 'evil\u202Egpj.exe', destPath: '/d/x' })} visible />);
    fireEvent.press(screen.getByLabelText('Open the preview of evilgpj.exe'));
    expect(screen.getByText('evilgpj.exe')).toBeTruthy();
    expect(screen.queryByText('evil\u202Egpj.exe')).toBeNull();
  });

  it('a tap on a tile opens the larger tile with the name', async () => {
    render(<Preview item={photo({ name: 'report.pdf', destPath: '/d/report.pdf' })} visible />);
    fireEvent.press(screen.getByLabelText('Open the preview of report.pdf'));
    expect(screen.getByTestId('preview-large-tile')).toHaveTextContent('PDF');
  });
});
