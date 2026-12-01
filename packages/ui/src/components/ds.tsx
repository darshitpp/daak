import React, { useState } from 'react';
import type { DeviceInfo } from '@daak/core';
import { Pressable, Text, View, type TextStyle, type ViewStyle } from 'react-native';
import { colors, ui } from '../theme';
import { deviceStatus } from '../state/store';
export { Wordmark } from './Wordmark';

/**
 * The handful of shapes the Open Design markup uses more than once. Not a
 * component library: eight elements that would otherwise be the same eight
 * lines of View+Text in every screen.
 */

export function Btn({ onPress, label, accessibilityLabel, variant = 'quiet', block, disabled, testID, style, labelStyle, size }: {
  onPress: () => void;
  label: string;
  /** A reader label when the visible label is not enough. Defaults to `label`. */
  accessibilityLabel?: string;
  variant?: 'primary' | 'quiet' | 'ghost' | 'danger';
  block?: boolean;
  disabled?: boolean;
  testID?: string;
  style?: ViewStyle;
  /** Extra label style, for a screen that follows a mock button size. */
  labelStyle?: TextStyle;
  /** The design `btn-sm`. Smaller padding and label than the default `btn`. */
  size?: 'sm';
}) {
  const tone =
    variant === 'primary' ? ui.btnPrimary
    : variant === 'ghost' ? ui.btnGhost
    : variant === 'danger' ? ui.btnDanger
    : ui.btnQuiet;
  // `.btn-quiet:hover`: a 0.04 wash. Only a pointer (macOS) sends the hover events.
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      testID={testID}
      disabled={disabled}
      onPress={onPress}
      onHoverIn={variant === 'quiet' ? () => setHovered(true) : undefined}
      onHoverOut={variant === 'quiet' ? () => setHovered(false) : undefined}
      style={({ pressed }) => [
        ui.btn,
        tone,
        size === 'sm' ? ui.btnSm : null,
        block ? ui.btnBlock : null,
        disabled ? ui.btnDisabled : null,
        hovered && !disabled ? { backgroundColor: colors.hover } : null,
        pressed ? ui.pressed : null,
        style,
      ]}
    >
      <Text
        style={[
          variant === 'primary' ? { color: colors.onAccent } : size === 'sm' ? ui.btnLabelSm : ui.btnLabel,
          labelStyle,
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * The status dot plus its word. The word is not decoration: the token amber
 * measures 1.75:1 on cream, so a dot alone would be invisible, and every state
 * has to survive a greyscale screenshot anyway.
 */
export function Status({ tone, label, testID }: { tone: 'ok' | 'warn' | 'off'; label: string; testID?: string }) {
  const fill = tone === 'ok' ? colors.ok : tone === 'warn' ? colors.warn : colors.meta;
  return (
    <View style={ui.statusRow}>
      <View style={[ui.dot, { backgroundColor: fill }]} testID={testID} />
      <Text style={ui.statusTxt}>{label}</Text>
    </View>
  );
}

/** Three states, because the engine has three and two of them are not offline. */
export function devicePresence(online: boolean | undefined): { tone: 'ok' | 'warn' | 'off'; label: string } {
  if (online === true) return { tone: 'ok', label: 'On this network' };
  if (online === false) return { tone: 'off', label: 'Not on this network' };
  return { tone: 'warn', label: 'Ready when connected' };
}

/** The word for "this phone" or "this Mac". A prop, because ui has no platform check. */
export type DeviceNoun = 'phone' | 'Mac';

export interface PeerPresenceView {
  tone: 'ok' | 'warn' | 'off';
  label: string;
  /** Sort order: 0 online, 1 away, 2 offline, 3 unknown. */
  rank: 0 | 1 | 2 | 3;
}

/**
 * The paired-device status word. `presence` wins over `online`: `away` has
 * `online === true` and must still read "Away". An engine without `presence`
 * keeps the old reading of `online`. A paired device with `online === false`
 * reads "Not on this network" whatever its presence says (`deviceStatus`).
 */
export function presenceOf(d: Pick<DeviceInfo, 'presence' | 'online'>): PeerPresenceView {
  switch (d.presence === undefined ? undefined : deviceStatus(d)) {
    case 'online':
      return { tone: 'ok', label: 'On this network', rank: 0 };
    case 'away':
      return { tone: 'warn', label: 'Away', rank: 1 };
    case 'offline':
      return { tone: 'off', label: 'Not on this network', rank: 2 };
    default: {
      const legacy = devicePresence(d.online);
      return { ...legacy, rank: d.online === true ? 0 : d.online === false ? 2 : 3 };
    }
  }
}

/** Online first, then away, then offline, then by name. */
export function byPresence(a: DeviceInfo, b: DeviceInfo): number {
  return presenceOf(a).rank - presenceOf(b).rank || deviceLabel(a).localeCompare(deviceLabel(b));
}

/** A paired device with no label has the name ''. Show the id prefix, not a blank row. */
export function deviceLabel(d: Pick<DeviceInfo, 'name' | 'deviceId'>): string {
  const name = d.name.trim();
  return name === '' ? 'Device ' + d.deviceId.slice(0, 8) : name;
}

export function Avatar({ letter }: { letter: string }) {
  return (
    <View style={ui.avatar}>
      <Text style={ui.avatarLetter}>{letter.slice(0, 1).toUpperCase()}</Text>
    </View>
  );
}

export function Note({ title, body, tone = 'plain', testID, accessibilityLabel, icon }: {
  title?: string;
  body: string;
  tone?: 'plain' | 'ok' | 'warn' | 'err';
  testID?: string;
  /** A reader label. Defaults to the title. A test id is never a label. */
  accessibilityLabel?: string;
  /** A replacement for the tone dot. The note draws the dot when this is absent. */
  icon?: React.ReactNode;
}) {
  const fill =
    tone === 'ok' ? ui.noteOk : tone === 'warn' ? ui.noteWarn : tone === 'err' ? ui.noteErr : null;
  const dot = tone === 'ok' ? colors.ok : tone === 'warn' ? colors.warnInk : tone === 'err' ? colors.err : colors.meta;
  return (
    <View style={[ui.note, fill]} testID={testID} accessibilityLabel={accessibilityLabel ?? title}>
      {icon ?? <View style={[ui.dot, { backgroundColor: dot }, ui.noteDot]} />}
      <View style={ui.fill}>
        {title ? <Text style={ui.noteTtl}>{title}</Text> : null}
        <Text style={ui.noteTxt}>{body}</Text>
      </View>
    </View>
  );
}

export function Empty({ title, body, action }: { title: string; body: string; action?: React.ReactNode }) {
  return (
    <View style={ui.empty}>
      <Text style={ui.h3}>{title}</Text>
      <Text style={ui.muted}>{body}</Text>
      {action}
    </View>
  );
}

export function Section({ title, testID, children }: { title: string; testID?: string; children: React.ReactNode }) {
  return (
    <View style={ui.stack} testID={testID}>
      <Text style={ui.sectionT}>{title}</Text>
      {children}
    </View>
  );
}

export function ProgressBar({ pct, failed }: { pct: number; failed?: boolean }) {
  return (
    <View style={ui.barTrack}>
      <View style={[ui.barFill, { width: `${Math.max(0, Math.min(100, pct))}%` }, failed ? { backgroundColor: colors.err } : null]} />
    </View>
  );
}

