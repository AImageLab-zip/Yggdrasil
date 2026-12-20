/**
 * The mesh viewer (spec §5): a surface mesh (STL, PLY, OBJ) drawn in 3D with VTK.js, read
 * whole through the host's decrypting reader and parsed in memory (`@yggdrasil/deid/mesh`), never
 * through a Blob or URL. The camera is orthographic and turns about the mesh: drag to turn it,
 * right or middle drag to pan, the wheel or a pinch to zoom, with keys and buttons for each.
 *
 * Shapes are the workspace's, as `mesh` selectors: landmarks are points on the surface (a click
 * with a point task's tool places one where the ray under the pointer meets the mesh; drag the
 * selected one to move it), and regions are sets of vertices painted with a region task's brush
 * (Shift erases, Ctrl starts a new region). Picking is this viewer's own (`mesh.ts`), from the same
 * camera VTK draws with, so what the reader clicks is what gets stored. Not Cornerstone: a mesh is
 * no image.
 */
import "@kitware/vtk.js/Rendering/OpenGL/Profiles/Geometry";
import vtkDataArray from "@kitware/vtk.js/Common/Core/DataArray";
import vtkPolyData from "@kitware/vtk.js/Common/DataModel/PolyData";
import vtkSphereSource from "@kitware/vtk.js/Filters/Sources/SphereSource";
import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor";
import vtkMapper from "@kitware/vtk.js/Rendering/Core/Mapper";
import { Resolve } from "@kitware/vtk.js/Rendering/Core/Mapper/CoincidentTopologyHelper";
import vtkRenderer from "@kitware/vtk.js/Rendering/Core/Renderer";
import vtkRenderWindow from "@kitware/vtk.js/Rendering/Core/RenderWindow";
import vtkOpenGLRenderWindow from "@kitware/vtk.js/Rendering/OpenGL/RenderWindow";
import { type Mesh, type MeshFormat, readMesh } from "@yggdrasil/deid/mesh";
import type { ViewerProps } from "@yggdrasil/plugin-api";
import type { MeshAssetStructure, Selector, Target } from "@yggdrasil/specs";
import { cn, ToggleButton } from "@yggdrasil/ui";
import {
  LOADING_ONLY,
  REGION_BRUSH_SIZE,
  regionBrushRadius,
  releaseFocus,
  type Shape,
  ShapeLayerContext,
  SizeObserver,
  ToolAction,
  ToolbarGroup,
  useShapeLayer,
  useShortcut,
  useViewerCell,
  ViewerSpinner,
} from "@yggdrasil/viewer-shell";
import { Maximize, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { defineMessage, defineMessages, useIntl } from "react-intl";
import {
  diagonal,
  difference,
  dragOrbit,
  fitCamera,
  type Hit,
  length,
  type MeshCamera,
  type Neighbours,
  orbit,
  pan,
  pick,
  project,
  rayAt,
  regionFaces,
  sortedIndices,
  sub,
  surfaceNear,
  type Tint,
  union,
  type Vec3,
  type ViewSize,
  vertexAt,
  vertexNeighbours,
  vertexNormals,
  zoom,
} from "./mesh.ts";
import { Drafts, ShapeKeys, seriesShapes } from "./ShapeOverlay.tsx";

const messages = defineMessages({
  group: { id: "meshViewer.group", defaultMessage: "Mesh viewer" },
  tools: { id: "meshViewer.tools", defaultMessage: "Mesh tools" },
  zoomIn: { id: "meshViewer.zoomIn", defaultMessage: "Zoom in" },
  zoomOut: { id: "meshViewer.zoomOut", defaultMessage: "Zoom out" },
  fit: { id: "meshViewer.fit", defaultMessage: "Fit (front view)" },
  left: { id: "meshViewer.left", defaultMessage: "Turn left" },
  right: { id: "meshViewer.right", defaultMessage: "Turn right" },
  up: { id: "meshViewer.up", defaultMessage: "Tip back" },
  down: { id: "meshViewer.down", defaultMessage: "Tip forward" },
  smaller: { id: "meshViewer.smaller", defaultMessage: "Smaller brush" },
  larger: { id: "meshViewer.larger", defaultMessage: "Larger brush" },
  loading: { id: "meshViewer.loading", defaultMessage: "Loading the mesh…" },
  failed: { id: "meshViewer.failed", defaultMessage: "Mesh failed to load." },
  notMesh: {
    id: "meshViewer.notMesh",
    defaultMessage: "No readable mesh.",
  },
  noWebgl: {
    id: "meshViewer.noWebgl",
    defaultMessage: "3D unavailable (WebGL off).",
  },
  shapes: { id: "meshViewer.shapes", defaultMessage: "Shapes on this mesh" },
});
const sizeMessage = defineMessage<{ vertices: number; faces: number }>({
  id: "meshViewer.size",
  defaultMessage: "{vertices, number} vertices · {faces, number} triangles",
});
const landmarkMessage = defineMessage<{ label: string; x: string; y: string; z: string }>({
  id: "meshViewer.landmark",
  defaultMessage: "{label} at {x}, {y}, {z}",
});
const regionMessage = defineMessage<{ label: string; count: number }>({
  id: "meshViewer.region",
  defaultMessage: "{label}: {count, plural, one {# vertex} other {# vertices}}",
});

/** The mesh's colour where the file gives none (a light bone). */
const BASE: readonly [number, number, number] = [214, 209, 196];
const BACKGROUND: [number, number, number] = [0.07, 0.08, 0.09];
/** A zoom step of the buttons and keys, and a wheel notch's (deltaY 100). */
const STEP = 1.25;
/** A turn of the arrow keys. */
const TURN = Math.PI / 12;
/** How far a press may move and still be a click, in pixels. */
const CLICK = 4;
/** How near a landmark a press picks it, in pixels. */
const NEAR = 12;
/** A step of the brush's size with the [ and ] keys, along the task panel's slider (0–1). */
const BRUSH_STEP = 0.05;

type Status =
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "error"; message: "failed" | "notMesh" | "noWebgl" };

