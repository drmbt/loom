import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { renderHeadless, type RenderedFrame } from "@/tests/headless/render-harness.ts";
import { nodeGpuHost } from "@runtime/backend/vgpu/node-gpu-host.ts";
import { encodePng } from "@runtime/export/png.ts";
import { toRgba8At } from "@runtime/export/image.ts";
import type { ColorSpace } from "@domain/types/ports.ts";
import type { AudioFeatures } from "@domain/types/frame.ts";
import { projectFps, projectRange, type ProjectSettings } from "@domain/types/graph.ts";
import { PRE_ANALYSIS_SAMPLE_RATE } from "@/app/audio-pre-analysis.ts";
import { parseRenderArgs, RENDER_PROJECT_USAGE, type RenderArgs } from "./args.ts";
import { analyseSound, projectSoundOf, staticValue, writeOffsetSoundtrack, writeProjectSoundtrack, type AnalysedSound } from "./audio.ts";
import { decodePicture, decodeSound, openEncoder, type DecodedSound, type PictureFit } from "./ffmpeg.ts";
import { applyOverrides, CHECKOUT_ROOT, loadRenderProject, preparePlan, resolveMediaPath, type PreparedPlan } from "./project.ts";
import { movieFeed, probeMovie, type MovieFacts } from "./movie.ts";
import { mediaTransportFrom, type MediaTransportValues } from "@domain/media/transport.ts";
import type { NodeId } from "@domain/types/ids.ts";
import { createContactSheet, sheetFrames, sheetLayout } from "./sheet.ts";
import { planSegments } from "./segments.ts";

/**
 * VN162 — `pnpm render-project <file.loom.json>`: a saved Loom project rendered headless on
 * Dawn to a clip, stills or a contact sheet.
 *
 * The file goes through the app's loader; every frame goes through the render harness
 * (`renderHeadless`: the per-frame value graph, the per-frame compile, timeline structure,
 * analyze readbacks), on the timeline clock — frame `f` is timeline second `f / fps`, so
 * automation lanes, cue lists and expressions on `time` read what playback reads at that
 * frame. Audio-reactive channels come from the timeline-locked Audio File In's file,
 * analysed offline by the app's own walk. Frames stream into ffmpeg one at a time.
 */

function log(line: string): void {
  process.stderr.write(`${line}\n`);
}

