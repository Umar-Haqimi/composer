import { lineEditCommand } from "@braccato/insync/commands/line-edits";
import { retimeSyncWord } from "@braccato/insync/commands/sync";
import type { LineUpdate, LyricLine } from "@braccato/insync/line";
import { manualBackgroundWordEdit } from "@braccato/insync/line-lane-word-edits";
import { shiftWords } from "@braccato/insync/line-shift";
import type { SyncGranularity } from "@braccato/insync/line-sync-progress";
import { backgroundText } from "@braccato/insync/line-text";
import { withoutSplitCharacter } from "@braccato/insync/split-character-text";
import { useCallback, useMemo } from "react";
import { type BackgroundGesture, commitBackgroundGesture } from "@/domain/sync/background-gesture";
import {
  backgroundPassProgress,
  backgroundResumeTime,
  backgroundSkipTarget,
  backgroundSlots,
  firstBackgroundCursor,
  isBackgroundPassComplete,
  previousBackgroundSlot,
  retreatBackgroundCursor,
} from "@/domain/sync/background-pass";
import { toastEarlyTap, triggerPulse } from "@/hooks/sync-gesture-feedback";
import { useBackgroundSyncCursor } from "@/hooks/useBackgroundSyncCursor";
import { requestPlayback } from "@/lib/sync-count-in";
import { livePlaybackTime, useAudioStore } from "@/stores/audio";
import { useProjectStore } from "@/stores/project";
import { useSettingsStore } from "@/stores/settings";
import type { SyncState } from "@/utils/sync-helpers";

// -- Types --------------------------------------------------------------------

interface UseBackgroundSyncHandlersProps {
  lines: LyricLine[];
  granularity: SyncGranularity;
  editMode: boolean;
  setSyncState: React.Dispatch<React.SetStateAction<SyncState>>;
  setShowPulse: (show: boolean) => void;
  setIsPlaying: (playing: boolean) => void;
}

// -- Functions ----------------------------------------------------------------

// Taps go through the shared-timing copy, so a template line's background lands on every placed instance.
function commitBackgroundWrite(updates: readonly LineUpdate[], label: string): void {
  useProjectStore.getState().commit(lineEditCommand({ command: "sync gesture", args: [label] }, () => updates));
}

// -- Hook ---------------------------------------------------------------------

