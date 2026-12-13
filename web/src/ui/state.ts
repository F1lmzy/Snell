import { useCallback, useMemo, useRef, useState } from 'react';
import {
  applyRecipe,
  defaultSettings,
  resetToRecipe,
  setOverride,
  swapStock,
} from '../presets/resolve';
import type { EditorSettings, LensSettings, OverrideKey } from '../presets/types';

const HISTORY_LIMIT = 30;

export interface EditorHistory {
  settings: EditorSettings;
  revision: number;
  canUndo: boolean;
  canRedo: boolean;
  customized: boolean;
  /** Live-drag update: no history entry. */
  nudge: (fn: (s: EditorSettings) => EditorSettings) => void;
  /** Committed update: one undo entry (coalesces a preceding nudge). */
  commit: (fn: (s: EditorSettings) => EditorSettings) => void;
  undo: () => void;
  redo: () => void;
  replaceAll: (s: EditorSettings) => void;
}

export function useEditorHistory(customizedFlag: (s: EditorSettings) => boolean): EditorHistory {
  const [settings, setSettings] = useState<EditorSettings>(() => defaultSettings());
  const [revision, setRevision] = useState(1);
  const past = useRef<EditorSettings[]>([]);
  const future = useRef<EditorSettings[]>([]);
  const nudged = useRef<EditorSettings | null>(null);

  const nudge = useCallback((fn: (s: EditorSettings) => EditorSettings) => {
    if (nudged.current === null) {
      // Remember the pre-drag state so commit() can push a single entry.
    }
    setSettings((s) => {
      if (nudged.current === null) nudged.current = s;
      return fn(s);
    });
    setRevision((r) => r + 1);
  }, []);

  const commit = useCallback((fn: (s: EditorSettings) => EditorSettings) => {
    setSettings((s) => {
      const base = nudged.current ?? s;
      nudged.current = null;
      past.current.push(base);
      if (past.current.length > HISTORY_LIMIT) past.current.shift();
      future.current = [];
      return fn(base);
    });
    setRevision((r) => r + 1);
  }, []);

  const undo = useCallback(() => {
    setSettings((s) => {
      const prev = past.current.pop();
      if (!prev) return s;
      future.current.push(s);
      nudged.current = null;
      return prev;
    });
    setRevision((r) => r + 1);
  }, []);

  const redo = useCallback(() => {
    setSettings((s) => {
      const next = future.current.pop();
      if (!next) return s;
      past.current.push(s);
      nudged.current = null;
      return next;
    });
    setRevision((r) => r + 1);
  }, []);

  const replaceAll = useCallback((s: EditorSettings) => {
    past.current = [];
    future.current = [];
    nudged.current = null;
    setSettings(s);
    setRevision((r) => r + 1);
  }, []);

  const memoized = useMemo(
    () => ({
      settings,
      revision,
      canUndo: past.current.length > 0,
      canRedo: future.current.length > 0,
      customized: customizedFlag(settings),
      nudge,
      commit,
      undo,
      redo,
      replaceAll,
    }),
    [settings, revision, nudge, commit, undo, redo, replaceAll, customizedFlag],
  );
  return memoized;
}

export function commitRecipe(history: EditorHistory, recipeId: string) {
  history.commit((s) => applyRecipe(s, recipeId));
}

export function commitStock(history: EditorHistory, stockId: string) {
  history.commit((s) => swapStock(s, stockId));
}

export function commitReset(history: EditorHistory) {
  history.commit((s) => resetToRecipe(s));
}

export function commitOverride(history: EditorHistory, key: OverrideKey, value: number | null) {
  history.commit((s) => setOverride(s, key, value));
}

export function commitQuick(
  history: EditorHistory,
  patch: Partial<Pick<EditorSettings, 'exposureEv' | 'warmth' | 'strength'>>,
) {
  history.commit((s) => ({ ...s, ...patch }));
}

export function commitLens(history: EditorHistory, patch: Partial<LensSettings>) {
  history.commit((s) => ({ ...s, lens: { ...s.lens, ...patch } }));
}