/** A stroke of the region brush in progress: the vertices it covered. */
interface Stroke {
  readonly erase: boolean;
  readonly fresh: boolean;
  readonly vertices: Set<number>;
}

/** What this viewer draws of a shape: its key, colours and geometry. */
interface Drawn {
  readonly shape: Shape;
  readonly point?: Vec3;
  readonly indices?: readonly number[];
}

const meshShapes = (shapes: readonly Shape[]): Drawn[] =>
  shapes.flatMap((shape): Drawn[] => {
    const selector = shape.selector;
    if (selector.space !== "mesh" || !selector.geometry) return [];
    const geometry = selector.geometry;
    if (geometry.type === "Point") {
      const [x = 0, y = 0, z = 0] = geometry.coordinates;
      return [{ shape, point: [x, y, z] }];
    }
    return [{ shape, indices: geometry.indices }];
  });

/** Whether `indices` (ascending) holds `vertex`. */
function holds(indices: readonly number[], vertex: number): boolean {
  let low = 0;
  let high = indices.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const value = indices[middle] as number;
    if (value === vertex) return true;
    if (value < vertex) low = middle + 1;
    else high = middle - 1;
  }
  return false;
}

/** The corners of the triangle under a hit: where the brush starts along the surface. */
function cornersOf(view: MeshView, hit: Hit): number[] {
  return [0, 1, 2].map((corner) => view.mesh.faces[hit.face * 3 + corner] as number);
}

/** A lit actor for `data`, coloured directly by its point or cell RGB scalars. */
function surfaceActor(data: vtkPolyData, by: "point" | "cell"): vtkActor {
  const mapper = vtkMapper.newInstance();
  mapper.setInputData(data);
  mapper.setScalarVisibility(true);
  mapper.setColorModeToDirectScalars();
  if (by === "point") mapper.setScalarModeToUsePointData();
  else mapper.setScalarModeToUseCellData();
  const actor = vtkActor.newInstance();
  actor.setMapper(mapper);
  actor.getProperty().setAmbient(0.15);
  actor.getProperty().setDiffuse(0.85);
  actor.getProperty().setSpecular(0.15);
  actor.getProperty().setSpecularPower(20);
  // Both sides lit: scans are open surfaces seen from inside too.
  actor.getProperty().setBackfaceCulling(false);
  return actor;
}

/**
 * The view of one mesh: VTK's render window, the camera, the colours and landmark spheres, and
 * picking. React state reads its camera through `subscribe` and `current`.
 */
class MeshView {
  readonly mesh: Mesh;
  readonly structure: MeshAssetStructure;
  readonly diagonal: number;
  camera: MeshCamera;
  size: ViewSize = { width: 1, height: 1 };
  private readonly renderWindow = vtkRenderWindow.newInstance();
  private readonly glWindow = vtkOpenGLRenderWindow.newInstance();
  private readonly renderer = vtkRenderer.newInstance({ background: BACKGROUND });
  private readonly polyData = vtkPolyData.newInstance();
  private readonly baseColors: Uint8Array;
  /** The regions, drawn over the surface: the triangles they cover, one colour each. */
  private readonly regionData = vtkPolyData.newInstance();
  private readonly regionCells: Uint32Array;
  private readonly regionColors: Uint8Array;
  /** Each vertex's neighbours along the surface, for the brush. */
  readonly neighbours: Neighbours;
  private spheres: { actor: vtkActor; source: vtkSphereSource; mapper: vtkMapper }[] = [];
  private readonly listeners = new Set<() => void>();
  private frame = 0;
  private closed = false;
  /** What was drawn last, to colour again only when it changes. */
  private drawn: readonly Drawn[] = [];
  private selected: string | null = null;
  private stroke: {
    readonly erase: boolean;
    readonly color: string;
    readonly vertices: Iterable<number>;
  } | null = null;

