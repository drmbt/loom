/**
 * VN162 — the flags of `pnpm render-project <file.loom.json>`, parsed. Pure: no file is
 * read and no default that needs the project is applied here (width, height, fps and the
 * range come from the loaded document when a flag leaves them out).
 */

export type RenderCodec = "h264" | "prores";

export interface ParameterOverride {
  /** A node id or a node name (`kind_role`), as written. */
  readonly node: string;
  readonly parameter: string;
  readonly value: unknown;
}

export interface RenderArgs {
  readonly file: string;
  readonly out: string | undefined;
  readonly width: number | undefined;
  readonly height: number | undefined;
  readonly fps: number | undefined;
  /** Seconds on the timeline. Undefined: the project's in point. */
  readonly from: number | undefined;
  /** Seconds on the timeline, exclusive. Undefined: the project's out point (or the song's end). */
  readonly to: number | undefined;
  readonly codec: RenderCodec;
  /** x264 CRF (h264 only). */
  readonly crf: number;
  readonly audio: string | undefined;
  /** Seconds into `--audio` that sit at timeline 0. */
  readonly audioOffset: number;
  /** `--no-audio`: mux no soundtrack even where the project has a timeline-locked file. */
  readonly noAudio: boolean;
  /** Timeline seconds to write PNG stills at, instead of a clip. */
  readonly stills: readonly number[] | undefined;
  /** Frame count of the contact sheet, instead of a clip. */
  readonly sheet: number | undefined;
  readonly sheetCols: number | undefined;
  /** Width of one sheet cell in pixels. */
  readonly sheetWidth: number;
  readonly sets: readonly ParameterOverride[];
  /** Frames rendered unseen before `--from` (and before each still or sheet frame). */
  readonly warm: number;
  readonly mediaRoot: string | undefined;
  /** Stop on everything a final render cannot carry (the harness's `strict`). */
  readonly strict: boolean;
}

export const RENDER_PROJECT_USAGE = `pnpm render-project <file.loom.json> [flags]

  --out <file>             clip (.mp4/.mov), still or sheet path (default: beside the project, under renders/)
  --width N --height N     output size (default: the project's outputResolution)
  --fps N                  frame rate (default: the project's fps)
  --from S --to S          timeline seconds; --to is exclusive (default: the project's range,
                           or the timeline-locked song's length when it has one)
  --codec h264|prores      h264 (default, libx264 yuv420p, --crf 16) or ProRes 422 HQ (.mov)
  --crf N                  x264 quality, lower is better (default 16)
  --audio <wav/mp3>        the soundtrack to mux (and the analysed audio when the project
                           has no timeline-locked Audio File In)
  --audio-offset S         seconds into --audio that sit at timeline 0 (default 0)
  --no-audio               no soundtrack, even from the project's Audio File In
  --stills t1,t2,...       PNG stills at these timeline seconds instead of a clip
  --sheet [N]              a contact-sheet PNG of N evenly spaced frames (default 12)
  --sheet-cols N           sheet columns (default: ceil(sqrt(N)))
  --sheet-width N          width of one sheet cell in pixels (default 640)
  --set node.param=value   override a parameter (node id or name; value is JSON, else a string);
                           repeatable, or comma-separated outside brackets
  --warm N                 frames rendered unseen before --from and before each still (default 30)
  --media-root <dir>       where /media/... resolves (default: this checkout's public/)
  --strict                 stop on everything a final render cannot carry`;

/** Split `--set` on the commas OUTSIDE brackets and braces, so `a.v=[1,2],b.x=3` is two entries. */
export function splitOverrides(text: string): string[] {
  const entries: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "[" || char === "{") depth += 1;
    else if (char === "]" || char === "}") depth -= 1;
    else if (char === "," && depth === 0) {
      entries.push(text.slice(start, index));
      start = index + 1;
    }
  }
  entries.push(text.slice(start));
  return entries.map((entry) => entry.trim()).filter((entry) => entry !== "");
}

export function parseOverride(entry: string): ParameterOverride {
  const match = /^([^.=]+)\.([^=]+)=(.*)$/.exec(entry);
  if (match === null) throw new Error(`--set expects node.param=value, got "${entry}".`);
  const raw = match[3] as string;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = raw;
  }
  return { node: match[1] as string, parameter: match[2] as string, value };
}

