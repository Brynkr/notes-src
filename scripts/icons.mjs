// Renders every app icon from the bird photos (dev tool; needs Python with Pillow). Run with `npm run icons`.
// The pictures: installer/assets/icon-violet.webp (the default), icon-indigo.webp and icon-green.webp (drawn
// kererū), icon-kereru.png (a kererū photo) and icon-fantail.webp (pīwakawaka).
// The default bird's icons, under the names everything uses:
//   installer/assets/icon.ico, icon-256.png, icon-512.png   (Windows / macOS / Linux installers)
//   web/static/icon-32.png, icon-192.webp, icon-512.webp     (favicon, PWA; WebP keeps them small)
//   web/static/icon-maskable.webp                            (PWA, full bleed)
// Every bird, for Appearance → App icon (web/appearance/icons.ts):
//   web/static/icons/<bird>-32.png, <bird>-192.webp          (favicon, the choice's preview)
//   web/static/icons/<bird>.ico, <bird>-256.png              (the app windows fetch these: taskbar/dock icon)
// Large sizes use a wider crop; 32 px and below a tighter crop of the face, which is all that reads at that size.
import { execFileSync } from "node:child_process";

execFileSync(process.platform === "win32" ? "python" : "python3", ["-I", "-c", `
import os
from PIL import Image, ImageDraw

# (left, top, right, bottom) crops of each photo: WIDE for big icons, FACE for tiny ones.
BIRDS = {
    'violet': ('installer/assets/icon-violet.webp', (4, 6, 1044, 1046), (150, 20, 890, 760)),
    'indigo': ('installer/assets/icon-indigo.webp', (3, 4, 1043, 1044), (150, 20, 890, 760)),
    'green': ('installer/assets/icon-green.webp', (8, 8, 1048, 1048), (150, 20, 890, 760)),
    'photo': ('installer/assets/icon-kereru.png', (30, 0, 269, 239), (50, 0, 215, 165)),
    'fantail': ('installer/assets/icon-fantail.webp', (40, 250, 516, 726), (120, 370, 480, 730)),
}
DEFAULT = 'violet'

def renderer(bird):
    path, wide, face = BIRDS[bird]
    src = Image.open(path).convert('RGB')
    WIDE, FACE = src.crop(wide), src.crop(face)
    def rounded(size):
        # A 56/64 square, corner radius 14/64, transparent margin.
        crop = FACE if size <= 32 else WIDE
        big = size * 4
        inset, side, r = round(big * 4 / 64), big - 2 * round(big * 4 / 64), round(big * 14 / 64)
        mask = Image.new('L', (big, big), 0)
        ImageDraw.Draw(mask).rounded_rectangle((inset, inset, inset + side - 1, inset + side - 1), r, fill=255)
        out = Image.new('RGBA', (big, big), (0, 0, 0, 0))
        out.paste(crop.resize((side, side), Image.LANCZOS), (inset, inset))
        out.putalpha(mask)
        return out.resize((size, size), Image.LANCZOS)
    return rounded, WIDE

def ico(rounded, path):
    sizes = [16, 24, 32, 48, 64, 128, 256]
    frames = [rounded(s) for s in sizes]
    frames[-1].save(path, sizes=[(s, s) for s in sizes], append_images=frames[:-1])

os.makedirs('web/static/icons', exist_ok=True)
for bird in BIRDS:
    rounded, wide = renderer(bird)
    rounded(32).save(f'web/static/icons/{bird}-32.png', optimize=True)
    rounded(192).save(f'web/static/icons/{bird}-192.webp', quality=82, method=6)
    rounded(256).save(f'web/static/icons/{bird}-256.png', optimize=True)
    ico(rounded, f'web/static/icons/{bird}.ico')
    if bird != DEFAULT:
        continue
    for size, path in [(512, 'installer/assets/icon-512.png'), (256, 'installer/assets/icon-256.png'), (32, 'web/static/icon-32.png')]:
        rounded(size).save(path, optimize=True)
    for size in [192, 512]:
        rounded(size).save(f'web/static/icon-{size}.webp', quality=82, method=6)
    # Maskable: full bleed; launchers cut it to their own shape and keep the middle 80%.
    wide.resize((512, 512), Image.LANCZOS).save('web/static/icon-maskable.webp', quality=82, method=6)
    ico(rounded, 'installer/assets/icon.ico')
`], { stdio: "inherit" });