  constructor(host: HTMLElement, mesh: Mesh, structure: MeshAssetStructure) {
    this.mesh = mesh;
    this.structure = structure;
    const min = structure.min as unknown as Vec3;
    const max = structure.max as unknown as Vec3;
    this.diagonal = diagonal(min, max);
    this.camera = fitCamera(min, max);

    const vertices = mesh.positions.length / 3;
    this.baseColors = mesh.colors ? mesh.colors.slice() : new Uint8Array(vertices * 3);
    if (!mesh.colors) {
      for (let i = 0; i < vertices; i++) this.baseColors.set(BASE, i * 3);
    }
    this.neighbours = vertexNeighbours(mesh.faces, vertices);
    this.regionCells = new Uint32Array((mesh.faces.length / 3) * 4);
    this.regionColors = new Uint8Array(mesh.faces.length);

    const cells = new Uint32Array((mesh.faces.length / 3) * 4);
    for (let f = 0, c = 0; f < mesh.faces.length; f += 3, c += 4) {
      cells[c] = 3;
      cells[c + 1] = mesh.faces[f] as number;
      cells[c + 2] = mesh.faces[f + 1] as number;
      cells[c + 3] = mesh.faces[f + 2] as number;
    }
    this.polyData.getPoints().setData(mesh.positions, 3);
    this.polyData.getPolys().setData(cells);
    const normals = vtkDataArray.newInstance({
      name: "Normals",
      numberOfComponents: 3,
      values: vertexNormals(mesh.positions, mesh.faces),
    });
    this.polyData.getPointData().setNormals(normals);
    this.polyData.getPointData().setScalars(
      vtkDataArray.newInstance({
        name: "Colors",
        numberOfComponents: 3,
        values: this.baseColors,
      }),
    );
    this.renderer.addActor(surfaceActor(this.polyData, "point"));
    // The regions share the surface's points and normals and are drawn a hair in front of it.
    this.regionData.setPoints(this.polyData.getPoints());
    this.regionData.getPointData().setNormals(normals);
    const regions = surfaceActor(this.regionData, "cell");
    const regionMapper = regions.getMapper() as vtkMapper;
    regionMapper.setResolveCoincidentTopology(Resolve.PolygonOffset);
    regionMapper.setRelativeCoincidentTopologyPolygonOffsetParameters(-3, -4);
    this.renderer.addActor(regions);
    this.renderWindow.addRenderer(this.renderer);
    this.renderWindow.addView(this.glWindow);
    this.glWindow.setContainer(host as HTMLDivElement);
    const canvas = this.glWindow.getCanvas();
    if (canvas) {
      canvas.style.width = "100%";
      canvas.style.height = "100%";
      canvas.style.display = "block";
    }
  }

  /** Whether the browser gives VTK a WebGL context (it throws when there is none). */
  usable(): boolean {
    try {
      this.glWindow.initialize();
      return true;
    } catch {
      return false;
    }
  }

  resize(width: number, height: number) {
    this.size = { width: Math.max(1, width), height: Math.max(1, height) };
    // The window that shows it: the page's, or the pop-out window's (another screen, maybe).
    const ratio = this.glWindow.getCanvas()?.ownerDocument.defaultView?.devicePixelRatio || 1;
    this.glWindow.setSize(
      Math.max(1, Math.floor(this.size.width * ratio)),
      Math.max(1, Math.floor(this.size.height * ratio)),
    );
    this.request();
  }

  setCamera(camera: MeshCamera) {
    this.camera = camera;
    this.request();
    for (const listener of this.listeners) listener();
  }

  fit() {
    this.setCamera(
      fitCamera(this.structure.min as unknown as Vec3, this.structure.max as unknown as Vec3),
    );
  }

  zoomBy(factor: number, at?: readonly [number, number]) {
    const limits = [this.diagonal * 1e-4, this.diagonal * 10] as const;
    this.setCamera(zoom(this.camera, factor, this.size, at, limits));
  }

  /** How deep rays start in front of the target, so they begin outside the mesh. */
  private depth(): number {
    const centre = this.structure.min.map(
      (low, axis) => (low + (this.structure.max[axis] as number)) / 2,
    ) as unknown as Vec3;
    return this.diagonal * 2 + length(sub(this.camera.target, centre));
  }

  /** The surface under screen point `at`, if any. */
  pickAt(at: readonly [number, number]): Hit | null {
    return pick(
      this.mesh.positions,
      this.mesh.faces,
      rayAt(this.camera, this.size, at, this.depth()),
    );
  }

  /** Where model point `p` is on screen (pixels from the view's top left). */
  screenOf(p: Vec3): [number, number] {
    return project(this.camera, this.size, p);
  }

  /** Draws `shapes`, `selected` highlighted, and the brush stroke in progress. */
  show(
    shapes: readonly Drawn[],
    selected: string | null,
    stroke: {
      readonly erase: boolean;
      readonly color: string;
      readonly vertices: Iterable<number>;
    } | null,
  ) {
    this.drawn = shapes;
    this.selected = selected;
    this.stroke = stroke;
    this.colour();
    this.place();
    this.request();
  }

  private colour() {
    const tints: Tint[] = [];
    for (const { shape, indices } of this.drawn) {
      if (!indices) continue;
      const alpha = shape.proposal ? 0.4 : shape.key === this.selected ? 0.85 : 0.65;
      tints.push({ indices, color: shape.color, alpha });
    }
    const stroke = this.stroke;
    if (stroke && !stroke.erase) {
      tints.push({ indices: stroke.vertices, color: stroke.color, alpha: 0.85 });
    }
    const count = regionFaces(
      this.mesh.faces,
      this.baseColors,
      tints,
      stroke?.erase ? stroke.vertices : null,
      this.regionCells,
      this.regionColors,
    );
    this.regionData.getPolys().setData(this.regionCells.subarray(0, count * 4));
    this.regionData.getCellData().setScalars(
      vtkDataArray.newInstance({
        name: "Colors",
        numberOfComponents: 3,
        values: this.regionColors.subarray(0, count * 3),
      }),
    );
    this.regionData.modified();
  }