function numberFlag(name: string, text: string | undefined): number {
  const value = Number(text);
  if (text === undefined || text.trim() === "" || !Number.isFinite(value)) {
    throw new Error(`--${name} expects a number, got ${text === undefined ? "nothing" : `"${text}"`}.`);
  }
  return value;
}

function positiveInteger(name: string, text: string | undefined): number {
  const value = numberFlag(name, text);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`--${name} expects a positive whole number, got ${String(value)}.`);
  return value;
}

export function parseRenderArgs(argv: readonly string[]): RenderArgs {
  const args = argv.filter((arg) => arg !== "--");
  const positional: string[] = [];
  const values = new Map<string, string>();
  const sets: ParameterOverride[] = [];
  const switches = new Set<string>();
  const SWITCHES = new Set(["no-audio", "strict", "help"]);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const name = equals > 0 ? arg.slice(2, equals) : arg.slice(2);
    if (SWITCHES.has(name)) {
      switches.add(name);
      continue;
    }
    let value: string | undefined = equals > 0 ? arg.slice(equals + 1) : undefined;
    if (value === undefined) {
      const next = args[index + 1];
      if (name === "sheet" && (next === undefined || next.startsWith("--") || !/^\d+$/.test(next))) {
        values.set("sheet", "12");
        continue;
      }
      if (next === undefined) throw new Error(`--${name} needs a value.`);
      value = next;
      index += 1;
    }
    if (name === "set") sets.push(...splitOverrides(value).map(parseOverride));
    else values.set(name, value);
  }
  if (switches.has("help")) throw new Error(RENDER_PROJECT_USAGE);
  const KNOWN = new Set(["out", "width", "height", "fps", "from", "to", "codec", "crf", "audio", "audio-offset", "stills", "sheet", "sheet-cols", "sheet-width", "warm", "media-root"]);
  for (const name of values.keys()) if (!KNOWN.has(name)) throw new Error(`Unknown flag --${name}.\n\n${RENDER_PROJECT_USAGE}`);
  if (positional.length !== 1) throw new Error(`Expected one project file, got ${positional.length === 0 ? "none" : positional.join(" ")}.\n\n${RENDER_PROJECT_USAGE}`);

  const optional = (name: string, parse: (name: string, text: string | undefined) => number): number | undefined =>
    values.has(name) ? parse(name, values.get(name)) : undefined;
  const codec = values.get("codec") ?? "h264";
  if (codec !== "h264" && codec !== "prores") throw new Error(`--codec is h264 or prores, got "${codec}".`);
  const stills = values.has("stills")
    ? (values.get("stills") as string).split(",").filter((entry) => entry.trim() !== "").map((entry) => numberFlag("stills", entry))
    : undefined;
  if (stills !== undefined && stills.length === 0) throw new Error("--stills names no time.");
  const sheet = optional("sheet", positiveInteger);
  if (stills !== undefined && sheet !== undefined) throw new Error("--stills and --sheet are two different outputs; pick one.");
  const from = optional("from", numberFlag);
  const to = optional("to", numberFlag);
  if (from !== undefined && to !== undefined && to <= from) throw new Error(`--to (${String(to)}) must be after --from (${String(from)}).`);
  const warm = optional("warm", numberFlag) ?? 30;
  if (!Number.isInteger(warm) || warm < 0) throw new Error(`--warm expects a whole number of frames, got ${String(warm)}.`);
  return {
    file: positional[0] as string,
    out: values.get("out"),
    width: optional("width", positiveInteger),
    height: optional("height", positiveInteger),
    fps: optional("fps", numberFlag),
    from,
    to,
    codec,
    crf: optional("crf", numberFlag) ?? 16,
    audio: values.get("audio"),
    audioOffset: optional("audio-offset", numberFlag) ?? 0,
    noAudio: switches.has("no-audio"),
    stills,
    sheet,
    sheetCols: optional("sheet-cols", positiveInteger),
    sheetWidth: optional("sheet-width", positiveInteger) ?? 640,
    sets,
    warm,
    mediaRoot: values.get("media-root"),
    strict: switches.has("strict"),
  };
}
