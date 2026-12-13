"""Regenerates the photo fixtures of photos.spec.ts (needs Pillow; run: python3 make-fixtures.py)."""
from PIL import Image, ImageDraw

# 96x64 stored pixels, EXIF Orientation 6 (rotate 90 clockwise to view) and a GPS position: shows upright as 64x96.
img = Image.new('RGB', (96, 64), (200, 40, 40))
ImageDraw.Draw(img).rectangle((48, 0, 95, 63), fill=(40, 40, 200))
exif = Image.Exif()
exif[0x0112] = 6
gps = exif.get_ifd(0x8825)
gps[1] = 'N'
gps[2] = (51.0, 30.0, 0.0)
gps[3] = 'W'
gps[4] = (0.0, 7.0, 0.0)
img.save('photo-rotated-gps.jpg', 'JPEG', quality=85, exif=exif)

# 64x64, the top half fully transparent, the bottom half opaque green.
png = Image.new('RGBA', (64, 64), (0, 0, 0, 0))
ImageDraw.Draw(png).rectangle((0, 32, 63, 63), fill=(0, 160, 0, 255))
png.save('transparent.png', 'PNG')