// The background pass mirrors the lead pass's gesture surface, so the Sync panel
// swaps one handler set for the other and keeps a single keyboard and pointer path.
function useBackgroundSyncHandlers({
  lines,
  granularity,
  editMode,
  setSyncState,
  setShowPulse,
  setIsPlaying,
}: UseBackgroundSyncHandlersProps) {
  const seekTo = useAudioStore((s) => s.seekTo);
  const { pass, cursor, splitChar, moveTo, recordCommit } = useBackgroundSyncCursor(lines, granularity);
  const isComplete = isBackgroundPassComplete(lines, cursor);

  const runGesture = useCallback(
    (gesture: BackgroundGesture): boolean => {
      const time = livePlaybackTime();
      const commit = commitBackgroundGesture(lines, gesture, { cursor, time, granularity, pass, splitChar });
      if (!commit) return false;
      const before = useProjectStore.getState();
      commitBackgroundWrite(commit.lineUpdates, `background ${gesture}`);
      const after = useProjectStore.getState().lines;
      // A tap on the timing a word already holds writes nothing and adds no undo step, but still moves on.
      if (after === before.lines) moveTo(commit.nextCursor);
      else recordCommit(cursor, before.history[before.historyIndex], commit.nextCursor);
      toastEarlyTap(commit.clampedTo);
      const { skipToNextBackgroundLine, redoPreroll } = useSettingsStore.getState();
      const finishedLine = commit.nextCursor.lineIndex !== cursor.lineIndex;
      if (skipToNextBackgroundLine && finishedLine && !editMode && useAudioStore.getState().isPlaying) {
        const target = backgroundSkipTarget(after, commit.nextCursor, granularity, splitChar, time, redoPreroll);
        if (target !== null) seekTo(target);
      }
      return true;
    },
    [lines, cursor, granularity, pass, splitChar, editMode, seekTo, moveTo, recordCommit],
  );

  const handleTap = useCallback(() => {
    if (runGesture("tap")) triggerPulse(setShowPulse);
  }, [runGesture, setShowPulse]);
  const handleHoldStart = useCallback(() => void runGesture("hold-start"), [runGesture]);
  const handleHoldEnd = useCallback(() => {
    if (runGesture("hold-end")) triggerPulse(setShowPulse);
  }, [runGesture, setShowPulse]);
  const handleHoldTap = useCallback(() => {
    if (runGesture("hold-tap")) triggerPulse(setShowPulse);
  }, [runGesture, setShowPulse]);

  const seekBefore = useCallback(
    (time: number) => seekTo(Math.max(0, time - useSettingsStore.getState().redoPreroll)),
    [seekTo],
  );

  const handleStartSync = useCallback(() => {
    const start = isComplete ? firstBackgroundCursor(lines, pass) : cursor;
    moveTo(start);
    const resume = backgroundResumeTime(lines, start, granularity, splitChar);
    if (resume !== null) seekBefore(resume);
    setSyncState((prev) => ({ ...prev, isActive: true }));
    return requestPlayback();
  }, [isComplete, lines, pass, cursor, granularity, splitChar, moveTo, seekBefore, setSyncState]);

  const handleReset = useCallback(() => {
    setIsPlaying(false);
    moveTo(firstBackgroundCursor(lines, pass));
    setSyncState((prev) => ({ ...prev, isActive: false }));
  }, [lines, pass, moveTo, setIsPlaying, setSyncState]);

  // Edit mode treats a click as a scrub for auditioning, so playback is left alone there.
  const jumpTo = useCallback(
    (next: typeof cursor, time: number | null) => {
      if (pass.includes(next.lineIndex)) moveTo(next);
      if (time === null) return;
      if (editMode) return seekTo(time);
      setIsPlaying(false);
      seekBefore(time);
    },
    [pass, editMode, moveTo, seekTo, seekBefore, setIsPlaying],
  );

  const handleJumpToLine = useCallback(
    (lineIndex: number) => {
      const next = { lineIndex, wordIndex: 0 };
      jumpTo(next, backgroundResumeTime(lines, next, granularity, splitChar));
    },
    [lines, granularity, splitChar, jumpTo],
  );

  const handleJumpToBgWord = useCallback(
    (lineIndex: number, wordIndex: number) => {
      const line = lines[lineIndex];
      const word = line && backgroundSlots(line, splitChar)[wordIndex];
      if (!word) return;
      jumpTo({ lineIndex, wordIndex: granularity === "word" ? wordIndex : 0 }, word.begin);
    },
    [lines, granularity, splitChar, jumpTo],
  );

  const handleNudgeLastSynced = useCallback(
    (delta: number) => {
      const previous = retreatBackgroundCursor(lines, pass, cursor, granularity, splitChar);
      const line = lines[previous.lineIndex];
      if (previous === cursor || !line) return;
      if (granularity === "word") {
        const target = { lineId: line.id, track: "bg" as const, wordIndex: previous.wordIndex };
        const duration = useAudioStore.getState().duration;
        useProjectStore.getState().commit(retimeSyncWord(target, "begin", { by: delta }, duration));
        return;
      }
      const words = shiftWords(backgroundSlots(line, splitChar), delta);
      const updates = manualBackgroundWordEdit(line, words, splitChar);
      commitBackgroundWrite([{ id: line.id, updates }], "background nudge");
    },
    [lines, pass, cursor, granularity, splitChar],
  );

  const currentLine = lines[cursor.lineIndex];
  const currentWord = useMemo(() => {
    if (!currentLine) return undefined;
    if (granularity === "line") {
      const text = backgroundText(currentLine, splitChar);
      return text && withoutSplitCharacter(text, splitChar);
    }
    return backgroundSlots(currentLine, splitChar)[cursor.wordIndex]?.text.trim();
  }, [currentLine, granularity, splitChar, cursor.wordIndex]);

  return {
    handleTap,
    handleHoldStart,
    handleHoldEnd,
    handleHoldTap,
    handleStartSync,
    handleReset,
    handleJumpToLine,
    handleJumpToBgWord,
    handleNudgeLastSynced,
    cursor,
    isComplete,
    currentWord,
    pass,
    progress: backgroundPassProgress(lines, pass, cursor, granularity, splitChar),
    lastSyncedTime: previousBackgroundSlot(lines, pass, cursor, granularity, splitChar)?.begin,
  };
}

// -- Exports ------------------------------------------------------------------

export { useBackgroundSyncHandlers };
