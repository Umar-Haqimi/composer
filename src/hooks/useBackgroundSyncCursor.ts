import type { LyricLine } from "@braccato/insync/line";
import type { SyncGranularity } from "@braccato/insync/line-sync-progress";
import type { SyncCursor } from "@braccato/insync/sync-cursor";
import { useCallback, useMemo, useState } from "react";
import { backgroundPassLineIndices, clampBackgroundCursor } from "@/domain/sync/background-pass";
import { useProjectStore } from "@/stores/project";
import { useSettingsStore } from "@/stores/settings";

// -- Types --------------------------------------------------------------------

interface StoredBackgroundCursor {
  cursor: SyncCursor;
  entry: object | undefined;
}

// -- State --------------------------------------------------------------------

// History entries are immutable snapshots that undo and redo only re-point to,
// so each entry remembers where the background cursor stood when it was the
// current step. Undo from anywhere (toolbar, Timeline, shortcut) then lands the
// cursor back on the tap it removed.
const cursorByEntry = new WeakMap<object, SyncCursor>();

function currentEntry(): object | undefined {
  const { history, historyIndex } = useProjectStore.getState();
  return history[historyIndex];
}

// -- Hook ---------------------------------------------------------------------

function useBackgroundSyncCursor(lines: readonly LyricLine[], granularity: SyncGranularity) {
  const groups = useProjectStore((s) => s.groups);
  const splitChar = useSettingsStore((s) => s.splitCharacter);
  const entry = useProjectStore((s) => s.history[s.historyIndex]);
  const pass = useMemo(() => backgroundPassLineIndices(lines, groups, splitChar), [lines, groups, splitChar]);
  const [stored, setStored] = useState<StoredBackgroundCursor>({
    cursor: { lineIndex: 0, wordIndex: 0 },
    entry: undefined,
  });

  const remembered = entry === stored.entry || !entry ? undefined : cursorByEntry.get(entry);
  const raw = remembered ?? stored.cursor;
  const cursor = useMemo(
    () => clampBackgroundCursor(lines, pass, raw, granularity, splitChar),
    [lines, pass, raw, granularity, splitChar],
  );

  const moveTo = useCallback((next: SyncCursor) => setStored({ cursor: next, entry: currentEntry() }), []);

  const recordCommit = useCallback((before: SyncCursor, beforeEntry: object | undefined, next: SyncCursor) => {
    const afterEntry = currentEntry();
    if (beforeEntry) cursorByEntry.set(beforeEntry, before);
    if (afterEntry) cursorByEntry.set(afterEntry, next);
    setStored({ cursor: next, entry: afterEntry });
  }, []);

  return { pass, cursor, splitChar, moveTo, recordCommit };
}

// -- Exports ------------------------------------------------------------------

export { useBackgroundSyncCursor };
