"""The landing hero's rendering engine: surfaces from masks, their light, and one frame at time t.

`scenes.py` says what is in each scene; this file knows how a scene looks and moves (VTK,
off-screen). World coordinates are millimetres in LPS (x to the patient's left, y to the back, z to
the head) and arrays are [k, j, i], that is [z, y, x].

A scene is a grey volume, a sweep axis and a list of parts. It opens on one slice of the volume. Two
cutting planes then leave that slice in opposite directions; everything between them is 3D, and the
plane nearer the viewer carries the scan's own slice at its place, so the anatomy grows out of the
picture. A part is a smooth surface: most are there in grey from the sweep on and take their label's
colour later, `grow` parts appear with their label.
"""

import math
import os
from dataclasses import dataclass, field

os.environ.setdefault("VTK_DEFAULT_OPENGL_WINDOW", "vtkEGLRenderWindow")

import numpy as np
import vtk
from PIL import Image
from scipy import ndimage as ndi
from scipy.interpolate import PchipInterpolator
from vtk.util import numpy_support as ns

SHEET = 0.3  # how much of the slice stays outside the anatomy while the planes part
ACCENT = "#36c9a1"  # the stage's accent (src/styles/landing.css)


def rgb(hexcode: str) -> np.ndarray:
    return np.array([int(hexcode[i : i + 2], 16) / 255 for i in (1, 3, 5)])


def smooth(u):
    u = np.clip(u, 0, 1)
    out = u * u * (3 - 2 * u)
    return out if np.ndim(out) else float(out)


# --- Surfaces -------------------------------------------------------------------------------------


@dataclass
class Grid:
    """Where an array's cells are: the first cell's centre and the spacing, both (z, y, x), mm."""

    spacing: np.ndarray
    origin: np.ndarray = field(default_factory=lambda: np.zeros(3))

    def cells(self, points: np.ndarray) -> np.ndarray:
        """World points (x, y, z) as fractional cells [3, n] (z, y, x)."""
        return ((points[:, ::-1] - self.origin) / self.spacing).T

    def world(self, cell) -> np.ndarray:
        return (np.asarray(cell, float) * self.spacing + self.origin)[::-1]


@dataclass
class Mesh:
    points: np.ndarray
    faces: np.ndarray
    normals: np.ndarray

    def poly(self) -> vtk.vtkPolyData:
        out = vtk.vtkPolyData()
        p = vtk.vtkPoints()
        p.SetData(ns.numpy_to_vtk(self.points.astype(np.float32), deep=True))
        out.SetPoints(p)
        cells = vtk.vtkCellArray()
        conn = np.hstack([np.full((len(self.faces), 1), 3), self.faces]).astype(np.int64)
        cells.SetCells(len(self.faces), ns.numpy_to_vtkIdTypeArray(conn.ravel(), deep=True))
        out.SetPolys(cells)
        out.GetPointData().SetNormals(ns.numpy_to_vtk(self.normals.astype(np.float32), deep=True))
        return out