  private place() {
    const points = this.drawn.filter((drawn) => drawn.point);
    while (this.spheres.length > points.length) {
      const sphere = this.spheres.pop();
      if (!sphere) break;
      this.renderer.removeActor(sphere.actor);
      sphere.actor.delete();
      sphere.mapper.delete();
      sphere.source.delete();
    }
    while (this.spheres.length < points.length) {
      const source = vtkSphereSource.newInstance({ thetaResolution: 16, phiResolution: 12 });
      const mapper = vtkMapper.newInstance();
      mapper.setInputConnection(source.getOutputPort());
      const actor = vtkActor.newInstance();
      actor.setMapper(mapper);
      this.renderer.addActor(actor);
      this.spheres.push({ actor, source, mapper });
    }
    const radius = this.diagonal * 0.008;
    points.forEach(({ shape, point }, index) => {
      const sphere = this.spheres[index];
      if (!sphere || !point) return;
      const selected = shape.key === this.selected;
      sphere.source.setCenter(point[0], point[1], point[2]);
      sphere.source.setRadius(selected ? radius * 1.6 : radius);
      const [r, g, b] = [1, 3, 5].map(
        (at) => Number.parseInt(shape.color.slice(at, at + 2), 16) / 255,
      );
      sphere.actor.getProperty().setColor(r ?? 1, g ?? 1, b ?? 1);
      sphere.actor.getProperty().setOpacity(shape.proposal ? 0.5 : 1);
    });
  }

  /** Renders on the next animation frame (once, however many changes come before it). */
  request() {
    if (this.frame || this.closed) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.render();
    });
  }

  /** Red, green and blue at a view point (CSS pixels), read from WebGL after a render. */
  pixel([x, y]: readonly [number, number]): [number, number, number] {
    const canvas = this.glWindow.getCanvas();
    const gl = canvas?.getContext("webgl2") ?? canvas?.getContext("webgl");
    if (!canvas || !gl) return [-1, -1, -1];
    const ratio = canvas.width / this.size.width;
    const out = new Uint8Array(4);
    gl.readPixels(
      Math.floor(x * ratio),
      Math.floor(canvas.height - 1 - y * ratio),
      1,
      1,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      out,
    );
    return [out[0] ?? 0, out[1] ?? 0, out[2] ?? 0];
  }

  render() {
    if (this.closed) return;
    const vtkCamera = this.renderer.getActiveCamera();
    const { target, direction, up } = this.camera;
    const distance = this.depth();
    vtkCamera.setParallelProjection(true);
    vtkCamera.setFocalPoint(target[0], target[1], target[2]);
    vtkCamera.setPosition(
      target[0] - direction[0] * distance,
      target[1] - direction[1] * distance,
      target[2] - direction[2] * distance,
    );
    vtkCamera.setViewUp(up[0], up[1], up[2]);
    vtkCamera.setParallelScale(this.camera.scale);
    this.renderer.resetCameraClippingRange();
    this.renderWindow.render();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  current = (): MeshCamera => this.camera;

  close() {
    this.closed = true;
    cancelAnimationFrame(this.frame);
    for (const sphere of this.spheres) {
      sphere.actor.delete();
      sphere.mapper.delete();
      sphere.source.delete();
    }
    this.spheres = [];
    this.renderWindow.removeView(this.glWindow);
    this.glWindow.setContainer(null);
    this.glWindow.delete();
    this.renderer.delete();
    this.renderWindow.delete();
    this.polyData.delete();
  }
}

/** The test hooks of a mesh viewer (`globalThis.__yggViewers`, end-to-end tests only). */
export interface MeshHook {
  readonly kind: "mesh";
  /** Where model point `p` is in the page (client pixels), for mouse events. */
  clientPoint(p: [number, number, number]): [number, number];
  /** The surface point under a page point, if any. */
  pickClient(point: [number, number]): [number, number, number] | null;
  /** Renders now. */
  render(): void;
  /** Red, green and blue drawn at a page point, read right after rendering. */
  sample(point: [number, number]): [number, number, number];
}

function expose(id: string, view: MeshView | null, host: HTMLElement | null) {
  const hooks = globalThis.__yggViewers as Record<string, unknown> | undefined;
  if (!hooks) return;
  if (!view || !host) {
    delete hooks[id];
    return;
  }
  const hook: MeshHook = {
    kind: "mesh",
    clientPoint(p) {
      const box = host.getBoundingClientRect();
      const [x, y] = view.screenOf(p);
      return [box.left + x, box.top + y];
    },
    pickClient([x, y]) {
      const box = host.getBoundingClientRect();
      const hit = view.pickAt([x - box.left, y - box.top]);
      return hit ? [...hit.point] : null;
    },
    render: () => view.render(),
    sample([x, y]) {
      const box = host.getBoundingClientRect();
      view.render();
      return view.pixel([x - box.left, y - box.top]);
    },
  };
  hooks[id] = hook;
}

