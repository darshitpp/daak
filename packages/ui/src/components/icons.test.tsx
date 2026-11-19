import React from 'react';
import { StyleSheet, View } from 'react-native';
import { render, screen } from '@testing-library/react-native';
import { ChevronRightIcon, FileIcon, FolderIcon, LockIcon, PhotoIcon } from './icons';

// The icons follow the design sprite of add-sheet.html (viewBox 24). A stroke
// segment is a View bar, turned to the angle of the path segment.
type Style = { left?: number; top?: number; width?: number; height?: number; transform?: { rotate?: string }[] };
const bars = (): Style[] =>
  screen.UNSAFE_getAllByType(View)
    .map((v) => (StyleSheet.flatten(v.props.style) ?? {}) as Style)
    .filter((s) => s.transform?.some((t) => t.rotate !== undefined));
const angles = () => bars().map((s) => s.transform?.find((t) => t.rotate)?.rotate);

it('the photo icon draws the peak 7,20 to 16,11 to 21,16 as two bars', () => {
  render(<PhotoIcon size={24} />);
  expect(angles().sort()).toEqual(['-45deg', '45deg']);
  // The bar centres are the segment midpoints: 11.5,15.5 and 18.5,13.5.
  const mid = bars().map((s) => [(s.left ?? 0) + (s.width ?? 0) / 2, (s.top ?? 0) + (s.height ?? 0) / 2].map((n) => Math.round(n * 10) / 10));
  expect(mid).toEqual(expect.arrayContaining([[11.5, 15.5], [18.5, 13.5]]));
});

it('the folder icon has a sloped tab side and no top line under the tab', () => {
  render(<FolderIcon size={24} />);
  // The slope 9,5 to 11,7.
  expect(angles()).toEqual(['45deg']);
  // No bordered View has its top edge at y = 7 left of x = 11.
  const under = screen.UNSAFE_getAllByType(View)
    .map((v) => (StyleSheet.flatten(v.props.style) ?? {}) as Style & { borderTopWidth?: number })
    .filter((s) => (s.borderTopWidth ?? 0) > 0 && (s.top ?? -1) > 5.5 && (s.top ?? -1) < 7.5 && (s.left ?? 99) < 10);
  expect(under).toHaveLength(0);
});

it('the file icon cuts the top right corner on the diagonal 14,3 to 19,8', () => {
  render(<FileIcon size={24} />);
  expect(angles()).toEqual(['45deg']);
});

it('the chevron is centred on x = 12, as the path 9,6 15,12 9,18', () => {
  render(<ChevronRightIcon size={24} />);
  const centres = bars().map((s) => (s.left ?? 0) + (s.width ?? 0) / 2);
  expect(centres).toHaveLength(2);
  centres.forEach((c) => expect(c).toBeCloseTo(12, 5));
  expect(angles().sort()).toEqual(['135deg', '45deg']);
});

it('the lock icon renders at 14 points', () => {
  render(<LockIcon size={14} testID="lock" />);
  expect(StyleSheet.flatten(screen.getByTestId('lock').props.style)).toMatchObject({ width: 14, height: 14 });
});