def surface(
    values: np.ndarray,
    grid: Grid,
    level: float = 0.5,
    sigma: float = 0.6,
    step: float | None = None,
    iterations: int = 25,
    band: float = 0.08,
    pieces: float = 0.0,
) -> Mesh:
    """The iso-surface of a mask or a field, resampled to `step` mm, blurred by `sigma` mm, then
    windowed-sinc smoothed. `pieces` drops what is smaller than that share of the largest piece."""
    box = np.argwhere(values >= level if values.dtype != bool else values)
    pad = 4
    lo = np.maximum(box.min(0) - pad, 0)
    hi = np.minimum(box.max(0) + pad + 1, values.shape)
    a = values[lo[0] : hi[0], lo[1] : hi[1], lo[2] : hi[2]].astype(np.float32)
    # Close the surface where the scan's edge cuts it.
    edge = float(min(a.min(), 0.0))
    a = np.pad(a, 1, constant_values=edge)
    origin = grid.origin + (lo - 1) * grid.spacing
    spacing = np.asarray(grid.spacing, float)
    if step is not None:
        shape = np.maximum(np.round(np.array(a.shape) * spacing / step).astype(int), 2)
        zoom = shape / np.array(a.shape)
        a = ndi.zoom(a, zoom, order=1, grid_mode=True, mode="nearest")
        origin = origin - spacing / 2 + spacing / zoom / 2
        spacing = spacing / zoom
    a = ndi.gaussian_filter(a, sigma / spacing)
    if pieces:
        lab, _ = ndi.label(a >= level)
        sizes = np.bincount(lab.ravel())[1:]
        keep = np.isin(lab, np.flatnonzero(sizes >= sizes.max() * pieces) + 1)
        a = np.where(ndi.binary_dilation(keep, iterations=2), a, edge)
    im = vtk.vtkImageData()
    im.SetDimensions(*a.shape[::-1])
    im.SetSpacing(*spacing[::-1])
    im.SetOrigin(*origin[::-1])
    im.GetPointData().SetScalars(
        ns.numpy_to_vtk(np.ascontiguousarray(a, np.float32).ravel(), deep=True)
    )
    fe = vtk.vtkFlyingEdges3D()
    fe.SetInputData(im)
    fe.SetValue(0, level)
    fe.ComputeNormalsOff()
    sm = vtk.vtkWindowedSincPolyDataFilter()
    sm.SetInputConnection(fe.GetOutputPort())
    sm.SetNumberOfIterations(iterations)
    sm.SetPassBand(band)
    sm.NonManifoldSmoothingOn()
    sm.NormalizeCoordinatesOn()
    nr = vtk.vtkPolyDataNormals()
    nr.SetInputConnection(sm.GetOutputPort())
    nr.SplittingOff()
    nr.ConsistencyOff()
    nr.AutoOrientNormalsOff()
    nr.Update()
    out = nr.GetOutput()
    return Mesh(
        ns.vtk_to_numpy(out.GetPoints().GetData()).astype(np.float32),
        ns.vtk_to_numpy(out.GetPolys().GetConnectivityArray()).reshape(-1, 3).astype(np.int32),
        ns.vtk_to_numpy(out.GetPointData().GetNormals()).astype(np.float32),
    )


def occlusion(mesh: Mesh, solid: np.ndarray, grid: Grid, reach=(1.5, 3, 6, 12)) -> np.ndarray:
    """How open each vertex is to the light (0..1): the share of solid matter found at a few
    distances along its normal, in a blurred copy of everything solid. Grooves go dark."""
    dark = np.zeros(len(mesh.points), np.float32)
    # The normals point out of the matter, whichever way the filter oriented them.
    for r, weight in zip(reach, (0.8, 0.9, 0.9, 0.8), strict=True):
        blurred = ndi.gaussian_filter(solid.astype(np.float32), 0.45 * r / grid.spacing)
        at = mesh.points + mesh.normals * r
        dark += weight * ndi.map_coordinates(blurred, grid.cells(at), order=1, cval=0)
    return np.exp(-1.15 * dark)


