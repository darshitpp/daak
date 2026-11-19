import React from 'react';
import { View } from 'react-native';
import { colors } from '../theme';

// The outline icons of the design add-sheet.html sprite (#i-photo, #i-file,
// #i-folder, #i-right). react-native-svg is not a dependency, so each icon is
// View elements at the design geometry (viewBox 24, stroke 1.75).
const STROKE = 1.75;

type IconProps = { size?: number; color?: string; testID?: string };

/** #i-photo: a frame, a sun, and a hill line. */
export function PhotoIcon({ size = 22, color = colors.fg, testID }: IconProps) {
  const k = size / 24;
  return (
    <View testID={testID} style={{ width: size, height: size }}>
      <View style={{ position: 'absolute', left: 3 * k, top: 4 * k, width: 18 * k, height: 16 * k, borderWidth: STROKE, borderColor: color, borderRadius: 2 * k, overflow: 'hidden' }}>
        <View style={{ position: 'absolute', left: 4 * k, top: 4 * k, width: 3 * k, height: 3 * k, borderRadius: 1.5 * k, borderWidth: STROKE, borderColor: color }} />
        {/* The hill: the line from 21,16 to 7,20 of the design, cut by the frame. */}
        <View style={{ position: 'absolute', left: 3 * k, top: 10 * k, width: 16 * k, height: STROKE, backgroundColor: color, transform: [{ rotate: '-45deg' }] }} />
      </View>
    </View>
  );
}

/** #i-file: a page with a folded corner. */
export function FileIcon({ size = 22, color = colors.fg, testID }: IconProps) {
  const k = size / 24;
  return (
    <View testID={testID} style={{ width: size, height: size }}>
      <View style={{ position: 'absolute', left: 5 * k, top: 3 * k, width: 14 * k, height: 18 * k, borderWidth: STROKE, borderColor: color, borderRadius: 2 * k, borderTopRightRadius: 5 * k }} />
      <View style={{ position: 'absolute', left: 14 * k - STROKE / 2, top: 3 * k, width: 5 * k, height: 5 * k, borderLeftWidth: STROKE, borderBottomWidth: STROKE, borderColor: color }} />
    </View>
  );
}

/** #i-folder: a tab on top of a body. */
export function FolderIcon({ size = 22, color = colors.fg, testID }: IconProps) {
  const k = size / 24;
  return (
    <View testID={testID} style={{ width: size, height: size }}>
      <View style={{ position: 'absolute', left: 3 * k, top: 5 * k, width: 8 * k, height: 4 * k, borderWidth: STROKE, borderBottomWidth: 0, borderColor: color, borderTopLeftRadius: 2 * k, borderTopRightRadius: 2 * k }} />
      <View style={{ position: 'absolute', left: 3 * k, top: 7 * k, width: 18 * k, height: 12 * k, borderWidth: STROKE, borderColor: color, borderRadius: 2 * k }} />
    </View>
  );
}

/** #i-right: a chevron that points right. */
export function ChevronRightIcon({ size = 18, color = colors.meta, testID }: IconProps) {
  const k = size / 24;
  return (
    <View testID={testID} style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      <View style={{ width: 8.5 * k, height: 8.5 * k, marginRight: 3 * k, borderTopWidth: STROKE, borderRightWidth: STROKE, borderColor: color, transform: [{ rotate: '45deg' }] }} />
    </View>
  );
}
