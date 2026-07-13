#!/usr/bin/env python3
"""Build the lightweight Corgi theme animations from the approved source poses."""

from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageDraw, ImageEnhance, ImageFilter


ROOT = Path(__file__).resolve().parents[3]
SOURCE_DIR = ROOT / "assets" / "source" / "corgi"
OUTPUT_DIR = ROOT / "themes" / "corgi" / "assets"
CANVAS = 256
BASELINE = 232
RESAMPLE = Image.Resampling.LANCZOS


def load_source(name: str) -> Image.Image:
    image = Image.open(SOURCE_DIR / f"{name}.png").convert("RGBA")
    return image.resize((CANVAS, CANVAS), RESAMPLE)


def clone_over_eye(
    image: Image.Image,
    source_box: tuple[int, int, int, int],
    target_box: tuple[int, int, int, int],
) -> None:
    target_size = (target_box[2] - target_box[0], target_box[3] - target_box[1])
    patch = image.crop(source_box).resize(target_size, RESAMPLE)
    existing = image.crop(target_box)
    mask = Image.new("L", target_size, 0)
    ImageDraw.Draw(mask).ellipse((0, 0, target_size[0] - 1, target_size[1] - 1), fill=255)
    mask = mask.filter(ImageFilter.GaussianBlur(1.5))
    image.paste(Image.composite(patch, existing, mask), target_box[:2])


def build_eye_free_idle() -> Image.Image:
    image = load_source("idle")
    clone_over_eye(image, (102, 82, 108, 95), (109, 81, 117, 96))
    clone_over_eye(image, (133, 79, 141, 93), (124, 78, 133, 93))
    image.save(OUTPUT_DIR / "idle-base.png", optimize=True)
    return image


def build_dozing_source(eye_free_idle: Image.Image) -> Image.Image:
    image = eye_free_idle.copy()
    draw = ImageDraw.Draw(image)
    color = (48, 35, 25, 255)
    draw.arc((108, 84, 117, 93), 12, 168, fill=color, width=2)
    draw.arc((124, 81, 134, 90), 12, 168, fill=color, width=2)
    return image


def pose(
    image: Image.Image,
    *,
    scale: float = 1.0,
    scale_x: float = 1.0,
    scale_y: float = 1.0,
    dx: float = 0.0,
    dy: float = 0.0,
    angle: float = 0.0,
    center_x: float = CANVAS / 2,
    baseline: float = BASELINE,
) -> Image.Image:
    bbox = image.getchannel("A").getbbox()
    if bbox is None:
        raise ValueError("source pose has no visible pixels")
    subject = image.crop(bbox)
    width = max(1, round(subject.width * scale * scale_x))
    height = max(1, round(subject.height * scale * scale_y))
    subject = subject.resize((width, height), RESAMPLE)
    if angle:
        subject = subject.rotate(angle, resample=Image.Resampling.BICUBIC, expand=True)
    frame = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    x = round(center_x - subject.width / 2 + dx)
    y = round(baseline - subject.height + dy)
    frame.alpha_composite(subject, (x, y))
    return frame


def wave(index: int, count: int, cycles: float = 1.0) -> float:
    return math.sin(math.tau * cycles * index / count)


def tint(frame: Image.Image, color: tuple[int, int, int], strength: float) -> Image.Image:
    solid = Image.new("RGBA", frame.size, (*color, 255))
    mixed = Image.blend(frame, solid, strength)
    mixed.putalpha(frame.getchannel("A"))
    return mixed


def save_apng(name: str, frames: list[Image.Image], duration: int = 90) -> None:
    if len(frames) < 2:
        raise ValueError(f"{name} needs at least two frames")
    path = OUTPUT_DIR / name
    frames[0].save(
        path,
        format="PNG",
        save_all=True,
        append_images=frames[1:],
        duration=duration,
        loop=0,
        disposal=2,
        blend=0,
        optimize=True,
    )
    print(f"wrote {path.relative_to(ROOT)} ({len(frames)} frames)")


def crossfade(first: Image.Image, second: Image.Image, count: int, reverse: bool = False) -> list[Image.Image]:
    frames = []
    for index in range(count):
        progress = index / (count - 1)
        eased = progress * progress * (3 - 2 * progress)
        if reverse:
            eased = 1 - eased
        frames.append(Image.blend(pose(first), pose(second), eased))
    return frames