def spread(mask: np.ndarray, seed) -> np.ndarray:
    """The steps from `seed` to each cell without leaving the mask, 0..1 (a front running along
    vessels and around bones, not through air). Cells it cannot reach get their straight distance.
    Large masks are walked on a coarser grid."""
    f = math.ceil((mask.size / 1.2e6) ** (1 / 3))
    if f > 1:
        small = np.pad(mask, [(0, -n % f) for n in mask.shape])
        a, b, c = (n // f for n in small.shape)
        small = small.reshape(a, f, b, f, c, f).any(axis=(1, 3, 5))
        big = spread(small, [int(x) // f for x in seed])
        z, y, x = (n // f for n in np.indices(mask.shape, sparse=True))
        return np.where(mask, big[z, y, x], np.inf).astype(np.float32)
    order = np.full(mask.shape, np.inf, np.float32)
    front = np.zeros(mask.shape, bool)
    front[tuple(seed)] = True
    order[front] = 0
    shapes = [ndi.generate_binary_structure(3, 1), ndi.generate_binary_structure(3, 2)]
    n = 0
    while True:
        n += 1
        grown = ndi.binary_dilation(front, shapes[n % 2]) & mask
        new = grown & ~front
        if not new.any():
            break
        order[new] = n
        front = grown
    left = mask & ~np.isfinite(order)
    if left.any():
        away = np.ones(mask.shape, bool)
        away[tuple(seed)] = False
        order[left] = ndi.distance_transform_edt(away)[left]
    order[mask] /= max(float(order[mask].max()), 1.0)
    return order


def at_vertices(order: np.ndarray, mesh: Mesh, grid: Grid) -> np.ndarray:
    """A field known inside a mask, read at a surface's vertices (which lie just outside it)."""
    known = np.isfinite(order)
    near = ndi.distance_transform_edt(~known, return_distances=False, return_indices=True)
    full = ndi.gaussian_filter(order[tuple(near)], 1.6)  # a soft front, not a staircase
    return ndi.map_coordinates(full, grid.cells(mesh.points), order=1, mode="nearest")


# --- Parts ----------------------------------------------------------------------------------------


@dataclass
class Part:
    """One surface of a scene. `colour` and `when` are per vertex: the label's colour and the second
    it arrives (inf: never). `veil` keys (t, opacity, glass): glass 1 keeps only the silhouette."""

    name: str
    mesh: Mesh
    open: np.ndarray
    colour: np.ndarray
    when: np.ndarray
    grow: bool = False
    veil: list = field(default_factory=lambda: [(0, 1.0, 0.0)])
    neutral: str = "#cfc8bc"
    clipped: bool = True
    body: float = 0.045  # how much of a glass surface shows where it faces the viewer
    front: bool = False  # draw only the faces toward the viewer (a clean glass shell)


SHADE = """
//VTK::Light::Impl
  vec3 N = normalVCVSOutput;
  if (!gl_FrontFacing) { N = normalize(N); }
  float nz = clamp(N.z, 0.0, 1.0);
  vec3 key = normalize(vec3(-0.50, 0.62, 0.62));
  vec3 fill = normalize(vec3(0.80, -0.15, 0.45));
  float kd = clamp(dot(N, key) * 0.80 + 0.20, 0.0, 1.0);
  float fd = clamp(dot(N, fill) * 0.7 + 0.3, 0.0, 1.0);
  vec3 h = normalize(key + vec3(0.0, 0.0, 1.0));
  float spec = pow(clamp(dot(N, h), 0.0, 1.0), 42.0);
  float rim = pow(1.0 - nz, 3.2) * clamp(0.45 + 0.75 * N.y, 0.0, 1.0);
  float lum = open_;
  vec3 light = kd * vec3(1.06, 1.02, 0.96) + fd * 0.26 * vec3(0.72, 0.84, 1.0) + 0.05;
  vec3 lit = diffuseColor * light;
  lit *= mix(0.16, 1.0, lum);
  lit += spec * 0.16 * lum * vec3(1.0, 0.98, 0.94);
  lit += rim * 0.30 * lum * mix(diffuseColor, vec3(0.75, 0.9, 1.0), 0.45);
  lit = lit * 1.18 / (1.0 + 0.22 * lit);
  float edge = pow(1.0 - nz, 2.1);
  vec3 veil = diffuseColor * (0.6 + 0.7 * edge);
  fragOutput0.rgb = mix(lit, veil, glass_);
  fragOutput0.a = opacity * mix(1.0, body_ + 0.95 * edge, glass_);
"""


class Actor:
    """A part on the graphics card: its colours follow the clock, its front cuts it if it grows."""

    def __init__(self, part: Part, planes):
        self.part = part
        self.poly = part.mesh.poly()
        n = len(part.mesh.points)
        self.base = np.broadcast_to(rgb(part.neutral), (n, 3)).astype(np.float32)
        self.colours = np.empty((n, 4), np.uint8)
        # The openness rides in the alpha channel; the shader takes it out again.
        self.colours[:, 3] = np.clip(part.open * 255, 0, 255)
        self.array = ns.numpy_to_vtk(self.colours, deep=False)
        self.poly.GetPointData().SetScalars(self.array)
        self.mapper = vtk.vtkPolyDataMapper()
        self.clip = None
        if part.grow:
            when = ns.numpy_to_vtk(np.minimum(part.when, 1e6).astype(np.float32), deep=True)
            when.SetName("when")
            self.poly.GetPointData().AddArray(when)
            self.poly.GetPointData().SetActiveScalars("when")
            self.clip = vtk.vtkClipPolyData()
            self.clip.SetInputData(self.poly)
            self.clip.InsideOutOn()
            self.array.SetName("colour")
            self.poly.GetPointData().AddArray(self.array)
            self.mapper.SetInputConnection(self.clip.GetOutputPort())
            self.mapper.SetScalarModeToUsePointFieldData()
            self.mapper.SelectColorArray("colour")
        else:
            self.mapper.SetInputData(self.poly)
        self.mapper.SetColorModeToDirectScalars()
        if part.clipped:
            for plane in planes:
                self.mapper.AddClippingPlane(plane)
        self.actor = vtk.vtkActor()
        self.actor.SetMapper(self.mapper)
        self.actor.GetProperty().SetInterpolationToPhong()
        self.actor.GetProperty().SetBackfaceCulling(part.front)
        # Always in the translucent pass when glass; opaque parts write depth as usual.
        sp = self.actor.GetShaderProperty()
        sp.AddFragmentShaderReplacement(
            "//VTK::Color::Impl",
            True,
            "//VTK::Color::Impl\n"
            "  float open_ = vertexColorVSOutput.a; opacity = opacityUniform;\n",
            False,
        )
        sp.AddFragmentShaderReplacement("//VTK::Light::Impl", True, SHADE, False)
        self.uniforms = sp.GetFragmentCustomUniforms()
        self.uniforms.SetUniformf("glass_", 0.0)
        self.uniforms.SetUniformf("body_", part.body)
        keys = part.veil if len(part.veil) > 1 else [part.veil[0], (1e3, *part.veil[0][1:])]
        t, opacity, glass = zip(*keys, strict=True)
        self.veil = PchipInterpolator(t, np.column_stack([opacity, glass]))
        self.span = t[0], t[-1]

    def at(self, t: float) -> None:
        p = self.part
        opacity, glass = (float(x) for x in self.veil(np.clip(t, *self.span)))
        shown = opacity > 0.004 and not (p.grow and t <= float(p.when.min()))
        self.actor.SetVisibility(bool(shown))
        if not shown:
            return
        since = t - p.when
        if p.grow:
            c = p.colour + 0.55 * np.exp(-np.maximum(since, 0) / 0.16)[:, None] * (1 - p.colour)
            self.clip.SetValue(t)
        else:
            u = smooth(since / 0.28)[:, None]
            flash = (np.exp(-(((since - 0.12) / 0.12) ** 2)) * 0.5)[:, None]
            c = self.base + (p.colour - self.base) * u
            c = c + flash * (1 - c)
        self.colours[:, :3] = np.clip(c * 255, 0, 255)
        self.array.Modified()
        self.poly.Modified()
        prop = self.actor.GetProperty()
        prop.SetOpacity(opacity)
        if opacity > 0.996 and glass < 0.004:
            self.actor.ForceOpaqueOn()
            self.actor.ForceTranslucentOff()
        else:
            self.actor.ForceOpaqueOff()
            self.actor.ForceTranslucentOn()
        self.uniforms.SetUniformf("glass_", glass)


# --- The scene ------------------------------------------------------------------------------------


@dataclass
class Beat:
    """A pointer on the picture: who holds it, where it lands (mm) and when; a reader's clicks."""

    who: str
    at: np.ndarray
    t: float
    until: float
    click: bool = False


@dataclass
class Spec:
    volume: np.ndarray  # uint8, already windowed, cropped
    grid: Grid
    solid: np.ndarray  # uint8 0..255 on the volume's grid: what the cut shows once in 3D
    axis: int  # the sweep, an array axis (0 z, 1 y, 2 x)
    start: float  # where the slice is, mm
    toward: int  # the side the viewer opens on: +1 or -1 along the axis
    parts: list[Part]
    camera: list[tuple]  # (t, azimuth, elevation, roll, height mm, focus x, y, z)
    beats: list[Beat]
    cross: np.ndarray  # the crosshair's centre, mm
    scroll: float  # how far the viewer scrolls before it stops, mm
    far: tuple[float, float]  # the back plane's time span
    near: tuple[float, float]  # the front plane's
    bounds: tuple[float, float]  # where the planes end, along the axis, mm
    end: float


ANGLE = 20.0  # the camera's vertical field of view, degrees


def view(az: float, el: float) -> np.ndarray:
    """The unit vector from the focus to a camera at this azimuth and elevation (degrees)."""
    a, e = math.radians(az), math.radians(el)
    return np.array([math.cos(a) * math.cos(e), -math.sin(a) * math.cos(e), math.sin(e)])


def fitted(key: tuple, points: np.ndarray, fill: float) -> tuple:
    """A camera key with the same angles, its height and focus set so that `points` are centred in a
    square frame and fill this share of it."""
    t, az, el, roll, height, *focus = key
    d = view(az, el)
    right = np.cross([0.0, 0.0, 1.0], d)
    right /= np.linalg.norm(right)
    up = np.cross(d, right)
    r = math.radians(roll)  # vtkCamera.Roll turns the camera about its line of sight
    right, up = (
        right * math.cos(r) + up * math.sin(r),
        up * math.cos(r) - right * math.sin(r),
    )
    focus = np.array(focus, float)
    tan = math.tan(math.radians(ANGLE / 2))
    for _ in range(12):
        dist = height / 2 / tan
        rel = points - focus
        deep = dist - rel @ d
        # In heights of the frame at the focus, as the perspective shows them.
        xy = np.stack([rel @ right, rel @ up], 1) * (dist / deep)[:, None]
        lo, hi = xy.min(0), xy.max(0)
        focus = focus + right * (lo[0] + hi[0]) / 2 + up * (lo[1] + hi[1]) / 2
        height = float((hi - lo).max()) / fill
    return (t, az, el, roll, height, *focus)


class Stage:
    def __init__(self, spec: Spec, size: tuple[int, int], ssaa: int):
        self.s, self.size, self.ssaa = spec, size, ssaa
        self.w, self.h = size[0] * ssaa, size[1] * ssaa
        self.rw = vtk.vtkRenderWindow()
        self.rw.SetOffScreenRendering(1)
        self.rw.SetSize(self.w, self.h)
        self.rw.SetMultiSamples(0)
        self.rw.SetAlphaBitPlanes(1)
        self.ren = vtk.vtkRenderer()
        self.ren.SetBackground(0, 0, 0)
        self.ren.SetUseDepthPeeling(1)
        self.ren.SetMaximumNumberOfPeels(8)
        self.ren.SetOcclusionRatio(0.0)
        self.rw.AddRenderer(self.ren)
        self.world_axis = 2 - spec.axis
        self.planes = []
        for side in (1, -1):  # keeps coordinate >= lo, then <= hi
            p = vtk.vtkPlane()
            n = [0.0, 0.0, 0.0]
            n[self.world_axis] = side
            p.SetNormal(n)
            self.planes.append(p)
        self.actors = [Actor(p, self.planes) for p in spec.parts]
        for a in self.actors:
            self.ren.AddActor(a.actor)
        self._slice()
        self._marks()
        keys = np.array([k for k in spec.camera], float)
        self.keys = PchipInterpolator(keys[:, 0], keys[:, 1:])
        self.last = keys[-1, 0]

    # The cutting plane: the scan's own slice where the plane is.

    def _slice(self) -> None:
        self.tex = vtk.vtkTexture()
        self.tex.InterpolateOn()
        self.tex.MipmapOn()
        self.quad = vtk.vtkPlaneSource()
        m = vtk.vtkPolyDataMapper()
        m.SetInputConnection(self.quad.GetOutputPort())
        self.cut = vtk.vtkActor()
        self.cut.SetMapper(m)
        self.cut.SetTexture(self.tex)
        self.cut.GetProperty().LightingOff()
        self.cut.ForceTranslucentOn()
        self.ren.AddActor(self.cut)

    def _place(self, at: float, outside: float, opacity: float) -> None:
        s = self.s
        ax = s.axis
        n = s.volume.shape[ax]
        x = min(max((at - s.grid.origin[ax]) / s.grid.spacing[ax], 0), n - 1)
        i, f = int(min(math.floor(x), n - 2)), x - min(math.floor(x), n - 2)

        def cut(a):
            lo, hi = (np.take(a, i + d, axis=ax).astype(np.float32) for d in (0, 1))
            return lo * (1 - f) + hi * f

        others = [k for k in range(3) if k != ax]
        res = 0.4
        zoom = [max(1.0, s.grid.spacing[k] / res) for k in others]
        grey = ndi.zoom(cut(s.volume), zoom, order=3 if max(zoom) > 1.01 else 0)
        solid = ndi.zoom(cut(s.solid), zoom, order=1)
        alpha = np.maximum(solid / 255, outside * np.clip(grey / 70, 0, 1) if outside < 1 else 1)
        px = np.empty((*grey.shape, 4), np.uint8)
        px[..., :3] = np.clip(grey, 0, 255)[..., None]
        px[..., 3] = np.clip(alpha * opacity * 255, 0, 255)
        im = vtk.vtkImageData()
        im.SetDimensions(grey.shape[1], grey.shape[0], 1)
        im.GetPointData().SetScalars(ns.numpy_to_vtk(px.reshape(-1, 4), deep=True))
        self.tex.SetInputData(im)
        lo = s.grid.origin - s.grid.spacing / 2
        hi = lo + np.array(s.volume.shape) * s.grid.spacing
        o = np.array([lo[2], lo[1], lo[0]])
        o[self.world_axis] = at + 0.05 * s.toward
        a, b = o.copy(), o.copy()
        v, u = others  # array axes: rows then columns
        a[2 - u] = hi[u]
        b[2 - v] = hi[v]
        self.quad.SetOrigin(*o)
        self.quad.SetPoint1(*a)
        self.quad.SetPoint2(*b)

    def _marks(self) -> None:
        """The crosshair on the slice, and the planes' edge: one line of small square pixels."""
        s = self.s
        lo = (s.grid.origin - s.grid.spacing / 2)[::-1]
        hi = lo + (np.array(s.volume.shape) * s.grid.spacing)[::-1]
        u, v = [k for k in range(3) if k != self.world_axis]
        height = s.camera[0][4]
        unit = height / 1000  # one output pixel, about, at the start

        def quads(rects):
            pts = vtk.vtkPoints()
            cells = vtk.vtkCellArray()
            for u0, v0, u1, v1 in rects:
                ids = []
                for a, b in ((u0, v0), (u1, v0), (u1, v1), (u0, v1)):
                    p = [0.0, 0.0, 0.0]
                    p[u], p[v] = a, b
                    ids.append(pts.InsertNextPoint(p))
                cells.InsertNextCell(4, ids)
            poly = vtk.vtkPolyData()
            poly.SetPoints(pts)
            poly.SetPolys(cells)
            m = vtk.vtkPolyDataMapper()
            m.SetInputData(poly)
            a = vtk.vtkActor()
            a.SetMapper(m)
            a.GetProperty().LightingOff()
            a.GetProperty().SetColor(*rgb(ACCENT))
            a.ForceTranslucentOn()
            self.ren.AddActor(a)
            return a

        cu, cv = s.cross[u], s.cross[v]
        g, t = 14 * unit, 0.75 * unit
        self.cross = quads(
            [
                (lo[u], cv - t, cu - g, cv + t),
                (cu + g, cv - t, hi[u], cv + t),
                (cu - t, lo[v], cu + t, cv - g),
                (cu - t, cv + g, cu + t, hi[v]),
            ]
        )
        pitch = 9 * unit
        d = 1.9 * unit
        squares = []
        for a in np.arange(lo[u], hi[u], pitch):
            squares += [(a - d, b - d, a + d, b + d) for b in (lo[v], hi[v])]
        for b in np.arange(lo[v], hi[v], pitch):
            squares += [(a - d, b - d, a + d, b + d) for a in (lo[u], hi[u])]
        self.edges = [quads(squares), quads(squares)]

    def _shift(self, actor, at: float) -> None:
        p = [0.0, 0.0, 0.0]
        p[self.world_axis] = at + 0.12 * self.s.toward
        actor.SetPosition(*p)

    def state(self, t: float) -> None:
        s = self.s
        # The viewer scrolls to its slice, then the planes part.
        scroll = s.scroll * (1 - smooth(t / 1.0)) if t < 1.0 else 0.0
        far = smooth((t - s.far[0]) / (s.far[1] - s.far[0]))
        near = smooth((t - s.near[0]) / (s.near[1] - s.near[0]))
        back, front = (s.bounds[0], s.bounds[1]) if s.toward > 0 else (s.bounds[1], s.bounds[0])
        a = s.start + (back - s.start) * far
        b = s.start + (front - s.start) * near + (scroll if near == 0 else 0)
        lo, hi = min(a, b), max(a, b)
        opening = far > 0
        for plane, at in zip(self.planes, (lo, hi), strict=True):
            o = [0.0, 0.0, 0.0]
            o[self.world_axis] = at
            plane.SetOrigin(*o)
        for x in self.actors:
            if opening:
                x.at(t)
            else:
                x.actor.VisibilityOff()
        # Outside the anatomy the slice thins out as the camera leaves; it goes once it is through.
        left = 1 - (1 - SHEET) * smooth((t - s.far[0]) / 1.2)
        gone = 1 - smooth((near - 0.9) / 0.1)
        self.cut.SetVisibility(gone > 0.003)
        if gone > 0.003:
            self._place(b, left, gone)
        cross = 0.75 * (1 - smooth((t - s.far[0] + 0.1) / 0.5)) * smooth((t + 0.6) / 0.6)
        self.cross.SetVisibility(cross > 0.01)
        self.cross.GetProperty().SetOpacity(cross)
        self._shift(self.cross, b)
        shown = smooth((t - s.far[0]) / 0.4)
        for actor, at, done in zip(self.edges, (a, b), (far, near), strict=True):
            o = 0.6 * shown * (1 - smooth((done - 0.8) / 0.2))
            actor.SetVisibility(o > 0.01)
            actor.GetProperty().SetOpacity(o)
            self._shift(actor, at)

    def camera(self, t: float) -> None:
        az, el, roll, height, fx, fy, fz = self.keys(min(t, self.last))
        d = view(az, el)
        dist = (height / 2) / math.tan(math.radians(ANGLE / 2))
        focal = np.array([fx, fy, fz])
        cam = self.ren.GetActiveCamera()
        cam.SetViewAngle(ANGLE)
        cam.SetFocalPoint(*focal)
        cam.SetPosition(*(focal + dist * d))
        cam.SetViewUp(0, 0, 1)
        cam.OrthogonalizeViewUp()
        if roll:
            cam.Roll(roll)
        self.ren.ResetCameraClippingRange()

    def project(self, world) -> tuple[float, float]:
        self.ren.SetWorldPoint(*world, 1.0)
        self.ren.WorldToDisplay()
        x, y, _ = self.ren.GetDisplayPoint()
        return x / self.w, 1 - y / self.h

    def pointer(self, t: float):
        """[x, y] of the pointer in 0..1 of the frame, who holds it and whether it clicks."""
        for b in self.s.beats:
            if b.t - 0.7 <= t <= b.until:
                x, y = self.project(b.at)
                # It comes in from the lower right and settles on its place.
                away = (1 - smooth((t - b.t + 0.7) / 0.6)) ** 1.5
                x, y = x + 0.16 * away, y + 0.13 * away
                return [round(x, 4), round(y, 4)], b.who, bool(b.click and 0 <= t - b.t < 0.3)
        return None, None, False

    def render(self, t: float) -> Image.Image:
        self.camera(t)
        self.state(t)
        self.ren.ResetCameraClippingRange()
        self.rw.Render()
        grab = vtk.vtkWindowToImageFilter()
        grab.SetInput(self.rw)
        grab.SetInputBufferTypeToRGB()
        grab.ReadFrontBufferOff()
        grab.Update()
        out = grab.GetOutput()
        w, h, _ = out.GetDimensions()
        arr = ns.vtk_to_numpy(out.GetPointData().GetScalars()).reshape(h, w, 3)[::-1]
        return Image.fromarray(arr).resize(self.size, Image.LANCZOS)
