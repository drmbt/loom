/**
 * VN162 — which runs render a set of target frames (stills, sheet cells). Each target is
 * preceded by `warm` unseen frames, as a seek into playback lands with history behind it.
 * Targets close enough together share one run: stepping the gap costs less than opening a
 * device and compiling again, which is worth about `RESTART_FRAMES` frames.
 */

export const RESTART_FRAMES = 60;

export interface Segment {
  /** First timeline frame stepped. */
  readonly start: number;
  /** Frames stepped. */
  readonly count: number;
  /** Timeline frames read back, ascending. */
  readonly capture: readonly number[];
}

export function planSegments(targets: readonly number[], warm: number, restart = RESTART_FRAMES): Segment[] {
  const sorted = [...new Set(targets)].sort((a, b) => a - b);
  const segments: Segment[] = [];
  let current: { start: number; capture: number[] } | undefined;
  for (const frame of sorted) {
    if (current !== undefined && frame - (current.capture[current.capture.length - 1] as number) <= warm + restart) {
      current.capture.push(frame);
      continue;
    }
    if (current !== undefined) segments.push(close(current));
    current = { start: Math.max(0, frame - warm), capture: [frame] };
  }
  if (current !== undefined) segments.push(close(current));
  return segments;
}

function close(run: { start: number; capture: number[] }): Segment {
  return { start: run.start, count: (run.capture[run.capture.length - 1] as number) - run.start + 1, capture: run.capture };
}
