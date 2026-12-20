// Renders every app icon from the bird photos (dev tool; needs Python with Pillow). Run with `npm run icons`.
// The pictures: installer/assets/icon-violet.webp (the default), icon-indigo.webp and icon-green.webp (drawn
// kererū), icon-kereru.png (a kererū photo), icon-fantail.webp (pīwakawaka), and icon-<bird>.webp for the
// native birds added on 19 Dec 2026 (photographs from Wikimedia Commons: installer/assets/ICON-CREDITS.md).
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
    # Native birds from photographs on Wikimedia Commons (installer/assets/ICON-CREDITS.md): each picture is
    # already the square for big icons; the second box is the face, for 32 px and below.
    'tui': ('installer/assets/icon-tui.webp', (0, 0, 1024, 1024), (138, 30, 855, 747)),
    'kiwi': ('installer/assets/icon-kiwi.webp', (0, 0, 960, 960), (278, 182, 873, 777)),
    'kea': ('installer/assets/icon-kea.webp', (0, 0, 1024, 1024), (275, 21, 909, 655)),
    'kaka': ('installer/assets/icon-kaka.webp', (0, 0, 1024, 1024), (226, 41, 922, 737)),
    'kakapo': ('installer/assets/icon-kakapo.webp', (0, 0, 1024, 1024), (220, 92, 958, 830)),
    'kakariki': ('installer/assets/icon-kakariki.webp', (0, 0, 896, 896), (454, 12, 864, 422)),
    'kokako': ('installer/assets/icon-kokako.webp', (0, 0, 1024, 1024), (407, 53, 958, 604)),
    'tieke': ('installer/assets/icon-tieke.webp', (0, 0, 1024, 1024), (174, 123, 850, 799)),
    'hihi': ('installer/assets/icon-hihi.webp', (0, 0, 1024, 1024), (123, 376, 614, 868)),
    'korimako': ('installer/assets/icon-korimako.webp', (0, 0, 842, 842), (317, 0, 755, 438)),
    'tauhou': ('installer/assets/icon-tauhou.webp', (0, 0, 937, 937), (128, 11, 552, 435)),
    'toutouwai': ('installer/assets/icon-toutouwai.webp', (0, 0, 979, 979), (135, 15, 653, 533)),
    'miromiro': ('installer/assets/icon-miromiro.webp', (0, 0, 595, 595), (144, 67, 547, 470)),
    'riroriro': ('installer/assets/icon-riroriro.webp', (0, 0, 595, 595), (163, 61, 509, 407)),
    'titipounamu': ('installer/assets/icon-titipounamu.webp', (0, 0, 635, 635), (237, 96, 603, 462)),
    'ruru': ('installer/assets/icon-ruru.webp', (0, 0, 1024, 1024), (175, 41, 749, 615)),
    'karearea': ('installer/assets/icon-karearea.webp', (0, 0, 1024, 1024), (298, 0, 774, 476)),
    'kotare': ('installer/assets/icon-kotare.webp', (0, 0, 774, 774), (213, 0, 638, 425)),
    'pukeko': ('installer/assets/icon-pukeko.webp', (0, 0, 1024, 1024), (74, 0, 628, 554)),
    'takahe': ('installer/assets/icon-takahe.webp', (0, 0, 1024, 1024), (383, 39, 908, 564)),
    'weka': ('installer/assets/icon-weka.webp', (0, 0, 968, 968), (0, 94, 484, 578)),
    'whio': ('installer/assets/icon-whio.webp', (0, 0, 1024, 1024), (167, 0, 636, 469)),
    'korora': ('installer/assets/icon-korora.webp', (0, 0, 1024, 1024), (113, 129, 695, 710)),
    'hoiho': ('installer/assets/icon-hoiho.webp', (0, 0, 1024, 1024), (44, 102, 761, 819)),
    'takapu': ('installer/assets/icon-takapu.webp', (0, 0, 1024, 1024), (51, 21, 666, 635)),
    'toroa': ('installer/assets/icon-toroa.webp', (0, 0, 1024, 1024), (156, 0, 868, 712)),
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
