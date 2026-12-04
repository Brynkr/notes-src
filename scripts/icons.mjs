// Renders every app icon from the fantail photo, installer/assets/icon-source.webp
// (dev tool; needs Python with Pillow). Run with `npm run icons`.
//   installer/assets/icon.ico, icon-256.png, icon-512.png   (Windows / macOS / Linux installers)
//   web/static/icon-32.png, icon-192.webp, icon-512.webp     (favicon, PWA; WebP keeps them small)
//   web/static/icon-maskable.webp                            (PWA, full bleed)
// Large sizes use a crop with some of the fanned tail; 32 px and below use a
// tighter crop of the face, which is all that reads at that size.
import { execFileSync } from "node:child_process";

execFileSync(process.platform === "win32" ? "python" : "python3", ["-I", "-c", `
from PIL import Image, ImageDraw
src = Image.open('installer/assets/icon-source.webp').convert('RGB')
WIDE = src.crop((40, 250, 516, 726))   # head, body and a bit of tail
FACE = src.crop((120, 370, 480, 730))  # head and body only, for tiny sizes

def rounded(size):
    # Same shape as the old icon: a 56/64 square, corner radius 14/64, transparent margin.
    crop = FACE if size <= 32 else WIDE
    big = size * 4
    inset, side, r = round(big * 4 / 64), big - 2 * round(big * 4 / 64), round(big * 14 / 64)
    mask = Image.new('L', (big, big), 0)
    ImageDraw.Draw(mask).rounded_rectangle((inset, inset, inset + side - 1, inset + side - 1), r, fill=255)
    out = Image.new('RGBA', (big, big), (0, 0, 0, 0))
    out.paste(crop.resize((side, side), Image.LANCZOS), (inset, inset))
    out.putalpha(mask)
    return out.resize((size, size), Image.LANCZOS)

for size, path in [(512, 'installer/assets/icon-512.png'), (256, 'installer/assets/icon-256.png'), (32, 'web/static/icon-32.png')]:
    rounded(size).save(path, optimize=True)
for size in [192, 512]:
    rounded(size).save(f'web/static/icon-{size}.webp', quality=82, method=6)

# Maskable: full bleed; launchers cut it to their own shape and keep the middle 80%.
WIDE.resize((512, 512), Image.LANCZOS).save('web/static/icon-maskable.webp', quality=82, method=6)

sizes = [16, 24, 32, 48, 64, 128, 256]
frames = [rounded(s) for s in sizes]
frames[-1].save('installer/assets/icon.ico', sizes=[(s, s) for s in sizes], append_images=frames[:-1])
`], { stdio: "inherit" });