def main() -> None:
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    idle = load_source("idle")
    thinking = load_source("thinking")
    working = load_source("working")
    sleeping = load_source("sleeping")
    eye_free_idle = build_eye_free_idle()
    dozing = build_dozing_source(eye_free_idle)

    count = 8
    save_apng(
        "idle-look.apng",
        [pose(thinking, angle=1.5 * wave(i, count), dy=-2 * abs(wave(i, count))) for i in range(count)],
        120,
    )
    save_apng(
        "thinking.apng",
        [pose(thinking, angle=2.0 * wave(i, count), dy=-3 * abs(wave(i, count))) for i in range(count)],
        110,
    )
    save_apng(
        "working.apng",
        [
            pose(
                working,
                dx=2 * wave(i, count),
                dy=-5 * abs(wave(i, count, 2)),
                scale_x=1 + 0.025 * wave(i, count, 2),
                scale_y=1 - 0.02 * wave(i, count, 2),
            )
            for i in range(count)
        ],
        75,
    )
    save_apng(
        "juggling.apng",
        [pose(working, angle=3.5 * wave(i, count), dy=-4 * abs(wave(i, count, 2))) for i in range(count)],
        80,
    )
    save_apng(
        "building.apng",
        [pose(working, scale=1 + 0.035 * abs(wave(i, count)), dy=-7 * abs(wave(i, count, 2))) for i in range(count)],
        70,
    )
    save_apng(
        "conducting.apng",
        [pose(thinking, angle=4.5 * wave(i, count), dx=3 * wave(i, count)) for i in range(count)],
        85,
    )
    save_apng(
        "sweeping.apng",
        [pose(working, dx=9 * wave(i, count), angle=2 * wave(i, count)) for i in range(count)],
        85,
    )
    save_apng(
        "carrying.apng",
        [pose(thinking, scale=1 + 0.02 * abs(wave(i, count)), dy=-4 * abs(wave(i, count))) for i in range(count)],
        100,
    )
    save_apng(
        "error.apng",
        [tint(pose(thinking, dx=(-7 if i % 2 else 7), angle=(-2 if i % 2 else 2)), (224, 78, 63), 0.10) for i in range(count)],
        85,
    )
    save_apng(
        "attention.apng",
        [
            pose(
                idle,
                dy=-11 * abs(wave(i, count, 2)),
                scale_x=1 + 0.04 * abs(wave(i, count, 2)),
                scale_y=1 - 0.03 * abs(wave(i, count, 2)),
            )
            for i in range(count)
        ],
        85,
    )
    save_apng(
        "notification.apng",
        [pose(thinking, scale=1 + 0.045 * abs(wave(i, count)), dy=-6 * abs(wave(i, count))) for i in range(count)],
        95,
    )
    save_apng(
        "roam.apng",
        [pose(working, dx=3 * wave(i, count), dy=-6 * abs(wave(i, count, 2))) for i in range(count)],
        65,
    )

    yawn_frames = []
    for i in range(10):
        openness = abs(wave(i, 10))
        frame = pose(idle, scale_y=1 + 0.05 * openness, dy=-5 * openness)
        draw = ImageDraw.Draw(frame)
        draw.ellipse((137, 116, 144, 124 + round(4 * openness)), fill=(48, 35, 25, 255))
        yawn_frames.append(frame)
    save_apng("yawning.apng", yawn_frames, 150)
    save_apng(
        "dozing.apng",
        [pose(dozing, angle=1.0 * wave(i, count), dy=2 * abs(wave(i, count))) for i in range(count)],
        150,
    )
    save_apng("collapsing.apng", crossfade(idle, sleeping, 10), 140)
    save_apng(
        "sleeping.apng",
        [pose(sleeping, scale_y=1 + 0.018 * wave(i, count), scale_x=1 - 0.008 * wave(i, count)) for i in range(count)],
        180,
    )
    save_apng("waking.apng", crossfade(idle, sleeping, 10, reverse=True), 120)

    save_apng(
        "react-drag.apng",
        [pose(idle, angle=5 * wave(i, count), scale=0.98 + 0.02 * abs(wave(i, count))) for i in range(count)],
        85,
    )
    save_apng(
        "react-drag-left.apng",
        [pose(idle, angle=-7 - 2 * wave(i, count), dx=-5) for i in range(count)],
        85,
    )
    save_apng(
        "react-drag-right.apng",
        [pose(idle, angle=7 + 2 * wave(i, count), dx=5) for i in range(count)],
        85,
    )
    save_apng(
        "react-poke-left.apng",
        [pose(idle, dx=-8 * abs(wave(i, count)), angle=-4 * abs(wave(i, count))) for i in range(count)],
        90,
    )
    save_apng(
        "react-poke-right.apng",
        [pose(idle, dx=8 * abs(wave(i, count)), angle=4 * abs(wave(i, count))) for i in range(count)],
        90,
    )
    save_apng(
        "react-annoyed.apng",
        [tint(pose(thinking, dx=(-9 if i % 2 else 9)), (232, 116, 80), 0.08) for i in range(count)],
        75,
    )
    save_apng(
        "react-double.apng",
        [pose(idle, dy=-14 * abs(wave(i, count, 2)), scale=1 + 0.05 * abs(wave(i, count, 2))) for i in range(count)],
        70,
    )

    mini_scale = 0.68
    save_apng(
        "mini-idle.apng",
        [pose(idle, scale=mini_scale, dy=-2 * abs(wave(i, count))) for i in range(count)],
        140,
    )
    save_apng(
        "mini-enter.apng",
        [pose(idle, scale=mini_scale, dx=58 * (1 - i / (count - 1))) for i in range(count)],
        90,
    )
    save_apng(
        "mini-enter-sleep.apng",
        [pose(sleeping, scale=mini_scale, dx=58 * (1 - i / (count - 1))) for i in range(count)],
        90,
    )
    save_apng(
        "mini-crabwalk.apng",
        [pose(working, scale=mini_scale, dx=3 * wave(i, count), dy=-4 * abs(wave(i, count, 2))) for i in range(count)],
        70,
    )
    save_apng(
        "mini-peek.apng",
        [pose(thinking, scale=mini_scale, dy=-9 * abs(wave(i, count))) for i in range(count)],
        100,
    )
    save_apng(
        "mini-alert.apng",
        [pose(thinking, scale=mini_scale * (1 + 0.04 * abs(wave(i, count))), dy=-6 * abs(wave(i, count))) for i in range(count)],
        90,
    )
    save_apng(
        "mini-happy.apng",
        [pose(idle, scale=mini_scale, dy=-10 * abs(wave(i, count, 2))) for i in range(count)],
        85,
    )
    save_apng(
        "mini-sleep.apng",
        [pose(sleeping, scale=mini_scale, scale_y=1 + 0.02 * wave(i, count)) for i in range(count)],
        180,
    )
    save_apng(
        "mini-working.apng",
        [pose(working, scale=mini_scale, dy=-4 * abs(wave(i, count, 2))) for i in range(count)],
        75,
    )


if __name__ == "__main__":
    main()