function timecode(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes)}:${(seconds - minutes * 60).toFixed(2).padStart(5, "0")}`;
}

interface Progress {
  tick(): void;
  done(): void;
}

function progress(label: string, total: number): Progress {
  const started = performance.now();
  let count = 0;
  let last = started;
  return {
    tick() {
      count += 1;
      const now = performance.now();
      if (now - last < 2000 && count !== total) return;
      last = now;
      const fps = count / ((now - started) / 1000);
      const eta = fps > 0 ? (total - count) / fps : 0;
      log(`${label}: ${String(count)}/${String(total)} frames, ${fps.toFixed(1)} fps, ${eta.toFixed(0)} s left`);
    },
    done() {
      const seconds = (performance.now() - started) / 1000;
      log(`${label}: ${String(count)} frames in ${seconds.toFixed(1)} s (${(count / seconds).toFixed(1)} fps)`);
    },
  };
}

interface Session {
  readonly args: RenderArgs;
  readonly project: ReturnType<typeof loadRenderProject>;
  readonly settings: ProjectSettings;
  readonly graph: ReturnType<typeof applyOverrides>;
  readonly prepared: PreparedPlan;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly space: ColorSpace;
  readonly pictures: Record<string, (size: readonly [number, number]) => Uint8Array>;
  readonly hearing: AnalysedSound | null;
  readonly movies: readonly MovieSource[];
}

/** A timeline-locked video, fed per frame (VN162's harness `movies` feed). */
interface MovieSource {
  readonly nodeId: string;
  readonly path: string;
  readonly fit: PictureFit;
  readonly transport: MediaTransportValues;
  readonly facts: MovieFacts;
}

/** Renders timeline frames `[start, start + count)` and hands each captured one over, converted to display RGBA8. */
async function renderSegment(session: Session, start: number, count: number, captureAbsolute: readonly number[], onFrame: (frame: number, rgba: Uint8Array) => Promise<void>): Promise<void> {
  const { hearing, fps } = session;
  const audio = hearing === null ? undefined : (index: number): AudioFeatures | null => hearing.at((start + index) / fps);
  const feeds: { close(): void }[] = [];
  const movies = Object.fromEntries(session.movies.map((movie) => [movie.nodeId, (size: readonly [number, number]) => {
    const feed = movieFeed(movie.path, size, movie.fit, movie.transport, movie.facts, (index) => (start + index) / fps);
    feeds.push(feed);
    return feed;
  }]));
  try {
  const result = await renderHeadless({
    host: nodeGpuHost(),
    graph: session.graph,
    settings: session.settings,
    components: session.project.components,
    frames: count,
    startFrame: start,
    capture: captureAbsolute.map((frame) => frame - start),
    fps,
    outputNodeId: session.prepared.outputNodeId,
    animate: true,
    strict: session.args.strict,
    ...(audio === undefined ? {} : { audio }),
    pictures: session.pictures,
    movies,
    onCapture: async (frame: RenderedFrame) => {
      const rgba = toRgba8At(
        { width: frame.width, height: frame.height, format: frame.format, bytes: frame.bytes, rowStride: frame.bytes.length / frame.height },
        session.width,
        session.height,
        { space: session.space },
      );
      await onFrame(start + frame.frameIndex, rgba.data as Uint8Array);
    },
  });
  const line = (d: { code: string; message: string; nodeId?: string }): string => `${d.code}${d.nodeId === undefined ? "" : ` [${d.nodeId}]`}: ${d.message}`;
  // A payload a slot only keeps (`retained`) is never read by a render: counted, not listed.
  const retained = result.findings.filter((found) => found.retained).length;
  if (retained > 0) log(`findings: ${String(retained)} retained payload(s) no frame reads (parameter.retained)`);
  const warnings = [...new Set(result.findings.filter((found) => !found.retained && found.diagnostic.severity !== "info").map((found) => `${found.frame === null ? "" : `frame ${String(start + found.frame)}: `}${line(found.diagnostic)}`))];
  if (warnings.length > 0) log(`findings:\n  ${warnings.slice(0, 12).join("\n  ")}${warnings.length > 12 ? `\n  … and ${String(warnings.length - 12)} more` : ""}`);
  } finally {
    for (const feed of feeds) feed.close();
  }
}

function defaultOut(args: RenderArgs, from: number, to: number): string {
  const base = basename(args.file).replace(/\.loom\.json$/, "").replace(/\.json$/, "");
  const dir = join(process.cwd(), "renders", base);
  const span = `${from.toFixed(2)}-${to.toFixed(2)}`;
  if (args.sheet !== undefined) return join(dir, `${base}-sheet-${span}.png`);
  if (args.stills !== undefined) return join(dir, `${base}.png`);
  return join(dir, `${base}-${span}.${args.codec === "prores" ? "mov" : "mp4"}`);
}

/** `still.png` at 2.5 s → `still@2.500s.png`; a path with `{t}` takes the time there instead. */
function stillPath(out: string, seconds: number): string {
  const stamp = `${seconds.toFixed(3)}s`;
  if (out.includes("{t}")) return out.replaceAll("{t}", stamp);
  const ext = extname(out) || ".png";
  return `${out.slice(0, out.length - extname(out).length)}@${stamp}${ext}`;
}

export async function main(argv: readonly string[]): Promise<void> {
  const args = parseRenderArgs(argv);
  const project = loadRenderProject(args.file);
  for (const diagnostic of project.diagnostics.filter((d) => d.severity !== "info")) log(`load: ${diagnostic.code}: ${diagnostic.message}`);
  const stored = project.document.settings;
  const fps = args.fps ?? projectFps(stored);
  const width = args.width ?? stored.outputResolution.width;
  const height = args.height ?? stored.outputResolution.height;
  const settings: ProjectSettings = { ...stored, fps, outputResolution: { width, height } };
  const graph = applyOverrides(project.document.graph, args.sets, project.nodes);
  const prepared = preparePlan(graph, settings, project);
  const output = prepared.plan.outputs.find((entry) => entry.nodeId === prepared.outputNodeId);
  const space: ColorSpace = output?.space ?? "linear";
  const mediaRoot = resolve(args.mediaRoot ?? join(CHECKOUT_ROOT, "public"));
  const projectDir = dirname(project.path);

  // Pictures: decoded once each, at the texture size the plan holds.
  const pictures: Record<string, (size: readonly [number, number]) => Uint8Array> = {};
  const movies: MovieSource[] = [];
  for (const media of prepared.media) {
    const path = resolveMediaPath(media.url, mediaRoot, projectDir);
    if (media.kind === "hdr") throw new Error(`media: ${media.name} is an HDR picture (${media.url}); the render CLI decodes 8-bit pictures only.`);
    const sameAspect = media.target === undefined || Math.abs(media.target[0] * media.size[1] - media.target[1] * media.size[0]) <= Math.max(media.size[0], media.size[1]);
    const fit = media.fit === "stretch" || !sameAspect ? "stretch" : media.fit;
    if (fit !== media.fit) log(`media: ${media.name}'s texture is not its output's shape, so its ${media.fit} renders stretched.`);
    if (media.kind !== "video") {
      pictures[media.nodeId] = (size) => decodePicture(path, size[0], size[1], fit);
      continue;
    }
    const node = prepared.flattened.graph.nodes[media.nodeId as NodeId];
    const transport = mediaTransportFrom((key) => (node === undefined ? undefined : staticValue(node, key)));
    if (transport.playMode !== "timeline") log(`media: ${media.name} is Free Run; a render reads it Locked to Timeline, which playback matches only while the free-run playhead does.`);
    movies.push({ nodeId: media.nodeId, path, fit, transport: { ...transport, playMode: "timeline" }, facts: probeMovie(path) });
  }

  // Sound: the project's timeline-locked Audio File In, else --audio.
  const projectSound = projectSoundOf(prepared.flattened.graph);
  let hearing: AnalysedSound | null = null;
  let projectPcm: DecodedSound | undefined;
  let flagPcm: DecodedSound | undefined;
  if (projectSound !== null) {
    if (projectSound.transport.playMode !== "timeline") {
      log(`audio: ${projectSound.nodeId} is Free Run, not Locked to Timeline; a render reads it as if it were locked, which playback only matches while the free-run playhead does.`);
    }
    const path = resolveMediaPath(projectSound.url, mediaRoot, projectDir);
    projectPcm = decodeSound(path, PRE_ANALYSIS_SAMPLE_RATE);
    hearing = analyseSound(projectPcm, fps, { transport: { ...projectSound.transport, playMode: "timeline" }, leadSeconds: projectSound.leadSeconds, detector: projectSound.detector });
    log(`audio: analysed ${path} (${projectPcm.duration.toFixed(1)} s) for ${projectSound.nodeId}`);
  }
  if (args.audio !== undefined) {
    flagPcm = decodeSound(resolve(args.audio), PRE_ANALYSIS_SAMPLE_RATE);
    if (hearing === null) {
      hearing = analyseSound(flagPcm, fps, { offsetSeconds: args.audioOffset });
      log(`audio: analysed ${args.audio} (${flagPcm.duration.toFixed(1)} s); timeline 0 is ${args.audioOffset.toFixed(3)} s into it`);
    }
  }

  // The range, in timeline frames: [first, last] inclusive.
  const range = projectRange(stored);
  const songEnd = projectPcm !== undefined && projectSound !== null && projectSound.transport.speed > 0 && projectSound.transport.trimEnd <= 0
    ? (projectPcm.duration - projectSound.transport.trimStart) / projectSound.transport.speed
    : flagPcm !== undefined ? flagPcm.duration - args.audioOffset : undefined;
  // the stored range counts frames at the PROJECT's rate, whatever --fps renders at
  const fromSeconds = args.from ?? range.start / projectFps(stored);
  const toSeconds = args.to ?? (songEnd ?? (range.end + 1) / projectFps(stored));
  const first = Math.round(fromSeconds * fps);
  const last = Math.max(first, Math.round(toSeconds * fps) - 1);

  const session: Session = { args, project, settings, graph, prepared, fps, width, height, space, pictures, hearing, movies };
  const out = resolve(args.out ?? defaultOut(args, fromSeconds, toSeconds));
  mkdirSync(dirname(out), { recursive: true });
  log(`render-project: ${project.path}\n  ${String(width)}×${String(height)} @ ${String(fps)} fps, output "${prepared.outputNodeId}" (${space}), ${String(prepared.media.length)} picture(s), warm ${String(args.warm)}`);

  if (args.stills !== undefined || args.sheet !== undefined) {
    const targets = args.stills !== undefined ? args.stills.map((seconds) => Math.round(seconds * fps)) : sheetFrames(first, last, args.sheet as number);
    const sheet = args.sheet === undefined ? undefined : createContactSheet(sheetLayout(targets.length, width, height, args.sheetWidth, args.sheetCols));
    const order = new Map<number, number[]>();
    targets.forEach((frame, index) => order.set(frame, [...(order.get(frame) ?? []), index]));
    const segments = planSegments([...order.keys()], args.warm);
    const label = sheet === undefined ? "stills" : "sheet";
    const started = performance.now();
    const stepped = segments.reduce((sum, segment) => sum + segment.count, 0);
    for (const [run, segment] of segments.entries()) {
      log(`${label}: run ${String(run + 1)}/${String(segments.length)}, frames ${String(segment.start)}–${String(segment.start + segment.count - 1)}`);
      const captureAt = segment.capture;
      await renderSegment(session, segment.start, segment.count, captureAt, async (frame, rgba) => {
        for (const index of order.get(frame) ?? []) {
          if (sheet !== undefined) sheet.place(index, rgba, width, height);
          else {
            const path = stillPath(out, (args.stills as readonly number[])[index] as number);
            writeFileSync(path, encodePng({ width, height, data: rgba }).bytes);
            log(`still: ${path}`);
          }
        }
      });
    }
    const seconds = (performance.now() - started) / 1000;
    log(`${label}: ${String(stepped)} frames stepped in ${seconds.toFixed(1)} s (${(stepped / seconds).toFixed(1)} fps)`);
    if (sheet !== undefined) {
      writeFileSync(out, encodePng({ width: sheet.layout.width, height: sheet.layout.height, data: sheet.data }).bytes);
      log(`sheet: ${out} (${String(targets.length)} frames: ${targets.map((frame) => timecode(frame / fps)).join(", ")})`);
    }
    return;
  }

  // A clip: one run from `first - warm`, capturing [first, last].
  const scratch = mkdtempSync(join(tmpdir(), "render-project-"));
  try {
    let soundtrack: string | undefined;
    if (!args.noAudio) {
      if (flagPcm !== undefined) {
        soundtrack = join(scratch, "soundtrack.wav");
        writeOffsetSoundtrack(soundtrack, flagPcm, args.audioOffset, first / fps, (last - first + 1) / fps);
      } else if (projectPcm !== undefined && projectSound !== null) {
        soundtrack = join(scratch, "soundtrack.wav");
        writeProjectSoundtrack(soundtrack, projectPcm, { ...projectSound, transport: { ...projectSound.transport, playMode: "timeline" } }, first, last, fps);
      }
    }
    const encoder = openEncoder({ out, width, height, fps, codec: args.codec, crf: args.crf, ...(soundtrack === undefined ? {} : { audio: soundtrack }) });
    const start = Math.max(0, first - args.warm);
    const frames = last - first + 1;
    log(`clip: ${timecode(first / fps)} → ${timecode((last + 1) / fps)} (${String(frames)} frames${start < first ? `, ${String(first - start)} warm` : ""})${soundtrack === undefined ? ", no audio" : ", with audio"}`);
    const bar = progress("clip", frames);
    const capture = Array.from({ length: frames }, (_, index) => first + index);
    await renderSegment(session, start, last - start + 1, capture, async (_frame, rgba) => {
      await encoder.write(rgba);
      bar.tick();
    });
    await encoder.finish();
    bar.done();
    log(`clip: ${out}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const entry = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (entry.endsWith("render-project.ts")) {
  main(process.argv.slice(2)).then(
    () => process.exit(0),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      log(message === RENDER_PROJECT_USAGE ? message : `render-project: ${message}`);
      process.exit(1);
    },
  );
}
