import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compileGraph, flattenComponents } from "@compiler/index.ts";
import type { CompiledGraph, FlattenedGraph } from "@compiler/index.ts";
import { createComponentSystem } from "@domain/components/registry.ts";
import type { ComponentRegistryView } from "@domain/components/index.ts";
import { loadProject } from "@domain/project/index.ts";
import type { RuntimeDiagnostic } from "@domain/types/diagnostics.ts";
import type { GraphDocument, GraphNode, ProjectDocument, ProjectSettings } from "@domain/types/graph.ts";
import type { NodeId } from "@domain/types/ids.ts";
import { effectiveParameterSchema } from "@domain/parameters/resolve.ts";
import { componentAddressedDefinition } from "@domain/parameters/slots.ts";
import { pictureFileKind, pictureFileUrl, type PictureFileKind } from "@domain/media/picture-file.ts";
import { allNodeDefinitions } from "@nodes/definitions/index.ts";
import { createNodeRegistry, type NodeRegistryView } from "@nodes/registry/registry.ts";
import { TIER_B_CAPABILITIES } from "@/examples/runner.ts";
import type { ParameterOverride } from "./args.ts";
import { staticValue } from "./audio.ts";
import type { PictureFit } from "./ffmpeg.ts";

/**
 * VN162 — a saved `.loom.json`, opened through the app's own loader (`loadProject`, with
 * schema and node migrations and the file's embedded component library registered into a
 * component-aware registry, `runExample`'s pairing), then read for what a headless render
 * must supply that the document does not carry: which picture each media texture shows,
 * where the file is on disk, and which Output is the frame.
 */

/** This checkout's root: `src/tooling/render-project/` is three levels down. */
export const CHECKOUT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export interface LoadedRenderProject {
  readonly path: string;
  readonly document: ProjectDocument;
  readonly components: ComponentRegistryView;
  readonly nodes: NodeRegistryView;
  readonly diagnostics: readonly RuntimeDiagnostic[];
}

export function loadRenderProject(path: string): LoadedRenderProject {
  const text = readFileSync(path, "utf8");
  const { components, nodes } = createComponentSystem(createNodeRegistry(allNodeDefinitions).view());
  const loaded = loadProject(text, { nodes, components });
  if (!loaded.ok) {
    throw new Error(`${path} did not load: ${loaded.reason}\n${loaded.diagnostics.map((d) => `  ${d.code}: ${d.message}`).join("\n")}`);
  }
  if (loaded.placeholders.length > 0) {
    throw new Error(`${path} holds node types this build does not have: ${[...new Set(loaded.placeholders.map((p) => p.type))].join(", ")}.`);
  }
  return { path: resolve(path), document: loaded.document, components: components.view(), nodes, diagnostics: loaded.diagnostics };
}

/** The node a `--set` names: by id first, then by name (`label`). */
function findNode(graph: GraphDocument, name: string): GraphNode | undefined {
  const byId = graph.nodes[name as NodeId];
  if (byId !== undefined) return byId;
  const named = Object.values(graph.nodes).filter((node) => node.label === name);
  if (named.length > 1) throw new Error(`--set: ${String(named.length)} nodes are named "${name}"; use the node id.`);
  return named[0];
}

/** The graph with every `--set` applied: each named parameter becomes the bare value given. */
export function applyOverrides(graph: GraphDocument, overrides: readonly ParameterOverride[], registry: NodeRegistryView): GraphDocument {
  if (overrides.length === 0) return graph;
  const nodes = { ...graph.nodes };
  for (const override of overrides) {
    const node = findNode({ ...graph, nodes }, override.node);
    if (node === undefined) throw new Error(`--set: no node "${override.node}" (an id or a name at the top of the graph).`);
    const schema = effectiveParameterSchema(registry.get(node.type), node.parameters);
    // `tint.r`: one component of a compound parameter, stored under its own key (§V113)
    if (schema[override.parameter] === undefined && componentAddressedDefinition(schema, override.parameter) === undefined) {
      throw new Error(`--set: ${node.label ?? node.id} (${node.type}) has no parameter "${override.parameter}". It has: ${Object.keys(schema).join(", ")}.`);
    }
    nodes[node.id] = { ...node, parameters: { ...node.parameters, [override.parameter]: override.value } } as GraphNode;
  }
  return { ...graph, nodes };
}

