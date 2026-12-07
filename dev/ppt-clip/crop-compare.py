# -*- coding: utf-8 -*-
# Crops the pasted content out of a big PowerPoint slide render and puts it next
# to MechMark's own export at the same scale, for eyeballing.
import sys
from PIL import Image, ImageChops
ppt = Image.open(sys.argv[1]).convert('RGB')
mm = Image.open(sys.argv[2]).convert('RGB')
bg = Image.new('RGB', ppt.size, (255, 255, 255))
box = ImageChops.difference(ppt, bg).getbbox()
crop = ppt.crop(box)
scale = crop.width / mm.width
mm2 = mm.resize((crop.width, round(mm.height * scale)), Image.LANCZOS)
out = Image.new('RGB', (crop.width, crop.height + mm2.height + 20), (255, 255, 255))
out.paste(mm2, (0, 0)); out.paste(crop, (0, mm2.height + 20))
out.save(sys.argv[3])
print('saved', sys.argv[3], out.size)
