"""Real 3D renderings of the public CT HCC_054 with the agent's committed masks (VTK, off-screen).

    python render.py <look> <out.png> [--size 2400x1600] [--ssaa 2] [--transparent]
                     [--stage N] [--azimuth DEG] [--block K,J,I] [--frames N --step DEG]

<look> is one of:
  volume    ray-cast volume rendering of the CT, the masks as shaded surfaces
  skeleton  the bone iso-surface, the masks as shaded surfaces
  voxels    the masks as their own voxels (flat faces, visible edges) over a faint skeleton
--stage N   draw only the first N-1 committed masks (1 = no mask, 4 = all three)
--block     voxel look: draw cells of K x J x I scan voxels (on when half their voxels are)
--frames N  a turntable: N frames, --step degrees apart, written as <out>-000.png ...
--sway AMP  with --frames N: a pendulum instead, angle(f) = AMP sin(2 pi f / N) around the azimuth
--frame     camera framing preset: mocks (the 3:2 comparison renders) or hero (landing hero, 5:4)

Run one render at a time, off-screen through EGL (VTK_DEFAULT_OPENGL_WINDOW=vtkEGLRenderWindow).
"""

import argparse
import json
import math
import os
import shutil
from pathlib import Path

os.environ.setdefault("VTK_DEFAULT_OPENGL_WINDOW", "vtkEGLRenderWindow")

import numpy as np
import scene
import vtk
from PIL import Image
from vtk.util import numpy_support as ns

# Camera: three-quarter anterior view from the patient's right (the liver's side), head up.
# A framing is the azimuth (degrees from straight anterior toward the patient's right), the
# elevation (degrees above the horizontal plane), the perspective view angle (vertical, degrees),
# the view centre (mm in the scan's grid: x toward the patient's left, y posterior, z head) and how
# much of the patient the frame holds (mm, vertical).
FRAMES = {
    # The first comparison renders (.impeccable/mocks/hero3d/, 3:2).
    "mocks": dict(
        azimuth=38.0, elevation=12.0, view_angle=22.0, focus=(190.0, 195.0, 112.0), height=300.0
    ),
    # The landing hero's right half (5:4): the liver, tumour and vein large.
    "hero": dict(
        azimuth=38.0, elevation=12.0, view_angle=22.0, focus=(141.0, 199.0, 101.0), height=262.0
    ),
}
FRAME = dict(FRAMES["mocks"])

BONE_COLOUR = (0.93, 0.90, 0.84)
FAINT_BONE = (0.30, 0.29, 0.27)  # the skeleton under the voxel look: opaque, dim
MASK_OPACITY = {"volume": {"liver": 0.4}, "skeleton": {"liver": 0.4}, "voxels": {"liver": 0.42}}

# CT transfer function of the volume look: (HU, opacity) and (HU, r, g, b).
CT_OPACITY = [
    (-1024, 0.0),
    (-400, 0.0),
    (-120, 0.0),
    (-60, 0.004),
    (40, 0.006),
    (150, 0.012),
    (260, 0.05),
    (350, 0.25),
    (450, 0.75),
    (700, 0.92),
    (1700, 0.95),
]
CT_COLOUR = [
    (-1024, 0, 0, 0),
    (-100, 0.55, 0.38, 0.30),
    (60, 0.70, 0.45, 0.38),
    (200, 0.82, 0.66, 0.55),
    (400, 0.93, 0.89, 0.80),
    (1700, 1.0, 0.98, 0.94),
]
CT_GRADIENT = [(0, 0.0), (15, 0.25), (60, 1.0)]  # opacity by gradient magnitude, HU per mm


def hexrgb(rgb):
    return tuple(c / 255 for c in rgb)


def window(width: int, height: int, transparent: bool):
    rw = vtk.vtkRenderWindow()
    rw.SetOffScreenRendering(1)
    rw.SetSize(width, height)
    rw.SetAlphaBitPlanes(1)
    rw.SetMultiSamples(0)
    ren = vtk.vtkRenderer()
    ren.SetBackground(0, 0, 0)
    ren.SetBackgroundAlpha(0.0 if transparent else 1.0)
    ren.SetUseDepthPeeling(1)
    ren.SetMaximumNumberOfPeels(16)
    ren.SetOcclusionRatio(0.0)
    ren.SetUseDepthPeelingForVolumes(True)
    rw.AddRenderer(ren)
    ren.RemoveAllLights()
    kit = vtk.vtkLightKit()
    kit.SetKeyLightIntensity(0.95)
    kit.SetKeyToFillRatio(2.6)
    kit.SetKeyToHeadRatio(3.2)
    kit.SetKeyToBackRatio(2.4)
    kit.SetKeyLightElevation(48)
    kit.SetKeyLightAzimuth(18)
    kit.AddLightsToRenderer(ren)
    return rw, ren