export default function MeshViewer({ target, assets, read }: ViewerProps) {
  const intl = useIntl();
  const { active } = useViewerCell();
  const element = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [view, setView] = useState<MeshView | null>(null);
  const [stroke, setStroke] = useState<Stroke | null>(null);
  const [cursor, setCursor] = useState<[number, number] | null>(null);
  const drafts = useMemo(() => new Drafts(), []);
  const layer = useShapeLayer();
  const asset = assets.find((candidate) => candidate.meta.mesh);
  const assetId = asset?.id;
  const format = asset?.meta.format as MeshFormat | undefined;
  const latestAsset = useRef(asset);
  latestAsset.current = asset;

  // Load and parse the mesh, then set up VTK.
  useEffect(() => {
    const host = element.current;
    if (!host) return;
    if (!assetId || !format) {
      setStatus({ kind: "error", message: "notMesh" });
      return;
    }
    let closed = false;
    let current: MeshView | null = null;
    let observer: SizeObserver | null = null;
    setStatus({ kind: "loading" });
    (async () => {
      const bytes = await read(assetId);
      if (closed) return;
      const mesh = readMesh(bytes, format);
      const structure = latestAsset.current?.meta.mesh;
      if (!structure) throw new Error("no mesh structure");
      const meshView = new MeshView(host, mesh, structure);
      current = meshView;
      if (!meshView.usable()) {
        setStatus({ kind: "error", message: "noWebgl" });
        return;
      }
      const box = host.getBoundingClientRect();
      meshView.resize(box.width, box.height);
      observer = new SizeObserver(() => {
        const next = host.getBoundingClientRect();
        meshView.resize(next.width, next.height);
      });
      observer.observe(host);
      setView(meshView);
      setStatus({ kind: "ready" });
    })().catch((error: unknown) => {
      if (closed) return;
      console.error(error);
      setStatus({ kind: "error", message: "failed" });
    });
    return () => {
      closed = true;
      observer?.disconnect();
      current?.close();
      setView(null);
    };
  }, [assetId, format, read]);

  useEffect(() => {
    expose(target.id, view, element.current);
    return () => expose(target.id, null, null);
  }, [target.id, view]);

  const ours = useMemo(
    () => meshShapes(seriesShapes(layer?.shapes ?? [], target.id, assets)),
    [layer?.shapes, target.id, assets],
  );
  const tool = layer?.tool && layer.series === target.id ? layer.tool : null;
  const regionTool = tool?.geometry === "VertexSet" ? tool : null;
  const pointTool = tool?.geometry === "Point" ? tool : null;
  const selected = layer?.selected ?? null;
  // The task panel's brush: its size and whether it erases.
  const brushSize = layer?.brush?.size ?? REGION_BRUSH_SIZE;
  const erasing = layer?.brush?.erase ?? false;
  const radius = view ? regionBrushRadius(brushSize, view.diagonal) : null;

  useEffect(() => {
    view?.show(
      ours,
      selected,
      stroke && regionTool
        ? { erase: stroke.erase, color: regionTool.color, vertices: stroke.vertices }
        : null,
    );
  }, [view, ours, selected, stroke, regionTool]);

  // The latest of everything the pointer handlers read, so they are bound once per view.
  const latest = useRef({ layer, tool, regionTool, pointTool, ours, radius, erasing, assetId });
  latest.current = { layer, tool, regionTool, pointTool, ours, radius, erasing, assetId };

  /** What new shapes lie on: the series, or the mesh asset for asset-level tasks. */
  const targetFor = (level: "series" | "asset"): Target =>
    level === "asset" && latest.current.assetId
      ? { kind: "asset", id: latest.current.assetId }
      : { kind: "series", id: target.id };

  /** The reader's region a stroke of the armed brush changes, if one is selected. */
  const strokeTarget = (): Drawn | undefined => {
    const { layer, regionTool, ours } = latest.current;
    if (!layer || !regionTool) return undefined;
    return ours.find(
      ({ shape, indices }) =>
        indices &&
        shape.key === layer.selected &&
        shape.own &&
        shape.editable &&
        shape.taskId === regionTool.taskId &&
        shape.label === regionTool.label &&
        shape.color === regionTool.color,
    );
  };

  /** Ends a brush stroke: the vertices go into (or out of) the reader's regions. */
  const commit = (done: Stroke) => {
    const { layer, regionTool, ours } = latest.current;
    if (!layer || !regionTool || done.vertices.size === 0) return;
    const painted = sortedIndices(done.vertices);
    const selector = (indices: readonly number[]): Selector => ({
      space: "mesh",
      geometry: { type: "VertexSet", indices: [...indices] as [number, ...number[]] },
    });
    const into = done.fresh ? undefined : strokeTarget();
    if (!done.erase) {
      if (into?.indices) layer.change(into.shape.key, selector(union(into.indices, painted)));
      else layer.add(targetFor(regionTool.level), selector(painted));
      return;
    }
    // Erasing: from the selected region, else from every region of the reader's of the task.
    const regions = into
      ? [into]
      : ours.filter(
          ({ shape, indices }) =>
            indices && shape.own && shape.editable && shape.taskId === regionTool.taskId,
        );
    for (const { shape, indices } of regions) {
      if (!indices) continue;
      const left = difference(indices, painted);
      if (left.length === indices.length) continue;
      if (left.length === 0) layer.remove(shape.key);
      else layer.change(shape.key, selector(left));
    }
  };

  /** The landmark of this mesh nearest screen point `at`, within reach. */
  const landmarkAt = (meshView: MeshView, at: readonly [number, number]): Drawn | undefined => {
    let best: Drawn | undefined;
    let bestDistance: number = NEAR;
    for (const drawn of latest.current.ours) {
      if (!drawn.point) continue;
      const [x, y] = meshView.screenOf(drawn.point);
      const distance = Math.hypot(x - at[0], y - at[1]);
      if (distance <= bestDistance) {
        best = drawn;
        bestDistance = distance;
      }
    }
    return best;
  };

  /** Selects what lies under a click: a landmark, else a region holding the vertex hit. */
  const selectAt = (meshView: MeshView, at: readonly [number, number]) => {
    const { layer, ours } = latest.current;
    if (!layer) return;
    const landmark = landmarkAt(meshView, at);
    if (landmark) {
      layer.select(landmark.shape.key);
      return;
    }
    const hit = meshView.pickAt(at);
    if (hit) {
      const vertices = [0, 1, 2].map(
        (corner) => meshView.mesh.faces[hit.face * 3 + corner] as number,
      );
      const nearest = vertices.reduce((a, b) =>
        length(sub(vertexAt(meshView.mesh.positions, a), hit.point)) <=
        length(sub(vertexAt(meshView.mesh.positions, b), hit.point))
          ? a
          : b,
      );
      const regions = ours.filter(({ indices }) => indices && holds(indices, nearest));
      const region = regions.find(({ shape }) => shape.own) ?? regions[0];
      if (region) {
        layer.select(region.shape.key);
        return;
      }
    }
    layer.select(null);
  };

  /** Adds a landmark of the armed point tool at a surface point. */
  const placeLandmark = (point: Vec3) => {
    const { layer, pointTool } = latest.current;
    if (!layer || !pointTool) return;
    layer.add(targetFor(pointTool.level), {
      space: "mesh",
      geometry: { type: "Point", coordinates: [point[0], point[1], point[2]] },
    });
  };

  /** Places the armed shape at the view's centre: the keyboard's way to draw. */
  const placeAtCentre = (): boolean => {
    const meshView = viewRef.current;
    const { pointTool, regionTool, radius } = latest.current;
    if (!meshView || (!pointTool && !regionTool)) return false;
    const hit = meshView.pickAt([meshView.size.width / 2, meshView.size.height / 2]);
    if (!hit) return false;
    if (pointTool) placeLandmark(hit.point);
    else if (radius) {
      const vertices = new Set(
        surfaceNear(
          meshView.mesh.positions,
          meshView.neighbours,
          cornersOf(meshView, hit),
          hit.point,
          hit.point,
          radius,
        ),
      );
      commit({ erase: latest.current.erasing, fresh: false, vertices });
    }
    return true;
  };
  const viewRef = useRef<MeshView | null>(null);
  viewRef.current = view;

  useEffect(() => {
    const handle = {
      drafting: () => false,
      finish: () => {},
      cancel: () => {},
      back: () => {},
      place: () => (latest.current.layer?.series === target.id ? placeAtCentre() : false),
      picking: () => false,
      release: () => {},
      nudge: () => {},
      removePicked: () => false,
      cycle: () => {},
    };
    const leave = drafts.join(handle);
    const unplace = layer?.placers?.join(handle.place);
    return () => {
      leave();
      unplace?.();
    };
  }, [drafts, layer?.placers, target.id]);

  // Pointer and wheel: turn, pan, zoom, place, paint, move, select.
  useEffect(() => {
    const host = element.current;
    if (!host || !view) return;
    const pointers = new Map<number, [number, number]>();
    let pinch: { distance: number } | null = null;
    type Gesture =
      | { kind: "orbit"; start: [number, number]; moved: boolean }
      | { kind: "pan" }
      | { kind: "paint"; stroke: Stroke }
      | { kind: "move"; key: string; point: Vec3 | null };
    let gesture: Gesture | null = null;
    const local = (event: PointerEvent | WheelEvent): [number, number] => {
      const box = host.getBoundingClientRect();
      return [event.clientX - box.left, event.clientY - box.top];
    };
    // The stroke covers the band from the last point the pointer was over to this one, so a
    // quick stroke is one smooth band rather than a row of dabs.
    let last: Vec3 | null = null;
    const brushAt = (at: readonly [number, number], into: Stroke) => {
      const { radius } = latest.current;
      const hit = view.pickAt(at);
      if (!hit || !radius) {
        last = null;
        return;
      }
      const from = last ?? hit.point;
      last = hit.point;
      const covered = surfaceNear(
        view.mesh.positions,
        view.neighbours,
        cornersOf(view, hit),
        from,
        hit.point,
        radius,
      );
      for (const vertex of covered) into.vertices.add(vertex);
      setStroke({ ...into });
    };
    const down = (event: PointerEvent) => {
      if (event.defaultPrevented) return;
      releaseFocus(event.target as Node);
      const at = local(event);
      pointers.set(event.pointerId, at);
      host.setPointerCapture?.(event.pointerId);
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()] as [[number, number], [number, number]];
        pinch = { distance: Math.hypot(a[0] - b[0], a[1] - b[1]) };
        if (gesture?.kind === "paint") setStroke(null);
        gesture = null;
        return;
      }
      const { layer, regionTool, tool } = latest.current;
      if (event.button === 1 || (event.button === 0 && event.shiftKey && !tool)) {
        gesture = { kind: "pan" };
        return;
      }
      if (event.button === 2) {
        // With a tool armed the primary button draws, so the secondary turns; else it pans.
        gesture = tool ? { kind: "orbit", start: at, moved: true } : { kind: "pan" };
        return;
      }
      if (event.button !== 0) return;
      if (regionTool) {
        const stroke: Stroke = {
          erase: event.shiftKey || latest.current.erasing,
          fresh: event.ctrlKey || event.metaKey,
          vertices: new Set(),
        };
        gesture = { kind: "paint", stroke };
        last = null;
        brushAt(at, stroke);
        return;
      }
      // Dragging the selected landmark of the reader's moves it over the surface.
      const near = !tool ? landmarkAt(view, at) : undefined;
      if (near && layer && near.shape.key === layer.selected && near.shape.editable) {
        gesture = { kind: "move", key: near.shape.key, point: null };
        return;
      }
      gesture = { kind: "orbit", start: at, moved: false };
    };
    const move = (event: PointerEvent) => {
      const at = local(event);
      if (latest.current.regionTool) setCursor(at);
      const last = pointers.get(event.pointerId);
      if (!last) return;
      pointers.set(event.pointerId, at);
      if (pointers.size === 2 && pinch) {
        const other = [...pointers.entries()].find(([id]) => id !== event.pointerId)?.[1];
        if (!other) return;
        const distance = Math.hypot(at[0] - other[0], at[1] - other[1]);
        const middle: [number, number] = [(at[0] + other[0]) / 2, (at[1] + other[1]) / 2];
        let camera = view.camera;
        if (pinch.distance > 0) camera = zoom(camera, distance / pinch.distance, view.size, middle);
        camera = pan(camera, (at[0] - last[0]) / 2, (at[1] - last[1]) / 2, view.size);
        view.setCamera(camera);
        pinch = { distance };
        return;
      }
      if (!gesture) return;
      const dx = at[0] - last[0];
      const dy = at[1] - last[1];
      switch (gesture.kind) {
        case "pan":
          view.setCamera(pan(view.camera, dx, dy, view.size));
          break;
        case "orbit":
          if (!gesture.moved) {
            const travelled = Math.hypot(at[0] - gesture.start[0], at[1] - gesture.start[1]);
            if (travelled < CLICK) return;
            gesture.moved = true;
          }
          view.setCamera(dragOrbit(view.camera, dx, dy, view.size));
          break;
        case "paint":
          brushAt(at, gesture.stroke);
          break;
        case "move": {
          const hit = view.pickAt(at);
          if (hit) gesture.point = hit.point;
          break;
        }
      }
    };
    const up = (event: PointerEvent) => {
      const at = local(event);
      pointers.delete(event.pointerId);
      if (pointers.size < 2) pinch = null;
      const ended = gesture;
      gesture = null;
      if (!ended || event.type === "pointercancel") {
        if (ended?.kind === "paint") setStroke(null);
        return;
      }
      if (ended.kind === "paint") {
        commit(ended.stroke);
        setStroke(null);
      } else if (ended.kind === "move" && ended.point) {
        latest.current.layer?.change(ended.key, {
          space: "mesh",
          geometry: { type: "Point", coordinates: [...ended.point] },
        });
      } else if (ended.kind === "orbit" && !ended.moved) {
        if (latest.current.pointTool) {
          const hit = view.pickAt(at);
          if (hit) placeLandmark(hit.point);
        } else if (!latest.current.tool) selectAt(view, at);
      }
    };
    const leave = () => setCursor(null);
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const notches = event.deltaMode === 0 ? event.deltaY / 100 : event.deltaY / 3;
      view.zoomBy(STEP ** -notches, local(event));
    };
    const listeners: [string, EventListener, AddEventListenerOptions?][] = [
      ["pointerdown", down as EventListener],
      ["pointermove", move as EventListener],
      ["pointerup", up as EventListener],
      ["pointercancel", up as EventListener],
      ["pointerleave", leave],
      ["wheel", wheel as EventListener, { passive: false }],
      ["contextmenu", (event) => event.preventDefault()],
    ];
    for (const [type, listener, options] of listeners) {
      host.addEventListener(type, listener, options);
    }
    return () => {
      for (const [type, listener, options] of listeners) {
        host.removeEventListener(type, listener, options);
      }
    };
  }, [view]);

  const camera = useSyncExternalStore(view?.subscribe ?? noSubscribe, view?.current ?? noCamera);
  const ready = status.kind === "ready";
  const controls = ready && active;
  const group = intl.formatMessage(messages.group);
  const shortcut = (id: string, keys: string, label: keyof typeof messages, run: () => void) =>
    controls
      ? { id: `mesh.${id}`, keys, label: intl.formatMessage(messages[label]), group, run }
      : null;
  useShortcut(shortcut("zoom-in", "=", "zoomIn", () => view?.zoomBy(STEP)));
  useShortcut(shortcut("zoom-out", "-", "zoomOut", () => view?.zoomBy(1 / STEP)));
  useShortcut(shortcut("fit", "r", "fit", () => view?.fit()));
  const turn = (yaw: number, pitch: number) => () =>
    view?.setCamera(orbit(view.camera, yaw, pitch));
  useShortcut(shortcut("left", "arrowleft", "left", turn(-TURN, 0)));
  useShortcut(shortcut("right", "arrowright", "right", turn(TURN, 0)));
  useShortcut(shortcut("up", "arrowup", "up", turn(0, -TURN)));
  useShortcut(shortcut("down", "arrowdown", "down", turn(0, TURN)));
  const resize = (step: number) => () =>
    layer?.setBrush?.({ size: Math.min(1, Math.max(0, brushSize + step)) });
  useShortcut(regionTool ? shortcut("brush-smaller", "[", "smaller", resize(-BRUSH_STEP)) : null);
  useShortcut(regionTool ? shortcut("brush-larger", "]", "larger", resize(BRUSH_STEP)) : null);

  const brushPixels =
    view && radius && regionTool ? radius / ((2 * camera.scale) / view.size.height) : 0;
  const number = (value: number) => intl.formatNumber(value, { maximumFractionDigits: 2 });
  const outer = layer;
  return (
    <div
      className={cn("absolute inset-0", status.kind === "loading" && LOADING_ONLY)}
      data-guide="mesh-viewer"
      data-state={status.kind}
    >
      {controls && (
        <ToolbarGroup label={intl.formatMessage(messages.tools)} data-guide="mesh-tools">
          <ToolAction
            icon={ZoomIn}
            label={intl.formatMessage(messages.zoomIn)}
            shortcut="mesh.zoom-in"
            onPress={() => view?.zoomBy(STEP)}
            data-guide="mesh-zoom-in"
          />
          <ToolAction
            icon={ZoomOut}
            label={intl.formatMessage(messages.zoomOut)}
            shortcut="mesh.zoom-out"
            onPress={() => view?.zoomBy(1 / STEP)}
            data-guide="mesh-zoom-out"
          />
          <ToolAction
            icon={Maximize}
            label={intl.formatMessage(messages.fit)}
            shortcut="mesh.fit"
            onPress={() => view?.fit()}
            data-guide="mesh-fit"
          />
        </ToolbarGroup>
      )}
      <div
        ref={element}
        className={`absolute inset-0 touch-none ${tool ? "cursor-crosshair" : "cursor-grab"}`}
        data-guide="mesh-canvas"
        data-vertices={view?.structure.vertices}
        data-faces={view?.structure.faces}
        data-shapes={ours.length}
        data-scale={camera.scale}
      />
      {brushPixels > 0 && cursor && (
        <svg aria-hidden className="pointer-events-none absolute inset-0 size-full">
          <circle
            cx={cursor[0]}
            cy={cursor[1]}
            r={brushPixels}
            fill="none"
            stroke={regionTool?.color ?? "#ffffff"}
            strokeWidth={1.5}
            strokeDasharray={erasing ? "4 3" : undefined}
          />
        </svg>
      )}
      <ShapeLayerContext.Provider value={outer}>
        <ShapeKeys seriesId={target.id} drafts={drafts} enabled={controls} />
      </ShapeLayerContext.Provider>
      {ready && (
        <>
          <p
            className="pointer-events-none absolute start-2 bottom-2 font-mono text-xs text-white/85 [text-shadow:0_0_2px_black]"
            data-guide="mesh-size"
          >
            {intl.formatMessage(sizeMessage, {
              vertices: view?.structure.vertices ?? 0,
              faces: view?.structure.faces ?? 0,
            })}
          </p>
          <ul
            className="sr-only"
            aria-label={intl.formatMessage(messages.shapes)}
            data-guide="mesh-shapes"
          >
            {ours.map(({ shape, point, indices }) => (
              <li
                key={shape.key}
                data-guide="mesh-shape"
                data-key={shape.key}
                data-task={shape.taskId}
                data-geometry={point ? "Point" : "VertexSet"}
                data-count={indices?.length}
                data-point={point?.join(",")}
                data-selected={shape.key === selected || undefined}
              >
                {point
                  ? intl.formatMessage(landmarkMessage, {
                      label: shape.label,
                      x: number(point[0]),
                      y: number(point[1]),
                      z: number(point[2]),
                    })
                  : intl.formatMessage(regionMessage, {
                      label: shape.label,
                      count: indices?.length ?? 0,
                    })}
              </li>
            ))}
          </ul>
        </>
      )}
      {status.kind === "loading" && (
        <ViewerSpinner
          label={intl.formatMessage(messages.loading)}
          className="pointer-events-none absolute inset-0"
        />
      )}
      {status.kind === "error" && <Note alert>{intl.formatMessage(messages[status.message])}</Note>}
    </div>
  );
}

const noSubscribe = () => () => {};
const NO_CAMERA: MeshCamera = { target: [0, 0, 0], direction: [0, 0, -1], up: [0, 1, 0], scale: 1 };
const noCamera = () => NO_CAMERA;

function Note({ children, alert = false }: { children: string; alert?: boolean }) {
  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-center">
      <p
        role={alert ? "alert" : "status"}
        className="max-w-sm rounded-control bg-surface px-3 py-2 text-sm text-fg-muted"
      >
        {children}
      </p>
    </div>
  );
}
