import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseRenderArgs, splitOverrides } from "./args.ts";
import { encoderArgs } from "./ffmpeg.ts";
import { resolveMediaPath } from "./project.ts";
import { planSegments } from "./segments.ts";
import { createContactSheet, sheetFrames, sheetLayout } from "./sheet.ts";

/** VN162 — the render CLI's pure parts: flags, runs, the sheet, media paths, the encoder line. */

describe("render-project flags", () => {
  it("reads every flag, with the project's defaults left undefined", () => {
    const args = parseRenderArgs(["song.loom.json", "--from", "20", "--to=30", "--codec", "prores", "--audio", "a.wav", "--audio-offset", "-1.5", "--set", "fx.tint=[1,0.5,0],grade.gain=2", "--set", "solid.name=wide", "--warm", "12", "--strict"]);
    expect(args).toMatchObject({ file: "song.loom.json", from: 20, to: 30, codec: "prores", audio: "a.wav", audioOffset: -1.5, warm: 12, strict: true, width: undefined, fps: undefined });
    expect(args.sets).toEqual([
      { node: "fx", parameter: "tint", value: [1, 0.5, 0] },
      { node: "grade", parameter: "gain", value: 2 },
      { node: "solid", parameter: "name", value: "wide" },
    ]);
  });

  it("takes --sheet with or without a count", () => {
    expect(parseRenderArgs(["p.json", "--sheet"]).sheet).toBe(12);
    expect(parseRenderArgs(["p.json", "--sheet", "--warm", "0"]).sheet).toBe(12);
    expect(parseRenderArgs(["p.json", "--sheet", "6", "--sheet-cols", "2"])).toMatchObject({ sheet: 6, sheetCols: 2 });
  });

  it("refuses what cannot be rendered, by name", () => {
    expect(() => parseRenderArgs(["p.json", "--from", "5", "--to", "2"])).toThrow(/--to/);
    expect(() => parseRenderArgs(["p.json", "--stills", "1", "--sheet", "4"])).toThrow(/pick one/);
    expect(() => parseRenderArgs(["p.json", "--codec", "vp9"])).toThrow(/h264 or prores/);
    expect(() => parseRenderArgs(["p.json", "--fsp", "30"])).toThrow(/Unknown flag --fsp/);
    expect(() => parseRenderArgs([])).toThrow(/one project file/);
    expect(() => parseRenderArgs(["p.json", "--set", "nodot=1"])).toThrow(/node.param=value/);
  });

  it("splits --set on commas outside brackets only", () => {
    expect(splitOverrides("a.v=[1,2],b.x={\"k\":[3,4]},c.y=5")).toEqual(["a.v=[1,2]", "b.x={\"k\":[3,4]}", "c.y=5"]);
  });
});

describe("render-project runs", () => {
  it("shares a run between targets closer than warm plus a restart, and warms each run", () => {
    expect(planSegments([100, 120, 1000, 30], 10, 60)).toEqual([
      { start: 20, count: 101, capture: [30, 100, 120] },
      { start: 990, count: 11, capture: [1000] },
    ]);
  });

  it("never steps a negative frame", () => {
    expect(planSegments([3], 30)).toEqual([{ start: 0, count: 4, capture: [3] }]);
  });
});

describe("render-project sheet", () => {
  it("spaces samples evenly inside the range", () => {
    expect(sheetFrames(0, 99, 4)).toEqual([12, 37, 62, 87]);
    expect(sheetFrames(10, 10, 3)).toEqual([10, 10, 10]);
  });

  it("box-filters each frame into its cell", () => {
    const layout = sheetLayout(2, 4, 2, 2, 2, 1);
    expect(layout).toMatchObject({ cols: 2, rows: 1, cellWidth: 2, cellHeight: 1, width: 7, height: 3 });
    const sheet = createContactSheet(layout);
    // a 4×2 frame: left half red 200, right half red 100
    const frame = new Uint8Array(4 * 2 * 4);
    for (let y = 0; y < 2; y += 1) for (let x = 0; x < 4; x += 1) frame[(y * 4 + x) * 4] = x < 2 ? 200 : 100;
    sheet.place(1, frame, 4, 2);
    const at = (x: number, y: number): number => sheet.data[(y * layout.width + x) * 4] as number;
    expect([at(4, 1), at(5, 1)]).toEqual([200, 100]);
    expect(at(1, 1)).toBe(0); // cell 0 is still empty
  });
});

describe("render-project media paths", () => {
  it("resolves what the dev server serves out of public/, absolute paths, and paths beside the project", () => {
    const root = mkdtempSync(join(tmpdir(), "render-project-media-"));
    mkdirSync(join(root, "public/media/show"), { recursive: true });
    mkdirSync(join(root, "project/media"), { recursive: true });
    writeFileSync(join(root, "public/media/show/a.png"), "");
    writeFileSync(join(root, "project/media/b.png"), "");
    const publicDir = join(root, "public");
    const projectDir = join(root, "project");
    expect(resolveMediaPath("/media/show/a.png", publicDir, projectDir)).toBe(join(publicDir, "media/show/a.png"));
    expect(resolveMediaPath("media/show/a.png#a.png", publicDir, projectDir)).toBe(join(publicDir, "media/show/a.png"));
    expect(resolveMediaPath("http://localhost:5173/media/show/a.png", publicDir, projectDir)).toBe(join(publicDir, "media/show/a.png"));
    expect(resolveMediaPath("media/b.png", publicDir, projectDir)).toBe(join(projectDir, "media/b.png"));
    expect(resolveMediaPath(join(projectDir, "media/b.png"), publicDir, "/nowhere")).toBe(join(projectDir, "media/b.png"));
    expect(() => resolveMediaPath("media/missing.png", publicDir, projectDir)).toThrow(/--media-root/);
  });
});

describe("render-project encoder", () => {
  it("reads raw RGBA from stdin and writes h264 yuv420p, with the soundtrack mapped when given", () => {
    const args = encoderArgs({ out: "o.mp4", width: 3584, height: 1024, fps: 30, codec: "h264", crf: 16, audio: "s.wav" });
    expect(args.join(" ")).toContain("-f rawvideo -pix_fmt rgba -s 3584x1024 -r 30 -i - -i s.wav -map 0:v:0 -map 1:a:0");
    expect(args.join(" ")).toContain("-c:v libx264 -preset medium -crf 16 -pix_fmt yuv420p");
    expect(encoderArgs({ out: "o.mov", width: 8, height: 8, fps: 24, codec: "prores", crf: 16 }).join(" ")).toContain("-c:v prores_ks -profile:v 3");
  });
});
