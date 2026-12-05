"""把 shoot.mjs 产出的 *.raw.png 压成 256 色调色板 PNG（Pillow），并删除原图。用法：python3 compress.py"""
import glob
import os

from PIL import Image

here = os.path.dirname(os.path.abspath(__file__))
out_dir = os.path.dirname(here)
for raw in sorted(glob.glob(os.path.join(out_dir, "*.raw.png"))):
    img = Image.open(raw).convert("RGB")
    pal = img.quantize(colors=256, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.FLOYDSTEINBERG)
    dst = raw.replace(".raw.png", ".png")
    pal.save(dst, optimize=True)
    os.remove(raw)
    print("%-28s %5d KB" % (os.path.basename(dst), os.path.getsize(dst) // 1024))
