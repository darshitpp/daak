import React from 'react';
import { View, type ViewStyle } from 'react-native';
import { colors } from '../theme';

// The outline icons of the design add-sheet.html sprite (#i-photo, #i-file,
// #i-folder, #i-right, #i-lock). react-native-svg is not a dependency, so each
// icon is View elements at the design geometry (viewBox 24, stroke 1.75). A
// box border is centred on the path, as an SVG stroke is. A straight path
// segment is a bar that turns to the angle of the segment.
const STROKE = 1.75;

type IconProps = { size?: number; color?: string; testID?: string };

/** The helpers of one icon: `k` is the scale from the viewBox to points. */
function geometry(size: number, color: string) {
  const k = size / 24;
  const sw = STROKE * k;
  /** A box from x1,y1 to x2,y2. Its borders sit on the path lines. */
  const box = (x1: number, y1: number, x2: number, y2: number, style: ViewStyle): ViewStyle => ({
    position: 'absolute',
    left: x1 * k - sw / 2,
    top: y1 * k - sw / 2,
    width: (x2 - x1) * k + sw,
    height: (y2 - y1) * k + sw,
    borderColor: color,
    ...style,
  });
  /** A bar from x1,y1 to x2,y2, with round caps. */
  const line = (x1: number, y1: number, x2: number, y2: number): ViewStyle => {
    const len = Math.hypot(x2 - x1, y2 - y1) * k + sw;
    const deg = Math.round((Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI);
    return {
      position: 'absolute',
      left: ((x1 + x2) / 2) * k - len / 2,
      top: ((y1 + y2) / 2) * k - sw / 2,
      width: len,
      height: sw,
      borderRadius: sw / 2,
      backgroundColor: color,
      transform: [{ rotate: `${deg}deg` }],
    };
  };
  return { k, sw, box, line };
}

/** #i-photo: a frame (3,4 18x16), a sun (9,10 r1.5), and the peak 7,20 16,11 21,16. */
export function PhotoIcon({ size = 22, color = colors.fg, testID }: IconProps) {
  const { k, sw, box, line } = geometry(size, color);
  return (
    <View testID={testID} style={{ width: size, height: size }}>
      <View style={box(3, 4, 21, 20, { borderWidth: sw, borderRadius: 2 * k + sw / 2 })} />
      <View style={box(7.5, 8.5, 10.5, 11.5, { borderWidth: sw, borderRadius: 1.5 * k + sw / 2 })} />
      <View style={line(7, 20, 16, 11)} />
      <View style={line(16, 11, 21, 16)} />
    </View>
  );
}

/** #i-file: a page with the top right corner cut on the diagonal 14,3 19,8, and the fold. */
export function FileIcon({ size = 22, color = colors.fg, testID }: IconProps) {
  const { k, sw, box, line } = geometry(size, color);
  const r = 2 * k + sw / 2;
  return (
    <View testID={testID} style={{ width: size, height: size }}>
      {/* The left side, the top to x 14, and the bottom to x 14. */}
      <View style={box(5, 3, 14, 21, { borderLeftWidth: sw, borderTopWidth: sw, borderBottomWidth: sw, borderTopLeftRadius: r, borderBottomLeftRadius: r })} />
      {/* The right side from y 8, and the rest of the bottom. */}
      <View style={box(14, 8, 19, 21, { borderRightWidth: sw, borderBottomWidth: sw, borderBottomRightRadius: r })} />
      <View style={line(14, 3, 19, 8)} />
      {/* The fold: 14,3 down to 14,8, then to 19,8. */}
      <View style={box(14, 3, 19, 8, { borderLeftWidth: sw, borderBottomWidth: sw })} />
    </View>
  );
}

/** #i-folder: the tab 3,5 to 9,5, the slope to 11,7, and the body to 21,19. */
export function FolderIcon({ size = 22, color = colors.fg, testID }: IconProps) {
  const { k, sw, box, line } = geometry(size, color);
  const r = 2 * k + sw / 2;
  return (
    <View testID={testID} style={{ width: size, height: size }}>
      {/* The left part: the tab top, the left side, and the bottom to x 9. */}
      <View style={box(3, 5, 9, 19, { borderLeftWidth: sw, borderTopWidth: sw, borderBottomWidth: sw, borderTopLeftRadius: r, borderBottomLeftRadius: r })} />
      <View style={line(9, 5, 11, 7)} />
      {/* The right part: the body top from x 11, the right side, and the bottom. */}
      <View style={box(11, 7, 21, 19, { borderTopWidth: sw, borderRightWidth: sw, borderBottomWidth: sw, borderTopRightRadius: r, borderBottomRightRadius: r })} />
      <View style={box(9, 19, 11, 19, { height: sw, backgroundColor: color })} />
    </View>
  );
}

/** #i-right: the chevron 9,6 15,12 9,18. */
export function ChevronRightIcon({ size = 18, color = colors.meta, testID }: IconProps) {
  const { line } = geometry(size, color);
  return (
    <View testID={testID} style={{ width: size, height: size }}>
      <View style={line(9, 6, 15, 12)} />
      <View style={line(15, 12, 9, 18)} />
    </View>
  );
}

/** #i-lock: the body 5,11 14x9 and the shackle 8,11 up to the arc of radius 4. */
export function LockIcon({ size = 14, color = colors.muted, testID }: IconProps) {
  const { k, sw, box } = geometry(size, color);
  const arc = 4 * k + sw / 2;
  return (
    <View testID={testID} style={{ width: size, height: size }}>
      <View style={box(8, 4, 16, 11, { borderLeftWidth: sw, borderTopWidth: sw, borderRightWidth: sw, borderTopLeftRadius: arc, borderTopRightRadius: arc })} />
      <View style={box(5, 11, 19, 20, { borderWidth: sw, borderRadius: 2 * k + sw / 2 })} />
    </View>
  );
}