def camera(ren, width: int, height: int, azimuth: float):
    a, e = math.radians(azimuth), math.radians(FRAME["elevation"])
    # Anterior is -y, the patient's right is -x, the head is +z.
    d = np.array([-math.sin(a) * math.cos(e), -math.cos(a) * math.cos(e), math.sin(e)])
    dist = (FRAME["height"] / 2) / math.tan(math.radians(FRAME["view_angle"] / 2))
    focus = np.array(FRAME["focus"])
    cam = ren.GetActiveCamera()
    cam.SetFocalPoint(*focus)
    cam.SetPosition(*(focus + dist * d))
    cam.SetViewUp(0, 0, 1)
    cam.OrthogonalizeViewUp()
    cam.SetViewAngle(FRAME["view_angle"])
    cam.SetClippingRange(dist - 400, dist + 400)


def surface_actor(poly, rgb, opacity=1.0, specular=0.35):
    m = vtk.vtkPolyDataMapper()
    m.SetInputData(poly)
    m.ScalarVisibilityOff()
    a = vtk.vtkActor()
    a.SetMapper(m)
    p = a.GetProperty()
    p.SetColor(*rgb)
    p.SetOpacity(opacity)
    p.SetInterpolationToPhong()
    p.SetAmbient(0.18)
    p.SetDiffuse(0.85)
    p.SetSpecular(specular)
    p.SetSpecularPower(28)
    return a


def add_masks(ren, case, names, look, block=(1, 1, 1), ssaa=1):
    for name in names:
        poly = (
            scene.mask_surface(case, name)
            if look != "voxels"
            else scene.voxel_faces(case, name, block)
        )
        a = surface_actor(poly, hexrgb(scene.COLOURS[name]), MASK_OPACITY[look].get(name, 1.0))
        if look == "voxels":
            p = a.GetProperty()
            p.SetInterpolationToFlat()
            p.EdgeVisibilityOn()
            p.SetEdgeColor(*(0.35 * c for c in hexrgb(scene.COLOURS[name])))
            p.SetLineWidth(1.0 * ssaa)
            p.SetSpecular(0.15)
            if name == "liver":
                p.BackfaceCullingOn()
        ren.AddActor(a)


def add_bone(ren, case, colour=None, opacity=1.0):
    a = surface_actor(scene.bone_surface(case), colour or BONE_COLOUR, opacity, specular=0.25)
    a.GetProperty().SetSpecularPower(18)
    ren.AddActor(a)


def add_volume(ren, case):
    image = case.image(case.ct)
    mapper = vtk.vtkGPUVolumeRayCastMapper()
    mapper.SetInputData(image)
    mapper.SetSampleDistance(0.25)
    mapper.AutoAdjustSampleDistancesOff()
    mapper.SetUseJittering(1)
    mapper.SetBlendModeToComposite()
    op, col, grad = (
        vtk.vtkPiecewiseFunction(),
        vtk.vtkColorTransferFunction(),
        vtk.vtkPiecewiseFunction(),
    )
    for hu, o in CT_OPACITY:
        op.AddPoint(hu, o)
    for hu, r, g, b in CT_COLOUR:
        col.AddRGBPoint(hu, r, g, b)
    for gm, o in CT_GRADIENT:
        grad.AddPoint(gm, o)
    prop = vtk.vtkVolumeProperty()
    prop.SetScalarOpacity(op)
    prop.SetColor(col)
    prop.SetGradientOpacity(grad)
    prop.SetInterpolationTypeToLinear()
    prop.ShadeOn()
    prop.SetAmbient(0.25)
    prop.SetDiffuse(0.85)
    prop.SetSpecular(0.35)
    prop.SetSpecularPower(24)
    prop.SetScalarOpacityUnitDistance(1.0)
    vol = vtk.vtkVolume()
    vol.SetMapper(mapper)
    vol.SetProperty(prop)
    ren.AddVolume(vol)


def build(look: str, stage: int, rw, ren, case, block=(1, 1, 1), ssaa=1):
    names = [n for _, n, _ in case.commits][: stage - 1]
    if look == "volume":
        add_volume(ren, case)
    elif look == "skeleton":
        add_bone(ren, case)
    elif look == "voxels":
        add_bone(ren, case, colour=FAINT_BONE)
    add_masks(ren, case, names, look, block, ssaa)


def grab(rw, out: Path, size, ssaa: int, transparent: bool):
    rw.Render()
    w2i = vtk.vtkWindowToImageFilter()
    w2i.SetInput(rw)
    w2i.SetInputBufferTypeToRGBA()
    w2i.ReadFrontBufferOff()
    w2i.Update()
    im = w2i.GetOutput()
    w, h, _ = im.GetDimensions()
    a = ns.vtk_to_numpy(im.GetPointData().GetScalars()).reshape(h, w, 4)[::-1]
    img = Image.fromarray(np.ascontiguousarray(a), "RGBA")
    if transparent:
        img = img.convert("RGBa").resize(size, Image.LANCZOS).convert("RGBA")
    else:
        img = img.convert("RGB").resize(size, Image.LANCZOS)
    out.parent.mkdir(parents=True, exist_ok=True)
    img.save(out, optimize=True)
    print(out, img.size)


