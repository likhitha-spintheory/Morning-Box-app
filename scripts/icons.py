"""Makes every Morning Box icon from the one approved icon, the "Morning Box" wordmark (design/app-icon-ios-1024.png):
website and install icons, favicon, Android launcher icons, and the iPhone app icon. Run again if that design changes:
    python scripts/icons.py
Needs Pillow (pip install pillow)."""
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SRC = Image.open(ROOT / 'design' / 'app-icon-ios-1024.png').convert('RGB')
BG = SRC.getpixel((2, 2))                    # the icon's ivory, (253, 248, 241)
# The wordmark spans about 83% of the width and 54% of the height. Half its diagonal is about 0.493 of the icon size,
# so it fits inside a circle of radius r when the icon is scaled to at most r / 0.493.


def fit(size, scale, transparent=False):
    """The icon scaled to `scale` of a `size` square canvas, centred."""
    inner = round(size * scale)
    canvas = Image.new('RGBA', (size, size), (0, 0, 0, 0) if transparent else BG + (255,))
    canvas.paste(SRC.resize((inner, inner), Image.LANCZOS), ((size - inner) // 2, (size - inner) // 2))
    return canvas


def circle(img):
    mask = Image.new('L', (img.width * 4, img.height * 4), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, mask.width - 1, mask.height - 1), fill=255)
    out = img.copy()
    out.putalpha(mask.resize(img.size, Image.LANCZOS))
    return out


# Website, install manifest and iPhone home screen (full square; the phone rounds the corners)
icons = ROOT / 'public' / 'icons'
for s in (192, 512):
    SRC.resize((s, s), Image.LANCZOS).save(icons / f'morning-box-{s}.png', optimize=True)
SRC.resize((180, 180), Image.LANCZOS).save(icons / 'apple-touch-icon.png', optimize=True)
for name in ('apple-touch-icon.png', 'apple-touch-icon-precomposed.png'):
    SRC.resize((180, 180), Image.LANCZOS).save(ROOT / 'public' / name, optimize=True)
# Maskable install icon: the wordmark inside the 80% safe circle
fit(512, 0.78).convert('RGB').save(icons / 'morning-box-maskable-512.png', optimize=True)
# Favicon: cropped close to the wordmark so it stays as readable as possible at 16 to 48 px
SRC.crop((72, 81, 952, 961)).save(ROOT / 'public' / 'favicon.ico', sizes=[(16, 16), (32, 32), (48, 48)])

# Android launcher: legacy square and round icons (48 dp), adaptive foreground (108 dp, safe circle 33 dp radius)
res = ROOT / 'android' / 'app' / 'src' / 'main' / 'res'
for d, k in {'mdpi': 1, 'hdpi': 1.5, 'xhdpi': 2, 'xxhdpi': 3, 'xxxhdpi': 4}.items():
    out = res / f'mipmap-{d}'
    px = round(48 * k)
    SRC.resize((px, px), Image.LANCZOS).save(out / 'ic_launcher.png', optimize=True)
    circle(fit(px, 0.95)).save(out / 'ic_launcher_round.png', optimize=True)
    fg = round(108 * k)
    fit(fg, 66 / 108).save(out / 'ic_launcher_foreground.png', optimize=True)

# iPhone app icon (1024, no transparency)
SRC.save(ROOT / 'ios' / 'App' / 'App' / 'Assets.xcassets' / 'AppIcon.appiconset' / 'AppIcon-512@2x.png', optimize=True)
print('icons written, background', '#%02X%02X%02X' % BG)
