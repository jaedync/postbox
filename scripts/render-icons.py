#!/usr/bin/env python3
"""Render Postbox PWA PNG icons reproducibly from web/icon.svg.

Outputs:
  - web/apple-touch-icon.png   (180x180, opaque full-bleed background for iOS/iPadOS)
  - web/icon-192.png           (192x192, rounded monochrome badge)
  - web/icon-512.png           (512x512, rounded monochrome badge)
  - web/icon-maskable-512.png  (512x512, opaque full-bleed with >=20% safe-zone padding)

Requires `rsvg-convert` on PATH.
"""

from __future__ import annotations

import argparse
import shutil
import struct
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
SVG_NS = "http://www.w3.org/2000/svg"
BADGE_FILL = "#1a1a1d"
GLYPH_FILL = "#ffffff"
# Scale inner glyph inside the 64x64 viewBox so maskable icons keep ~25% margin per side.
MASKABLE_GLYPH_SCALE = 0.85

TARGETS: tuple[tuple[str, int, str], ...] = (
    ("apple-touch-icon.png", 180, "full_bleed"),
    ("icon-192.png", 192, "badge"),
    ("icon-512.png", 512, "badge"),
    ("icon-maskable-512.png", 512, "maskable"),
)


def extract_glyph_paths(svg_path: Path) -> list[str]:
    """Read path `d` attributes from web/icon.svg so it remains the single source of truth."""
    tree = ET.parse(svg_path)
    root = tree.getroot()
    paths: list[str] = []
    for elem in root.iter(f"{{{SVG_NS}}}path"):
        d = elem.attrib.get("d")
        if d:
            paths.append(d)
    if not paths:
        raise ValueError(f"No <path> elements found in {svg_path}")
    return paths


def build_variant_svg(paths: list[str], mode: str) -> str:
    """Build a standalone light-palette SVG for rasterization."""
    path_tags = "\n".join(
        f'    <path fill="{GLYPH_FILL}" d="{d}"/>' for d in paths
    )
    if mode == "badge":
        return (
            f'<svg xmlns="{SVG_NS}" viewBox="0 0 64 64">\n'
            f'  <rect width="64" height="64" rx="14" fill="{BADGE_FILL}"/>\n'
            f"{path_tags}\n"
            f"</svg>\n"
        )
    if mode == "full_bleed":
        return (
            f'<svg xmlns="{SVG_NS}" viewBox="0 0 64 64">\n'
            f'  <rect width="64" height="64" fill="{BADGE_FILL}"/>\n'
            f"{path_tags}\n"
            f"</svg>\n"
        )
    if mode == "maskable":
        offset = round(32.0 * (1.0 - MASKABLE_GLYPH_SCALE), 4)
        return (
            f'<svg xmlns="{SVG_NS}" viewBox="0 0 64 64">\n'
            f'  <rect width="64" height="64" fill="{BADGE_FILL}"/>\n'
            f'  <g transform="translate({offset} {offset}) scale({MASKABLE_GLYPH_SCALE})">\n'
            f"{path_tags}\n"
            f"  </g>\n"
            f"</svg>\n"
        )
    raise ValueError(f"Unknown icon mode: {mode}")


def read_png_dimensions(png_path: Path) -> tuple[int, int]:
    """Validate PNG magic bytes and return (width, height) from IHDR."""
    data = png_path.read_bytes()
    if len(data) < 24 or data[:8] != PNG_SIGNATURE:
        raise ValueError(f"{png_path} is not a valid PNG file")
    if data[12:16] != b"IHDR":
        raise ValueError(f"{png_path} is missing IHDR chunk")
    width, height = struct.unpack(">II", data[16:24])
    return width, height


def render_png(svg_source: str, size: int, output_path: Path, rsvg_bin: str) -> None:
    """Rasterize SVG source to an exact size x size PNG via rsvg-convert."""
    with tempfile.NamedTemporaryFile("w", suffix=".svg", encoding="utf-8", delete=False) as tmp:
        tmp.write(svg_source)
        tmp_path = Path(tmp.name)
    try:
        subprocess.run(
            [
                rsvg_bin,
                "--width",
                str(size),
                "--height",
                str(size),
                "--format",
                "png",
                "--output",
                str(output_path),
                str(tmp_path),
            ],
            check=True,
        )
    finally:
        tmp_path.unlink(missing_ok=True)


def verify_outputs(web_dir: Path) -> None:
    """Assert every expected PNG exists with valid signature and exact dimensions."""
    for filename, expected_size, _mode in TARGETS:
        out_path = web_dir / filename
        if not out_path.is_file():
            raise FileNotFoundError(f"Missing icon file: {out_path}")
        width, height = read_png_dimensions(out_path)
        if (width, height) != (expected_size, expected_size):
            raise ValueError(
                f"{filename}: expected {expected_size}x{expected_size}, got {width}x{height}"
            )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Render Postbox PNG icons from web/icon.svg.")
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify existing PNG outputs without regenerating them.",
    )
    args = parser.parse_args(argv)

    repo_root = Path(__file__).resolve().parent.parent
    web_dir = repo_root / "web"
    source_svg = web_dir / "icon.svg"

    if args.check:
        verify_outputs(web_dir)
        print("OK: all Postbox PNG icons match expected dimensions.")
        return 0

    rsvg_bin = shutil.which("rsvg-convert")
    if not rsvg_bin:
        print("Error: rsvg-convert not found on PATH.", file=sys.stderr)
        return 1

    paths = extract_glyph_paths(source_svg)
    for filename, size, mode in TARGETS:
        svg_source = build_variant_svg(paths, mode)
        out_path = web_dir / filename
        render_png(svg_source, size, out_path, rsvg_bin)

    verify_outputs(web_dir)
    for filename, size, _mode in TARGETS:
        out_path = web_dir / filename
        print(f"Rendered {filename} ({size}x{size}, {out_path.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
