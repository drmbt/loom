import { writeFileSync } from "node:fs";
import type { AudioFeatures } from "@domain/types/frame.ts";
import type { GraphDocument, GraphNode } from "@domain/types/graph.ts";
import type { NodeId } from "@domain/types/ids.ts";
import type { ParameterValue } from "@domain/types/parameters.ts";
import { storedStaticValue } from "@domain/parameters/slots.ts";
import { isSilencedSource } from "@domain/graph/bypass.ts";
import { mediaTransportFrom, type MediaTransportValues } from "@domain/media/transport.ts";
import { pictureFileUrl } from "@domain/media/picture-file.ts";
import { AUDIO_DETECTOR_DEFAULTS } from "@nodes/definitions/audio.ts";
import { analyseOffline } from "@/app/audio-offline-analysis.ts";
import { mixToMono, PRE_ANALYSIS_SAMPLE_RATE, readTrackAtPlayhead } from "@/app/audio-pre-analysis.ts";
import { createOfflineAudioMix } from "@/app/offline-render-audio.ts";
import type { DecodedSound } from "./ffmpeg.ts";

/**
 * VN162 — what a headless render hears, read the way playback reads it.
 *
 * ANALYSIS: the app's own offline walk (`analyseOffline`, what the pre-analysis worker runs
 * on a timeline-locked Audio File In) over the file decoded at the pre-analysis rate and
 * mixed to mono the app's way (`mixToMono`), then read per frame with `readTrackAtPlayhead`
 * on the node's transport and Sync Offset — the call `useAudioInput` makes under the lock.
 *
 * SOUNDTRACK: the render dialog's mix (`createOfflineAudioMix`), noted every frame with the
 * node's transport and volume, so trim, speed, cue and extend cut the sound as they cut the
 * analysis.
 */

/** A stored parameter's static value: a bare value, or a slot's static binding. */
export function staticValue(node: GraphNode, key: string): ParameterValue | undefined {
  return storedStaticValue(node.parameters[key]);
}

export interface ProjectSound {
  readonly nodeId: NodeId;
  /** The `file` parameter as stored (`media/...`, `/media/...` or a URL). */
  readonly url: string;
  readonly transport: MediaTransportValues;
  readonly leadSeconds: number;
  readonly volume: number;
  readonly detector: { readonly threshold: number; readonly retrigger: number };
}

/**
 * The session's one audio capture, by the app's rule (`captureConfigOf` in
 * `src/app/use-audio-input.ts`, which a plain node process cannot import: it pulls a
 * worklet URL): the first Audio File In by node id that is not silenced and has a file.
 */
export function projectSoundOf(graph: GraphDocument): ProjectSound | null {
  for (const nodeId of Object.keys(graph.nodes).sort()) {
    const node = graph.nodes[nodeId as NodeId];
    if (node === undefined || node.type !== "audioFileIn" || isSilencedSource(node)) continue;
    const url = pictureFileUrl(staticValue(node, "file"));
    if (url.trim() === "") continue;
    const read = (key: string): ParameterValue | undefined => staticValue(node, key);
    const number = (key: string, fallback: number): number => {
      const value = read(key);
      return typeof value === "number" && Number.isFinite(value) ? value : fallback;
    };
    return {
      nodeId: node.id,
      url,
      transport: mediaTransportFrom(read),
      leadSeconds: number("syncOffset", 0),
      volume: number("volume", 1),
      detector: {
        threshold: number("threshold", AUDIO_DETECTOR_DEFAULTS.threshold),
        retrigger: number("retrigger", AUDIO_DETECTOR_DEFAULTS.retrigger),
      },
    };
  }
  return null;
}

/** The transport `--audio` plays under: locked to the timeline, from the file's start. */
const LOCKED_FROM_START: MediaTransportValues = mediaTransportFrom((key) => (key === "playMode" ? "timeline" : key === "extend" ? "black" : undefined));

export interface AnalysedSound {
  /** Features at a timeline second, exactly as the locked capture reads them. */
  at(timelineSeconds: number): AudioFeatures;
}

export function analyseSound(
  sound: DecodedSound,
  fps: number,
  options: { readonly transport?: MediaTransportValues; readonly leadSeconds?: number; readonly offsetSeconds?: number; readonly detector?: ProjectSound["detector"] } = {},
): AnalysedSound {
  if (sound.sampleRate !== PRE_ANALYSIS_SAMPLE_RATE) {
    throw new Error(`analyseSound: decode at ${String(PRE_ANALYSIS_SAMPLE_RATE)} Hz (the pre-analysis rate), got ${String(sound.sampleRate)}.`);
  }
  const mono = mixToMono({
    numberOfChannels: 2,
    length: sound.channels[0].length,
    sampleRate: sound.sampleRate,
    getChannelData: (channel) => sound.channels[channel === 0 ? 0 : 1],
  });
  const { track } = analyseOffline(mono.samples, mono.sampleRate, fps, options.detector ?? AUDIO_DETECTOR_DEFAULTS);
  const transport = options.transport ?? LOCKED_FROM_START;
  const lead = options.leadSeconds ?? 0;
  const offset = options.offsetSeconds ?? 0;
  return {
    at: (timelineSeconds) => readTrackAtPlayhead(track, transport, timelineSeconds + offset, sound.duration, lead),
  };
}

/** Interleaved stereo float PCM as a 32-bit float WAV. */
function wavBytes(interleaved: Float32Array, sampleRate: number): Buffer {
  const dataBytes = interleaved.length * 4;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20); // IEEE float
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 8, 28);
  header.writeUInt16LE(8, 32);
  header.writeUInt16LE(32, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([header, Buffer.from(interleaved.buffer, interleaved.byteOffset, dataBytes)]);
}

/**
 * The soundtrack of timeline frames `[startFrame, endFrame]` (inclusive) of a project sound,
 * through the render dialog's mix, written as a WAV at `path`.
 */
export function writeProjectSoundtrack(path: string, sound: DecodedSound, project: ProjectSound, startFrame: number, endFrame: number, fps: number): void {
  const range = { start: startFrame, end: endFrame };
  const mix = createOfflineAudioMix([{ id: project.nodeId, channels: sound.channels, sampleRate: sound.sampleRate }], range, fps, fps, sound.sampleRate);
  for (let frame = startFrame; frame <= endFrame; frame += 1) {
    mix.note(project.nodeId, { frameIndex: frame, timelineSeconds: frame / fps, transport: project.transport, volume: project.volume });
  }
  const source = mix.source();
  writeFileSync(path, wavBytes(source.readFrames(0, source.totalFrames), source.sampleRate));
}

/** `--audio`: the file's samples from `offset + startSeconds` for `seconds`, silence outside it. */
export function writeOffsetSoundtrack(path: string, sound: DecodedSound, offsetSeconds: number, startSeconds: number, seconds: number): void {
  const count = Math.round(seconds * sound.sampleRate);
  const first = Math.round((offsetSeconds + startSeconds) * sound.sampleRate);
  const interleaved = new Float32Array(count * 2);
  const [left, right] = sound.channels;
  for (let index = 0; index < count; index += 1) {
    const at = first + index;
    if (at < 0 || at >= left.length) continue;
    interleaved[index * 2] = left[at] as number;
    interleaved[index * 2 + 1] = right[at] as number;
  }
  writeFileSync(path, wavBytes(interleaved, sound.sampleRate));
}
