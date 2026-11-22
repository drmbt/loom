import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { newKey, newLane, serializeAutomation } from "@domain/automation/model.ts";
import { serializeProjectDocument } from "@domain/project/serialize.ts";
import { testDocument, testSettings } from "@domain/project/test-support.ts";
import type { GraphDocument, GraphNode } from "@domain/types/graph.ts";
import type { StoredParameter } from "@domain/types/parameters.ts";
import { expressionSlot } from "@/examples/documents/builders.ts";
import { probeDawn } from "@runtime/backend/vgpu/node-gpu-host.ts";
import { main } from "./render-project.ts";

/**
 * VN162 — `pnpm render-project` through the real stack: a saved file, the loader, the
 * harness, Dawn, ffmpeg. Each claim is asserted from the written PIXELS against a render of
 * the same graph with the driven value STATIC, and each driven render is then cut (the
 * reference replaced through `--set`) to show the frames stop differing:
 *
 *  - an automation lane read through `op()` follows the timeline: `--stills` at 0.2 s and
 *    0.5 s on a 0→1 ramp over one second equal static renders at 0.2 and 0.5;
 *  - a timeline-locked Audio File In is analysed from its file: silent for the first second
 *    and a tone after, its `level` channel darkens the first still and not the second;
 *  - a clip streams the requested frame count into an mp4 with the soundtrack muxed.
 */

let dawnError: string | undefined;
const dir = mkdtempSync(join(tmpdir(), "render-project-test-"));

beforeAll(async () => {
  dawnError = (await probeDawn()).error;
}, 60_000);

const LANES = serializeAutomation({
  version: 1,
  lanes: [newLane("lane1", "red", [newKey("start", 0, 0, { interp: "linear" }), newKey("end", 240_000, 1)])],
});

const node = (id: string, type: string, x: number, parameters: Record<string, unknown>, label?: string): GraphNode =>
  ({ id, type, definitionVersion: 1, position: { x, y: 0 }, parameters, ...(label === undefined ? {} : { label }) }) as never;

/** Silence for one second, then a 440 Hz tone for one second, as a WAV. */
const SONG = join(dir, "song.wav");

function project(name: string, red: StoredParameter, extra: Record<string, GraphNode> = {}): string {
  const graph: GraphDocument = {
    revision: 1,
    nodes: {
      ...extra,
      solid: node("solid", "solid", 0, { color: [1, 1, 1, 1] }, "solid_white"),
      fx: node("fx", "customWgsl", 200, { amount: 1, tint: [1, 1, 1, 1], "tint.r": red }, "wgsl_tint"),
      out: node("out", "output", 400, {}),
    },
    edges: {
      e0: { id: "e0", source: { nodeId: "solid", portId: "out" }, target: { nodeId: "fx", portId: "input" } },
      e1: { id: "e1", source: { nodeId: "fx", portId: "out" }, target: { nodeId: "out", portId: "input" } },
    },
    groups: {},
  } as GraphDocument;
  const path = join(dir, `${name}.loom.json`);
  writeFileSync(path, serializeProjectDocument(testDocument({ graph, settings: testSettings({ outputResolution: { width: 16, height: 16 }, workingFormat: "rgba8unorm", fps: 30 }) })));
  return path;
}

const automation = { auto: node("auto", "automation", -400, { lanes: LANES }, "automation_score") };
const audioFile = { song: node("song", "audioFileIn", -400, { file: SONG, playMode: "timeline", extend: "black" }, "audiofile_song") };

