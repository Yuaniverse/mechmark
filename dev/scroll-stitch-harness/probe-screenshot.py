"""Build known overlapping crops from a supplied screenshot, preserving fixed UI.

This is a pixel replay, not a claim to have captured the authenticated site.
Outputs stay in the ignored out/ directory.
"""
import argparse
import json
import subprocess
from pathlib import Path
from PIL import Image

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("screenshot", type=Path)
args = parser.parse_args()
out = Path(__file__).with_name("out") / "screenshot-replay"
out.mkdir(parents=True, exist_ok=True)
source = Image.open(args.screenshot).convert("RGBA")
width, source_h = source.size
height, top, left = 650, 62, 100
# Stop before the source's own button at y=835 enters the document crops;
# the only floating widget in these frames is the one explicitly pasted.
positions = [0, 40, 80, 120, 160]
manifest = {"width": width, "height": height, "top": top, "left": left, "cases": []}
for variant in ("content", "fixed-header", "fixed-header-sidebar", "fixed-header-sidebar-chat"):
    frames = []
    for position in positions:
        assert height + position <= source_h
        frame = source.crop((0, position, width, position + height))
        if "header" in variant:
            frame.paste(source.crop((0, top + position, width, height + position)), (0, top))
            frame.paste(source.crop((0, 0, width, top)), (0, 0))
        if "sidebar" in variant:
            frame.paste(source.crop((0, top, left, height)), (0, top))
        if "chat" in variant:
            frame.paste(source.crop((1649, 835, 1784, 890)), (1649, height - 70))
        name = f"{variant}-{position}"
        frame.save(out / (name + ".png"))
        (out / (name + ".rgba")).write_bytes(frame.tobytes())
        frames.append({"position": position, "file": name + ".rgba"})
    manifest["cases"].append({"name": variant, "frames": frames})
(out / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
subprocess.run(["node", str(Path(__file__).with_name("replay-screenshot.cjs")), str(out / "manifest.json")], check=True)
for sample in manifest["cases"]:
    result_h = height + positions[-1]
    result = Image.frombytes("RGBA", (width, result_h), (out / (sample["name"] + "-stitched.rgba")).read_bytes())
    result.save(out / (sample["name"] + "-stitched.png"))
    # These source pixels were unobstructed. All earlier inserted copies of
    # the floating widget must be replaced by the original document pixels.
    if "chat" in sample["name"]:
        clean_rect = (left, top, width, positions[-1] + height - 70)
        assert result.crop(clean_rect).tobytes() == source.crop(clean_rect).tobytes(), "floating widget left ghosts or damaged document pixels"
        print("PASS: all revealed content pixels match; no earlier floating-button copies remain")