def anchors(case) -> list[tuple[str, np.ndarray]]:
    """A point on each committed mask near its centre, in world mm: the mask voxel nearest the
    centroid of the mask's largest connected piece (26-connected)."""
    from scipy import ndimage as ndi

    out = []
    for _, name, mask in case.commits:
        lab, n = ndi.label(mask, structure=np.ones((3, 3, 3)))
        piece = lab == (np.argmax(np.bincount(lab.ravel())[1:]) + 1) if n > 1 else mask
        k, j, i = np.nonzero(piece)
        world = np.stack([i, j, k], axis=1) * np.array(case.spacing)
        nearest = world[np.argmin(((world - world.mean(axis=0)) ** 2).sum(axis=1))]
        out.append((name, nearest))
    return out


def project(ren, rw, point) -> list[float]:
    """A world point as (x, y) in 0..1 of the frame, from the top-left."""
    w, h = rw.GetSize()
    ren.SetWorldPoint(*point, 1.0)
    ren.WorldToDisplay()
    x, y, _ = ren.GetDisplayPoint()
    return [round(x / w, 4), round(1 - y / h, 4)]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("look", choices=["volume", "skeleton", "voxels"])
    ap.add_argument("out", type=Path)
    ap.add_argument("--size", default="2400x1600")
    ap.add_argument("--ssaa", type=int, default=2)
    ap.add_argument("--transparent", action="store_true")
    ap.add_argument("--stage", type=int, default=4)
    ap.add_argument(
        "--positions",
        type=Path,
        default=None,
        help="with --frames: write each committed mask's anchor point per frame (JSON) "
        "and render nothing",
    )
    ap.add_argument("--fps", type=int, default=12, help="the frame rate recorded in --positions")
    ap.add_argument(
        "--frame", choices=sorted(FRAMES), default="mocks", help="camera framing preset"
    )
    ap.add_argument("--azimuth", type=float, default=None, help="override the preset's azimuth")
    ap.add_argument(
        "--sway",
        type=float,
        default=0.0,
        help="with --frames N: swing AMP degrees each way, angle(f) = AMP sin(2 pi f / N); "
        "each distinct angle is rendered once and the N frames are written by index",
    )
    ap.add_argument("--block", default="1,1,1", help="voxel look: cell of k,j,i voxels")
    ap.add_argument("--frames", type=int, default=0)
    ap.add_argument("--step", type=float, default=7.5)
    args = ap.parse_args()
    size = tuple(int(v) for v in args.size.split("x"))
    FRAME.update(FRAMES[args.frame])
    azimuth = FRAME["azimuth"] if args.azimuth is None else args.azimuth
    case = scene.Case()
    rw, ren = window(size[0] * args.ssaa, size[1] * args.ssaa, args.transparent)
    block = tuple(int(v) for v in args.block.split(","))
    build(args.look, args.stage, rw, ren, case, block, args.ssaa)
    if args.positions:
        points = anchors(case)
        at = []
        for f in range(args.frames or 1):
            angle = (
                args.sway * math.sin(2 * math.pi * f / args.frames) if args.sway else f * args.step
            )
            camera(ren, *size, azimuth + angle)
            at.append([project(ren, rw, p) for _, p in points])
        w, h = size
        g = math.gcd(w, h)
        doc = {
            "frames": len(at),
            "fps": args.fps,
            "aspect": [w // g, h // g],
            "objects": [n for n, _ in points],
            "at": at,
        }
        args.positions.write_text(json.dumps(doc, separators=(",", ":")) + "\n")
        print(args.positions, len(at), "frames")
        return
    name = lambda f: args.out.with_name(f"{args.out.stem}-{f:03d}{args.out.suffix}")  # noqa: E731
    if args.frames and args.sway:
        # A pendulum: frame 0 is the still's view; angles repeat (f and N/2 - f): each renders once.
        done = {}
        for f in range(args.frames):
            angle = round(args.sway * math.sin(2 * math.pi * f / args.frames), 6)
            if angle in done:
                shutil.copyfile(done[angle], name(f))
                print(name(f), "=", done[angle].name)
                continue
            camera(ren, *size, azimuth + angle)
            grab(rw, name(f), size, args.ssaa, args.transparent)
            done[angle] = name(f)
    elif args.frames:
        for f in range(args.frames):
            camera(ren, *size, azimuth + f * args.step)
            grab(rw, name(f), size, args.ssaa, args.transparent)
    else:
        camera(ren, *size, azimuth)
        grab(rw, args.out, size, args.ssaa, args.transparent)


if __name__ == "__main__":
    main()
