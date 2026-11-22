import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import type { RenderCodec } from "./args.ts";

/**
 * VN162 — every ffmpeg call the render CLI makes: decoding a picture to RGBA at the size the
 * plan's media texture holds, decoding a sound to PCM, and the encoder frames stream into.
 * Nothing here holds a clip: the encoder is fed one frame at a time through its stdin.
 */

const MAX_BUFFER = 2 ** 31 - 1;

function run(args: readonly string[], what: string): Buffer {
  const result = spawnSync("ffmpeg", ["-v", "error", "-nostdin", ...args], { maxBuffer: MAX_BUFFER });
  if (result.error !== undefined) throw new Error(`${what}: ffmpeg did not start (${result.error.message}). Is ffmpeg on PATH?`);
  if (result.status !== 0) throw new Error(`${what}: ffmpeg exited ${String(result.status)}: ${result.stderr.toString().trim()}`);
  return result.stdout;
}

export type PictureFit = "fit" | "fill" | "stretch";

/**
 * The scale filter that puts a picture into a `width`×`height` texture. `stretch` is exact:
 * the texture's own aspect is what the node's fit pass reads, and a stretched texture is
 * what the browser's image upload amounts to once the fit pass maps it. `fit` and `fill`
 * are baked here (letterboxed transparent, or centre-cropped) for the case the caller
 * arranges, where the texture already has the node's aspect.
 */
export function scaleFilter(width: number, height: number, fit: PictureFit): string {
  if (fit === "stretch") return `scale=${String(width)}:${String(height)}:flags=lanczos,format=rgba`;
  if (fit === "fit") {
    return `scale=${String(width)}:${String(height)}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=${String(width)}:${String(height)}:(ow-iw)/2:(oh-ih)/2:color=black@0`;
  }
  return `scale=${String(width)}:${String(height)}:force_original_aspect_ratio=increase:flags=lanczos,format=rgba,crop=${String(width)}:${String(height)}`;
}

/** One picture (a still, or a movie's first frame) as tightly packed RGBA8 at `width`×`height`. */
export function decodePicture(path: string, width: number, height: number, fit: PictureFit): Uint8Array {
  const bytes = run(["-i", path, "-frames:v", "1", "-vf", scaleFilter(width, height, fit), "-f", "rawvideo", "-pix_fmt", "rgba", "-"], `decoding ${path}`);
  if (bytes.length !== width * height * 4) {
    throw new Error(`decoding ${path}: ffmpeg returned ${String(bytes.length)} bytes for a ${String(width)}×${String(height)} RGBA picture.`);
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export interface DecodedSound {
  /** One Float32Array per channel: [left, right]. */
  readonly channels: readonly [Float32Array, Float32Array];
  readonly sampleRate: number;
  readonly duration: number;
}

/** A sound file as stereo float PCM at `sampleRate` (mono files are doubled, as a mix plays them). */
export function decodeSound(path: string, sampleRate = 48_000): DecodedSound {
  const bytes = run(["-i", path, "-vn", "-f", "f32le", "-acodec", "pcm_f32le", "-ac", "2", "-ar", String(sampleRate), "-"], `decoding ${path}`);
  const frames = Math.floor(bytes.length / 8);
  const interleaved = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + frames * 8));
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    left[frame] = interleaved[frame * 2] as number;
    right[frame] = interleaved[frame * 2 + 1] as number;
  }
  return { channels: [left, right], sampleRate, duration: frames / sampleRate };
}

export interface EncoderOptions {
  readonly out: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly codec: RenderCodec;
  readonly crf: number;
  /** A sound to mux, already cut to the clip (it starts at the clip's first frame). */
  readonly audio?: string;
}

export function encoderArgs(options: EncoderOptions): string[] {
  const video =
    options.codec === "h264"
      ? ["-c:v", "libx264", "-preset", "medium", "-crf", String(options.crf), "-pix_fmt", "yuv420p", "-profile:v", "high", "-movflags", "+faststart"]
      : ["-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le", "-vendor", "apl0"];
  const audio = options.audio === undefined ? [] : options.codec === "h264" ? ["-c:a", "aac", "-b:a", "320k"] : ["-c:a", "pcm_s16le"];
  return [
    "-y", "-v", "error", "-stats_period", "5",
    "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${String(options.width)}x${String(options.height)}`, "-r", String(options.fps), "-i", "-",
    ...(options.audio === undefined ? [] : ["-i", options.audio]),
    "-map", "0:v:0",
    ...(options.audio === undefined ? [] : ["-map", "1:a:0", "-shortest"]),
    ...video,
    ...audio,
    options.out,
  ];
}

export interface FrameEncoder {
  write(rgba: Uint8Array): Promise<void>;
  finish(): Promise<void>;
}

export function openEncoder(options: EncoderOptions): FrameEncoder {
  const child: ChildProcess = spawn("ffmpeg", encoderArgs(options), { stdio: ["pipe", "inherit", "inherit"] });
  let failure: Error | undefined;
  const closed = new Promise<void>((resolve) => {
    child.on("error", (error) => {
      failure = new Error(`ffmpeg did not start (${error.message}). Is ffmpeg on PATH?`);
      resolve();
    });
    child.on("close", (code) => {
      if (code !== 0 && failure === undefined) failure = new Error(`ffmpeg exited ${String(code)} while encoding ${options.out}.`);
      resolve();
    });
  });
  const stdin = child.stdin;
  if (stdin === null) throw new Error("ffmpeg has no stdin.");
  stdin.on("error", (error) => {
    failure ??= error;
  });
  return {
    async write(rgba) {
      if (failure !== undefined) throw failure;
      if (!stdin.write(rgba)) await new Promise<void>((resolve) => stdin.once("drain", () => resolve()));
    },
    async finish() {
      stdin.end();
      await closed;
      if (failure !== undefined) throw failure;
    },
  };
}
