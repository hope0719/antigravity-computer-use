#!/opt/homebrew/bin/python3
import json
import subprocess
import sys
import time
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont


def get_primary_screen():
    try:
        out = subprocess.check_output(
            ["/opt/homebrew/bin/peekaboo", "screen", "list", "--json"],
            stderr=subprocess.DEVNULL,
            timeout=5,
        ).decode("utf-8", errors="ignore")
        idx = out.find("{")
        if idx >= 0:
            data = json.loads(out[idx:])
            screens = data.get("data", {}).get("screens", [])
            if screens:
                s = screens[0]
                return (
                    int(s["resolution"]["width"]),
                    int(s["resolution"]["height"]),
                    float(s.get("scaleFactor", 2)),
                )
    except Exception:
        pass
    return (1470, 956, 2.0)


def load_font(size):
    for p in (
        "/System/Library/Fonts/Menlo.ttc",
        "/System/Library/Fonts/SFNSMono.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
    ):
        try:
            return ImageFont.truetype(p, size)
        except Exception:
            continue
    return ImageFont.load_default()


def main():
    req = json.loads(sys.stdin.read() or "{}")
    grid = bool(req.get("grid", True))
    step = int(req.get("grid_step", 100))
    crop = req.get("crop")  # optional {"x":..,"y":..,"width":..,"height":..} in logical px
    out_path = req.get("output_path") or f"/tmp/cua-grid-{int(time.time() * 1000)}.png"

    raw_path = f"/tmp/cua-raw-{int(time.time() * 1000)}.png"
    subprocess.check_call(["/usr/sbin/screencapture", "-x", raw_path], timeout=10)

    log_w, log_h, _ = get_primary_screen()
    img = Image.open(raw_path).convert("RGBA")
    scale_x = img.width / float(log_w)
    scale_y = img.height / float(log_h)

    ox, oy, cw, ch = 0, 0, log_w, log_h
    if isinstance(crop, dict):
        ox = max(0, int(crop.get("x", 0)))
        oy = max(0, int(crop.get("y", 0)))
        cw = min(log_w - ox, max(50, int(crop.get("width", log_w - ox))))
        ch = min(log_h - oy, max(50, int(crop.get("height", log_h - oy))))
        box = (
            int(round(ox * scale_x)),
            int(round(oy * scale_y)),
            int(round((ox + cw) * scale_x)),
            int(round((oy + ch) * scale_y)),
        )
        img = img.crop(box)
        if "grid_step" not in req:
            step = 50

    if grid:
        overlay = Image.new("RGBA", img.size, (0, 0, 0, 0))
        draw = ImageDraw.Draw(overlay)
        font = load_font(max(18, int(11 * scale_x)))
        sub_step = max(25, step // 2)

        start_x = (ox // sub_step) * sub_step
        for lx in range(start_x, ox + cw + 1, sub_step):
            if lx < ox:
                continue
            px = int(round((lx - ox) * scale_x))
            is_major = (lx % step == 0)
            color = (220, 38, 38, 120) if is_major else (220, 38, 38, 48)
            width = 2 if is_major else 1
            draw.line([(px, 0), (px, img.height)], fill=color, width=width)
            if is_major and lx > ox:
                label = str(lx)
                bbox = draw.textbbox((0, 0), label, font=font)
                tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
                draw.rectangle([px + 2, 4, px + tw + 8, th + 10], fill=(20, 20, 20, 195))
                draw.text((px + 5, 6), label, fill=(255, 255, 255, 245), font=font)

        start_y = (oy // sub_step) * sub_step
        for ly in range(start_y, oy + ch + 1, sub_step):
            if ly < oy:
                continue
            py = int(round((ly - oy) * scale_y))
            is_major = (ly % step == 0)
            color = (37, 99, 235, 120) if is_major else (37, 99, 235, 48)
            width = 2 if is_major else 1
            draw.line([(0, py), (img.width, py)], fill=color, width=width)
            if is_major and ly > oy:
                label = str(ly)
                bbox = draw.textbbox((0, 0), label, font=font)
                tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
                draw.rectangle([4, py + 2, tw + 10, py + th + 8], fill=(20, 20, 20, 195))
                draw.text((7, py + 4), label, fill=(255, 255, 255, 245), font=font)

        img = Image.alpha_composite(img, overlay)

    img.convert("RGB").save(out_path, "PNG", optimize=True)
    Path(raw_path).unlink(missing_ok=True)
    print(json.dumps({
        "path": out_path,
        "logical_screen": {"width": log_w, "height": log_h},
        "logical_region": {"x": ox, "y": oy, "width": cw, "height": ch},
        "grid": grid,
        "grid_step": step,
    }))


if __name__ == "__main__":
    main()
