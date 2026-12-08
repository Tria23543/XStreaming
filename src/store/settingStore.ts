import {storage} from './mmkv';
import {debugFactory} from '../utils/debug';
const log = debugFactory('settingStore');

const STORE_KEY = 'user.settings';

type DisplayOptions = {
  sharpness: number;
  saturation: number;
  contrast: number;
  brightness: number;
};

export type Settings = {
  locale: string;
  resolution: number;
  xhome_bitrate_mode: string;
  xhome_bitrate: number | string;
  xcloud_bitrate_mode: string;
  xcloud_bitrate: number | string;
  audio_bitrate_mode: string;
  audio_bitrate: number | string;
  preferred_game_language: string;
  force_region_ip: string;
  signaling_home: string;
  signaling_cloud: string;
  codec: string;
  show_performance: boolean;
  performance_style: boolean;
  vibration: boolean;
  vibration_mode: string;
  rumble_intensity: number;
  gamepad_kernal: string;
  dead_zone: number;
  edge_compensation: number;
  video_format: string;
  show_virtual_gamead: boolean;
  virtual_gamepad_opacity: number;
  custom_virtual_gamepad: string;
  display_options: DisplayOptions;
  ipv6: boolean;
  power_on: boolean;
  theme: string;
};

const defaultSettings: Settings = {
  locale: 'en',
  resolution: 720,
  xhome_bitrate_mode: 'auto',
  xhome_bitrate: 20,
  xcloud_bitrate_mode: 'auto',
  xcloud_bitrate: 20,
  audio_bitrate_mode: 'auto',
  audio_bitrate: 20,
  preferred_game_language: 'en-US',
  // P2-07: the region spoof is opt-in only — the default is now ''
  // (no spoofed IP). Existing stored settings are unaffected: a
  // stored value always wins over this default on merge.
  force_region_ip: '',
  signaling_home: '',
  signaling_cloud: '',
  codec: '',
  show_performance: true,
  performance_style: true,
  vibration: true,
  vibration_mode: 'Native',
  rumble_intensity: 3,
  gamepad_kernal: 'Native',
  dead_zone: 0.1,
  edge_compensation: 0,
  video_format: '',
  show_virtual_gamead: true,
  virtual_gamepad_opacity: 0.6,
  custom_virtual_gamepad: '',
  ipv6: false,
  power_on: false,
  display_options: {
    sharpness: 5,
    saturation: 100,
    contrast: 100,
    brightness: 100,
  },
  theme: 'dark',
};

// P3-09: parsed-settings cache, keyed by the raw stored string. The
// old getSettings() re-parsed the JSON on every call — including
// during renders — so this module remembers the last raw string and
// its parsed result and hands the SAME object back while the stored
// string is unchanged. Callers must treat the result as read-only
// (the long-standing rule for this store); saveSettings invalidates
// the cache, and the no-stored-value path still returns a fresh
// defaults copy every time.
let lastRaw: string | null | undefined;
let lastParsed: Settings | null = null;

export const saveSettings = (settings: Settings) => {
  log.info('SaveSettings:', settings);
  const totalSettings = Object.assign({}, defaultSettings, settings);
  // P5-16: a stringify/storage failure must not crash the caller.
  try {
    storage.set(STORE_KEY, JSON.stringify(totalSettings));
  } catch (e) {
    log.info('saveSettings failed:', (e && (e as any).message) || e);
  }
  // Invalidate the parsed cache: the next getSettings() re-reads.
  lastRaw = undefined;
  lastParsed = null;
  // P3-09: App.tsx subscribes to this dedicated theme key only, so a
  // settings save that does not change the theme no longer re-renders
  // the whole app. Written whenever saveSettings runs with a theme.
  try {
    if (typeof totalSettings.theme === 'string') {
      storage.set('user.theme', totalSettings.theme);
    }
  } catch (e) {
    log.info('saveSettings theme key failed:', (e && (e as any).message) || e);
  }
};

// P5-03: per-field type sanitisation. A stored field is accepted only
// when its type matches the default's type; anything else falls back
// to the default for that field alone (one corrupt field must not
// break the whole settings object — or the token layer reading it).
const sanitiseField = (value: any, fallback: any): any => {
  if (typeof fallback === 'string') {
    return typeof value === 'string' ? value : fallback;
  }
  if (typeof fallback === 'boolean') {
    return typeof value === 'boolean' ? value : fallback;
  }
  if (typeof fallback === 'number') {
    // The bitrate fields are typed number|string: accept a finite
    // number or a numeric string for any number-defaulted field.
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (
      typeof value === 'string' &&
      value.trim() !== '' &&
      Number.isFinite(Number(value))
    ) {
      return value;
    }
    return fallback;
  }
  return fallback;
};

const sanitiseSettings = (stored: any): Settings => {
  const result: any = {...defaultSettings};
  (Object.keys(defaultSettings) as (keyof Settings)[]).forEach(key => {
    if (key === 'display_options') {
      return;
    }
    if (stored && Object.prototype.hasOwnProperty.call(stored, key)) {
      result[key] = sanitiseField(stored[key], (defaultSettings as any)[key]);
    }
  });
  // display_options is held to the same per-field rule.
  const storedOptions =
    stored &&
    stored.display_options &&
    typeof stored.display_options === 'object' &&
    !Array.isArray(stored.display_options)
      ? stored.display_options
      : {};
  const mergedOptions: any = {...defaultSettings.display_options};
  (Object.keys(defaultSettings.display_options) as (keyof DisplayOptions)[]).forEach(
    key => {
      if (Object.prototype.hasOwnProperty.call(storedOptions, key)) {
        mergedOptions[key] = sanitiseField(
          storedOptions[key],
          (defaultSettings.display_options as any)[key],
        );
      }
    },
  );
  result.display_options = mergedOptions;
  return result as Settings;
};

export const getSettings = (): Settings => {
  let settings = storage.getString(STORE_KEY);
  // P3-09 cache hit: same raw string -> same parsed object.
  if (settings && lastParsed && lastRaw === settings) {
    return lastParsed;
  }
  if (!settings) {
    // A copy, never the shared object itself (the nested
    // display_options copied too): a caller mutating the returned
    // object must not corrupt the defaults for the whole session.
    // This is the same rule gamepadStore's getSettings follows.
    return {
      ...defaultSettings,
      display_options: {...defaultSettings.display_options},
    };
  }
  try {
    const _settings = JSON.parse(settings) as Settings;
    // A stored string/array is not a settings object: Object.assign
    // would merge its index keys into the result. Degrade to the
    // defaults copy, like the parse-failure path below.
    if (
      !_settings ||
      typeof _settings !== 'object' ||
      Array.isArray(_settings)
    ) {
      return {
        ...defaultSettings,
        display_options: {...defaultSettings.display_options},
      };
    }
    // P5-03: merge through the per-field sanitiser instead of a raw
    // Object.assign, so a wrongly-typed stored field falls back to
    // its default instead of poisoning every reader.
    const merged = sanitiseSettings(_settings);
    lastRaw = settings;
    lastParsed = merged;
    return merged;
  } catch {
    return {
      ...defaultSettings,
      display_options: {...defaultSettings.display_options},
    };
  }
};
