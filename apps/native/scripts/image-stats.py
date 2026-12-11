#!/usr/bin/env python3
"""Cheap checks on a screenshot, with only the Python standard library.

  image-stats.py blank <png> [--crop-top F] [--crop-bottom F]
      Exits 0 when the image shows something, 3 when it looks blank (one flat color,
      give or take a few stray pixels). Prints a JSON line with the numbers either way.
      Both app screens are dark, so this counts colors rather than testing brightness.

  image-stats.py diff <png-a> <png-b> [--crop-top F] [--crop-bottom F] [--min-change F]
      Prints a JSON line with the share of sampled pixels that changed between the two
      images (to see whether an animation moved). Exits 3 when that share is below
      --min-change (default 0: never), else 0.

  image-stats.py region <png> --x0 F --x1 F --y0 F --y1 F [--min-share F] [--max-share F]
      Prints a JSON line with the share of near-white pixels (every channel at least
      NEAR_WHITE_MIN, channels within NEAR_WHITE_SPREAD of each other) inside the box
      x0..x1, y0..y1 (fractions of the width and height, from the top left). Exits 3 when
      the share is below --min-share or above --max-share, else 0. Used to see that a light
      button is drawn, or that a dark strip is not white.

--crop-top / --crop-bottom drop that fraction of the image height first (the iOS status
bar and home indicator, the macOS title bar), so system chrome alone cannot pass the
blank check.

On macOS the image is first shrunk with `sips` so the pure-Python PNG decoder stays fast;
elsewhere it is read as is (8-bit, non-interlaced PNGs, which is what simctl, screencapture
and sips write).
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib

MAX_EDGE = 360  # pixels on the long edge after shrinking
MIN_DISTINCT_COLORS = 6  # after quantizing to 4 bits per channel
MIN_NON_DOMINANT_SHARE = 0.004  # at least 0.4% of pixels differ from the main color
NEAR_WHITE_MIN = 205  # the talk button is #f4f4f8 to #e7e7ef; dark glass is below 40
NEAR_WHITE_SPREAD = 40  # near white means gray-ish, not a bright accent color


def shrink(path: str, workdir: str) -> str:
    if shutil.which("sips") is None:
        return path
    out = os.path.join(workdir, os.path.basename(path) + ".small.png")
    result = subprocess.run(
        ["sips", "-s", "format", "png", "-Z", str(MAX_EDGE), path, "--out", out],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    return out if result.returncode == 0 and os.path.exists(out) else path


def paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    return b if pb <= pc else c


def read_png(path: str) -> tuple[int, int, int, bytes]:
    """Returns (width, height, channels, raw rows without filter bytes)."""
    with open(path, "rb") as handle:
        data = handle.read()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError(f"{path}: not a PNG")
    pos = 8
    width = height = 0
    bit_depth = color_type = interlace = 0
    palette = b""
    idat = bytearray()
    while pos < len(data):
        (length,) = struct.unpack(">I", data[pos : pos + 4])
        kind = data[pos + 4 : pos + 8]
        body = data[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if kind == b"IHDR":
            width, height, bit_depth, color_type, _, _, interlace = struct.unpack(">IIBBBBB", body)
        elif kind == b"PLTE":
            palette = body
        elif kind == b"IDAT":
            idat += body
        elif kind == b"IEND":
            break
    if interlace != 0 or bit_depth not in (1, 2, 4, 8, 16):
        raise ValueError(f"{path}: unsupported PNG (bit depth {bit_depth}, interlace {interlace})")
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[color_type]
    bits_per_pixel = channels * bit_depth
    stride = (width * bits_per_pixel + 7) // 8
    bpp = max(1, bits_per_pixel // 8)  # filter unit, in bytes
    raw = zlib.decompress(bytes(idat))
    out = bytearray(stride * height)
    prev = bytearray(stride)
    src = 0
    for row in range(height):
        kind = raw[src]
        src += 1
        line = bytearray(raw[src : src + stride])
        src += stride
        if kind == 1:
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 0xFF
        elif kind == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif kind == 3:
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif kind == 4:
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                up_left = prev[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + paeth(left, prev[i], up_left)) & 0xFF
        out[row * stride : (row + 1) * stride] = line
        prev = line
    # Normalize to one byte per sample.
    if bit_depth == 16:
        out = out[0::2]
    elif bit_depth < 8:
        per_byte = 8 // bit_depth
        mask = (1 << bit_depth) - 1
        scale = 1 if color_type == 3 else 255 // mask
        samples = bytearray()
        for row in range(height):
            line = out[row * stride : (row + 1) * stride]
            for x in range(width * channels):
                byte = line[x // per_byte]
                shift = 8 - bit_depth * (x % per_byte + 1)
                samples.append(((byte >> shift) & mask) * scale)
        out = samples
    if color_type == 3:
        expanded = bytearray()
        for index in out:
            expanded += palette[index * 3 : index * 3 + 3]
        return width, height, 3, bytes(expanded)
    return width, height, channels, bytes(out)


def pixels(
    path: str,
    crop_top: float,
    crop_bottom: float,
    workdir: str,
    crop_left: float = 0.0,
    crop_right: float = 0.0,
) -> list[tuple[int, int, int]]:
    width, height, channels, raw = read_png(shrink(path, workdir))
    first = int(height * crop_top)
    last = max(first + 1, int(height * (1.0 - crop_bottom)))
    left = int(width * crop_left)
    right = max(left + 1, int(width * (1.0 - crop_right)))
    step = max(1, max(width, height) // MAX_EDGE)
    result = []
    for y in range(first, min(last, height), step):
        base = y * width * channels
        for x in range(left, min(right, width), step):
            i = base + x * channels
            if channels >= 3:
                result.append((raw[i], raw[i + 1], raw[i + 2]))
            else:
                result.append((raw[i], raw[i], raw[i]))
    return result


def blank(args: argparse.Namespace, workdir: str) -> int:
    pix = pixels(args.image, args.crop_top, args.crop_bottom, workdir)
    counts: dict[tuple[int, int, int], int] = {}
    for r, g, b in pix:
        key = (r >> 4, g >> 4, b >> 4)
        counts[key] = counts.get(key, 0) + 1
    dominant = max(counts.values()) if counts else 0
    total = len(pix) or 1
    non_dominant = 1.0 - dominant / total
    distinct = sum(1 for n in counts.values() if n >= 2)
    is_blank = distinct < MIN_DISTINCT_COLORS or non_dominant < MIN_NON_DOMINANT_SHARE
    print(
        json.dumps(
            {
                "image": os.path.basename(args.image),
                "sampledPixels": total,
                "distinctColors": distinct,
                "nonDominantShare": round(non_dominant, 4),
                "blank": is_blank,
            }
        )
    )
    return 3 if is_blank else 0


def diff(args: argparse.Namespace, workdir: str) -> int:
    a = pixels(args.image, args.crop_top, args.crop_bottom, workdir)
    b = pixels(args.other, args.crop_top, args.crop_bottom, workdir)
    n = min(len(a), len(b))
    changed = sum(
        1 for i in range(n) if abs(a[i][0] - b[i][0]) + abs(a[i][1] - b[i][1]) + abs(a[i][2] - b[i][2]) > 24
    )
    share = changed / (n or 1)
    print(
        json.dumps(
            {
                "images": [os.path.basename(args.image), os.path.basename(args.other)],
                "sampledPixels": n,
                "changedShare": round(share, 4),
                "minChange": args.min_change,
                "sameSize": len(a) == len(b),
            }
        )
    )
    return 3 if share < args.min_change or n == 0 else 0


def region(args: argparse.Namespace, workdir: str) -> int:
    for name in ("x0", "x1", "y0", "y1"):
        if not 0.0 <= getattr(args, name) <= 1.0:
            raise ValueError(f"--{name} must be between 0 and 1")
    if args.x0 >= args.x1 or args.y0 >= args.y1:
        raise ValueError("empty region")
    pix = pixels(args.image, args.y0, 1.0 - args.y1, workdir, args.x0, 1.0 - args.x1)
    white = sum(1 for r, g, b in pix if min(r, g, b) >= NEAR_WHITE_MIN and max(r, g, b) - min(r, g, b) <= NEAR_WHITE_SPREAD)
    share = white / (len(pix) or 1)
    print(
        json.dumps(
            {
                "image": os.path.basename(args.image),
                "region": [args.x0, args.x1, args.y0, args.y1],
                "sampledPixels": len(pix),
                "nearWhiteShare": round(share, 4),
                "minShare": args.min_share,
                "maxShare": args.max_share,
            }
        )
    )
    return 3 if share < args.min_share or share > args.max_share or not pix else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("blank", "diff"):
        p = sub.add_parser(name)
        p.add_argument("image")
        if name == "diff":
            p.add_argument("other")
            p.add_argument("--min-change", type=float, default=0.0)
        p.add_argument("--crop-top", type=float, default=0.0)
        p.add_argument("--crop-bottom", type=float, default=0.0)
    p = sub.add_parser("region")
    p.add_argument("image")
    for name in ("--x0", "--x1", "--y0", "--y1"):
        p.add_argument(name, type=float, required=True)
    p.add_argument("--min-share", type=float, default=0.0)
    p.add_argument("--max-share", type=float, default=1.0)
    args = parser.parse_args()
    commands = {"blank": blank, "diff": diff, "region": region}
    with tempfile.TemporaryDirectory(prefix="swa-image-") as workdir:
        try:
            return commands[args.command](args, workdir)
        except (OSError, ValueError, zlib.error, KeyError, struct.error) as error:
            print(json.dumps({"image": args.image, "error": str(error)}))
            return 2


if __name__ == "__main__":
    sys.exit(main())