/**
 * Where a media URL lives on disk. `/media/...` and `media/...` are what the Vite dev server
 * serves out of `public/`, so they resolve against `mediaRoot` (default: this checkout's
 * `public/`); an absolute path that exists is taken as it is; anything else is tried beside
 * the project file.
 */
export function resolveMediaPath(url: string, mediaRoot: string, projectDir: string): string {
  const clean = decodeURIComponent(url.split("#")[0]?.split("?")[0] ?? url);
  if (/^[a-z]+:\/\//i.test(clean) && !clean.startsWith("file://")) {
    const path = new URL(clean).pathname.replace(/^\/+/, "");
    const served = join(mediaRoot, path);
    if (existsSync(served)) return served;
    throw new Error(`Media "${url}" is a URL; only what public/ serves can be read offline (looked for ${served}).`);
  }
  const local = clean.startsWith("file://") ? fileURLToPath(clean) : clean;
  if (isAbsolute(local) && existsSync(local)) return local;
  const relative = local.replace(/^\/+/, "");
  const candidates = [join(mediaRoot, relative), join(projectDir, relative)];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) throw new Error(`Media "${url}" is not on disk (looked for ${candidates.join(" and ")}). Pass --media-root.`);
  return found;
}

export interface MediaTexture {
  readonly nodeId: NodeId;
  readonly name: string;
  readonly url: string;
  readonly kind: PictureFileKind;
  readonly fit: PictureFit;
  /** The plan's texture size, which the fed bytes must fill. */
  readonly size: readonly [number, number];
  /** The node's own output size: its fit pass maps the texture into this. */
  readonly target: readonly [number, number] | undefined;
}

export interface PreparedPlan {
  readonly flattened: FlattenedGraph;
  readonly plan: CompiledGraph;
  readonly outputNodeId: string;
  readonly media: readonly MediaTexture[];
}

/**
 * One structural compile, before a device is opened, to learn what the render must feed:
 * the media textures the plan actually holds (a pruned branch has none, and the harness
 * refuses a picture for a texture the plan lacks) and the Output node whose frame is the
 * picture. Tier-B capabilities: which resources exist does not depend on the device.
 */
export function preparePlan(graph: GraphDocument, settings: ProjectSettings, project: LoadedRenderProject): PreparedPlan {
  const flattened = flattenComponents({ graph, registry: project.nodes, components: project.components });
  const plan = compileGraph({ graph, settings, registry: project.nodes, capabilities: TIER_B_CAPABILITIES, flattened });
  const outputs = Object.keys(flattened.graph.nodes).sort().filter((id) => flattened.graph.nodes[id as NodeId]?.type === "output");
  const outputNodeId = outputs.includes("out") ? "out" : outputs[0];
  if (outputNodeId === undefined) throw new Error(`${project.path} has no Output node; there is no frame to render.`);
  const media: MediaTexture[] = [];
  for (const resource of plan.resources) {
    const sourceId = (resource as { sourceId?: unknown }).sourceId;
    const size = (resource as { size?: readonly [number, number] }).size;
    if (typeof sourceId !== "string" || !sourceId.startsWith("media:") || size === undefined) continue;
    const nodeId = sourceId.slice("media:".length) as NodeId;
    const node = flattened.graph.nodes[nodeId];
    if (node === undefined) continue;
    const url = pictureFileUrl(staticValue(node, "file"));
    if (url.trim() === "") continue;
    const fit = staticValue(node, "imageFit");
    const target = plan.outputs.find((output) => output.nodeId === nodeId)?.size;
    media.push({
      nodeId,
      name: node.label ?? nodeId,
      url,
      kind: pictureFileKind(url),
      fit: fit === "fill" || fit === "stretch" ? fit : "fit",
      size,
      target,
    });
  }
  return { flattened, plan, outputNodeId, media };
}
