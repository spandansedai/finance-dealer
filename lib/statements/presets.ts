/**
 * @file lib/statements/presets.ts
 * @description Saved column mappings ("eSewa", "Khalti"...) for spreadsheet imports.
 *
 * A preset holds only header names and choices such as "day first"; never any
 * statement data. Signed-in presets are kept in this browser's localStorage.
 * Guest presets live in memory only and reset on refresh, like the rest of
 * guest mode.
 */

import type { MappingPreset } from './sheetMapping';

const STORAGE_KEY = 'financeDealer.importPresets.v1';
let guestPresets: MappingPreset[] = [];

function isPreset(value: unknown): value is MappingPreset {
  const p = value as MappingPreset;
  return (
    !!p &&
    typeof p.name === 'string' &&
    (p.amountMode === 'split' || p.amountMode === 'single') &&
    (p.dayOrder === 'dmy' || p.dayOrder === 'mdy') &&
    !!p.columns &&
    typeof p.columns === 'object'
  );
}

export function loadPresets(isGuest: boolean): MappingPreset[] {
  if (isGuest) return [...guestPresets];
  if (typeof window === 'undefined') return [];
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(isPreset) : [];
  } catch {
    return [];
  }
}

function store(isGuest: boolean, presets: MappingPreset[]): MappingPreset[] {
  if (isGuest) {
    guestPresets = presets;
  } else {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(presets));
    } catch {
      // Storage full or blocked: the preset just won't be remembered.
    }
  }
  return [...presets];
}

/** Save (or replace, matching the name case-insensitively) a preset. Returns the new list. */
export function savePreset(isGuest: boolean, preset: MappingPreset): MappingPreset[] {
  const others = loadPresets(isGuest).filter((p) => p.name.toLowerCase() !== preset.name.toLowerCase());
  return store(isGuest, [...others, preset].sort((a, b) => a.name.localeCompare(b.name)));
}

export function deletePreset(isGuest: boolean, name: string): MappingPreset[] {
  return store(isGuest, loadPresets(isGuest).filter((p) => p.name !== name));
}