function pixels(path: string): Buffer {
  const result = spawnSync("ffmpeg", ["-v", "error", "-i", path, "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { maxBuffer: 1 << 24 });
  if (result.status !== 0) throw new Error(result.stderr.toString());
  return result.stdout;
}

async function stills(file: string, times: string, tag: string, extra: readonly string[] = []): Promise<Buffer[]> {
  const out = join(dir, `${tag}.png`);
  await main([file, "--stills", times, "--out", out, "--warm", "2", ...extra]);
  return times.split(",").map((time) => pixels(join(dir, `${tag}@${Number(time).toFixed(3)}s.png`)));
}

describe("render-project on Dawn", () => {
  it("renders an automation lane at the playhead of each still, and not once the reference is cut", async () => {
    if (dawnError !== undefined) throw new Error(`Dawn unavailable: ${dawnError}`);
    const driven = project("driven", expressionSlot("op('automation_score').chan.red", 0.9), automation);
    const [at02, at05] = await stills(driven, "0.2,0.5", "driven");
    const [static02] = await stills(project("static02", 0.2), "0", "static02");
    const [static05] = await stills(project("static05", 0.5), "0", "static05");
    expect(at02?.equals(static02 as Buffer)).toBe(true);
    expect(at05?.equals(static05 as Buffer)).toBe(true);
    expect(at02?.equals(at05 as Buffer)).toBe(false);
    // cut: --set replaces the reference with a number, and the two playheads agree
    const [cut02, cut05] = await stills(driven, "0.2,0.5", "cut", ["--set", "wgsl_tint.tint.r=0.9"]);
    expect(cut02?.equals(cut05 as Buffer)).toBe(true);
  }, 120_000);

  it("shows a timeline-locked movie's frame at each playhead, through its transport", async () => {
    if (dawnError !== undefined) throw new Error(`Dawn unavailable: ${dawnError}`);
    // one second of red, then one second of blue, at 10 fps
    const movie = join(dir, "red-blue.mp4");
    const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=16x16:r=10:d=1", "-f", "lavfi", "-i", "color=c=blue:s=16x16:r=10:d=1", "-filter_complex", "[0][1]concat=n=2:v=1:a=0", "-pix_fmt", "yuv444p", "-c:v", "libx264", "-qp", "0", movie]);
    expect(made.status, made.stderr.toString()).toBe(0);
    const film = (name: string, transport: Record<string, unknown>): string => {
      const path = join(dir, `${name}.loom.json`);
      const graph = {
        revision: 1,
        nodes: {
          clip: node("clip", "movieFileIn", 0, { file: movie, playMode: "timeline", imageFit: "stretch", extend: "hold", ...transport }, "movie_clip"),
          out: node("out", "output", 400, {}),
        },
        edges: { e0: { id: "e0", source: { nodeId: "clip", portId: "out" }, target: { nodeId: "out", portId: "input" } } },
        groups: {},
      } as unknown as GraphDocument;
      writeFileSync(path, serializeProjectDocument(testDocument({ graph, settings: testSettings({ outputResolution: { width: 16, height: 16 }, workingFormat: "rgba8unorm", fps: 30 }) })));
      return path;
    };
    const isRed = (rgba: Buffer | undefined): boolean => (rgba?.[0] as number) > 200 && (rgba?.[2] as number) < 50;
    const isBlue = (rgba: Buffer | undefined): boolean => (rgba?.[2] as number) > 200 && (rgba?.[0] as number) < 50;
    const [early, late] = await stills(film("film", {}), "0.5,1.5", "film");
    expect(isRed(early)).toBe(true);
    expect(isBlue(late)).toBe(true);
    // the in point moves the picture: trimmed to start at 1 s, 0.5 s on the timeline is blue
    const [trimmed] = await stills(film("film-trim", { trimStart: 1 }), "0.5", "film-trim");
    expect(isBlue(trimmed)).toBe(true);
  }, 120_000);

  it("counts absolute time from the timeline, so abstime at a still is its song time after the warm frames", async () => {
    if (dawnError !== undefined) throw new Error(`Dawn unavailable: ${dawnError}`);
    // abstime / 4 at 2 s is 0.5; warm frames before it must not shift the clock
    const [at2] = await stills(project("abstime", expressionSlot("abstime / 4", 0.9)), "2", "abstime", ["--warm", "15"]);
    const [static05] = await stills(project("abstime-static", 0.5), "0", "abstime-static");
    expect(at2?.equals(static05 as Buffer)).toBe(true);
  }, 120_000);

  it("hears a timeline-locked Audio File In from its file, frame by frame", async () => {
    if (dawnError !== undefined) throw new Error(`Dawn unavailable: ${dawnError}`);
    const tone = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=1", "-f", "lavfi", "-i", "sine=f=440:r=48000:d=1", "-filter_complex", "[1]volume=0.8,aformat=channel_layouts=stereo[t];[0][t]concat=n=2:v=0:a=1", SONG]);
    expect(tone.status, tone.stderr.toString()).toBe(0);
    const heard = project("heard", expressionSlot("op('audiofile_song').chan.level", 0), audioFile);
    const [silent, loud] = await stills(heard, "0.5,1.5", "heard");
    const [black] = await stills(project("black", 0), "0", "black");
    expect(silent?.equals(black as Buffer)).toBe(true);
    expect(loud?.equals(black as Buffer)).toBe(false);
    expect(loud?.[0]).toBeGreaterThan(silent?.[0] as number);
    const [cutSilent, cutLoud] = await stills(heard, "0.5,1.5", "heard-cut", ["--set", "wgsl_tint.tint.r=0"]);
    expect(cutSilent?.equals(cutLoud as Buffer)).toBe(true);

    // and a clip of it: the frames asked for, with the song muxed for its range
    const clip = join(dir, "heard.mp4");
    await main([heard, "--from", "0.5", "--to", "1.5", "--out", clip, "--warm", "0"]);
    const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,nb_frames,duration", "-of", "json", clip]);
    const streams = (JSON.parse(probe.stdout.toString()) as { streams: { codec_type: string; nb_frames?: string; duration?: string }[] }).streams;
    expect(streams.find((stream) => stream.codec_type === "video")?.nb_frames).toBe("30");
    expect(Number(streams.find((stream) => stream.codec_type === "audio")?.duration)).toBeCloseTo(1, 1);
    expect(readFileSync(clip).length).toBeGreaterThan(0);
  }, 120_000);
});
