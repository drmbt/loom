import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { mediaPlayhead, type MediaTransportValues } from "@domain/media/transport.ts";
import type { MovieFeed } from "@/tests/headless/render-harness.ts";
import { scaleFilter, type PictureFit } from "./ffmpeg.ts";

/**
 * VN162 — a timeline-locked Movie File In, decoded offline. Under the lock the media position
 * is a function of the frame (`mediaPlayhead`, §V436), and a seek shows the frame whose
 * interval holds that position (VNB19: playback pauses on the target and waits for the
 * decoded frame), so render frame `f` shows source frame `floor(position × rate)`. One ffmpeg
 * process streams frames forward from where it was started; a jump backwards or far ahead
 * restarts it at the new frame. Nothing is held but the current frame.
 */

export interface MovieFacts {
  readonly rate: number;
  readonly duration: number;
  readonly frames: number;
}

export function probeMovie(path: string): MovieFacts {
  const result = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate,avg_frame_rate,nb_frames,duration:format=duration", "-of", "json", path]);
  if (result.status !== 0) throw new Error(`ffprobe ${path}: ${result.stderr.toString().trim()}`);
  const json = JSON.parse(result.stdout.toString()) as { streams?: { r_frame_rate?: string; avg_frame_rate?: string; nb_frames?: string; duration?: string }[]; format?: { duration?: string } };
  const stream = json.streams?.[0];
  if (stream === undefined) throw new Error(`${path} has no video stream.`);
  const ratio = (text: string | undefined): number => {
    const [num, den] = (text ?? "").split("/").map(Number);
    return num !== undefined && den !== undefined && den > 0 ? num / den : Number(text);
  };
  const rate = ratio(stream.avg_frame_rate) || ratio(stream.r_frame_rate);
  if (!(rate > 0)) throw new Error(`${path}: no frame rate.`);
  const duration = Number(stream.duration ?? json.format?.duration);
  if (!(duration > 0)) throw new Error(`${path}: no duration.`);
  const frames = Number(stream.nb_frames) > 0 ? Number(stream.nb_frames) : Math.max(1, Math.floor(duration * rate));
  return { rate, duration, frames };
}

/** One millionth of a frame, as `readTrackAtPlayhead` takes the floor past float error. */
const FRAME_EPSILON = 1e-6;

/** The source frame a timeline-locked movie shows at `timelineSeconds`, or null where it shows nothing. */
export function movieFrameAt(transport: MediaTransportValues, facts: MovieFacts, timelineSeconds: number): number | null {
  const head = mediaPlayhead(transport, timelineSeconds, facts.duration);
  if (!head.visible) return null;
  return Math.max(0, Math.min(facts.frames - 1, Math.floor(head.position * facts.rate + FRAME_EPSILON)));
}

/** How far ahead a reader steps forward rather than restarting at the frame. */
const MAX_SKIP = 90;

interface Reader {
  readonly process: ChildProcessByStdio<null, Readable, null>;
  /** The source frame the next read returns. */
  next: number;
  pending: Buffer[];
  pendingBytes: number;
  ended: boolean;
  wake: (() => void) | undefined;
}

export function movieFeed(path: string, size: readonly [number, number], fit: PictureFit, transport: MediaTransportValues, facts: MovieFacts, timelineSecondsOf: (index: number) => number): MovieFeed & { close(): void } {
  const frameBytes = size[0] * size[1] * 4;
  const blank = new Uint8Array(frameBytes);
  let reader: Reader | undefined;
  let shownFrame: number | null | undefined;
  let shown: Uint8Array = blank;

  const open = (from: number): Reader => {
    reader?.process.kill();
    const child = spawn("ffmpeg", ["-v", "error", "-nostdin", "-ss", String(from / facts.rate), "-i", path, "-an", "-fps_mode", "passthrough", "-vf", scaleFilter(size[0], size[1], fit), "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { stdio: ["ignore", "pipe", "inherit"] });
    const opened: Reader = { process: child, next: from, pending: [], pendingBytes: 0, ended: false, wake: undefined };
    child.stdout.on("data", (chunk: Buffer) => {
      opened.pending.push(chunk);
      opened.pendingBytes += chunk.length;
      opened.wake?.();
    });
    child.stdout.on("end", () => {
      opened.ended = true;
      opened.wake?.();
    });
    reader = opened;
    return opened;
  };

  const readOne = async (from: Reader): Promise<Uint8Array | null> => {
    while (from.pendingBytes < frameBytes && !from.ended) await new Promise<void>((resolve) => (from.wake = resolve));
    from.wake = undefined;
    if (from.pendingBytes < frameBytes) return null;
    const joined = from.pending.length === 1 ? (from.pending[0] as Buffer) : Buffer.concat(from.pending);
    const frame = new Uint8Array(joined.subarray(0, frameBytes));
    const rest = joined.subarray(frameBytes);
    from.pending = rest.length === 0 ? [] : [rest];
    from.pendingBytes = rest.length;
    from.next += 1;
    return frame;
  };

  return {
    async frame(index) {
      const wanted = movieFrameAt(transport, facts, timelineSecondsOf(index));
      if (wanted === shownFrame) return shown;
      shownFrame = wanted;
      if (wanted === null) return (shown = blank);
      let current = reader;
      if (current === undefined || wanted < current.next || wanted > current.next + MAX_SKIP) current = open(wanted);
      let frame: Uint8Array | null = null;
      while (current.next <= wanted) {
        frame = await readOne(current);
        if (frame === null) break;
      }
      // past the decodable end: hold the last frame read
      if (frame !== null) shown = frame;
      return shown;
    },
    close() {
      reader?.process.kill();
      reader = undefined;
    },
  };
}
