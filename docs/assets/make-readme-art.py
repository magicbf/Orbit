# Regenerate: python3 docs/assets/make-readme-art.py .   (run from the repo root)
"""Generates the README artwork (dark galaxy style of the web app) into docs/assets/."""
import random, re, sys, pathlib

ROOT = pathlib.Path(sys.argv[1])
OUT = ROOT / 'docs' / 'assets'
OUT.mkdir(parents=True, exist_ok=True)
FONT = "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
MONO = "'SF Mono', ui-monospace, Menlo, Consolas, monospace"


def inner(svg_path, prefix):
    """The children of an SVG file, with its ids renamed so several copies can live in one document."""
    s = svg_path.read_text()
    vb = re.search(r'viewBox="([^"]*)"', s).group(1)
    body = re.sub(r'^.*?<svg[^>]*>', '', s, flags=re.S)
    body = re.sub(r'</svg>\s*$', '', body.strip())
    body = re.sub(r'<title>.*?</title>', '', body, flags=re.S)
    body = re.sub(r'id="([^"]+)"', lambda m: f'id="{prefix}{m.group(1)}"', body)
    body = re.sub(r'url\(#([^)]+)\)', lambda m: f'url(#{prefix}{m.group(1)})', body)
    return vb, body


def stars(w, h, n, seed, max_r=1.3):
    rnd = random.Random(seed)
    out = []
    for _ in range(n):
        x, y = rnd.uniform(0, w), rnd.uniform(0, h)
        r = rnd.choice([0.5, 0.6, 0.7, 0.8, 1.0, max_r])
        o = rnd.uniform(0.25, 0.9)
        c = rnd.choice(['#FFFFFF', '#FFFFFF', '#D9CCFF', '#B79CFF', '#E9C8FF'])
        out.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{r}" fill="{c}" opacity="{o:.2f}"/>')
    return '\n'.join(out)


def sparkle(x, y, s, color, o):
    return (f'<path d="M{x} {y-s}Q{x} {y} {x+s} {y}Q{x} {y} {x} {y+s}Q{x} {y} {x-s} {y}Q{x} {y} {x} {y-s}Z" '
            f'fill="{color}" opacity="{o}"/>')


SKY_DEFS = '''
<radialGradient id="neb1" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#6A3DE8" stop-opacity=".55"/><stop offset=".55" stop-color="#4B25B8" stop-opacity=".18"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient>
<radialGradient id="neb2" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#C25FD6" stop-opacity=".45"/><stop offset=".6" stop-color="#8A3DB0" stop-opacity=".12"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient>
<radialGradient id="neb3" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#4B6BFF" stop-opacity=".4"/><stop offset=".6" stop-color="#2A3DB8" stop-opacity=".1"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient>
<linearGradient id="grad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3A1C9A"/><stop offset=".52" stop-color="#6A3DE8"/><stop offset="1" stop-color="#A84BC9"/></linearGradient>
<linearGradient id="gradText" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#B79CFF"/><stop offset=".5" stop-color="#E7DCFF"/><stop offset="1" stop-color="#E9A8F5"/></linearGradient>
<linearGradient id="hair" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#A88BFF" stop-opacity="0"/><stop offset=".5" stop-color="#A88BFF" stop-opacity=".55"/><stop offset="1" stop-color="#A88BFF" stop-opacity="0"/></linearGradient>
<filter id="glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="18"/></filter>
'''


def hero():
    W, H = 1280, 460
    vb, logo = inner(ROOT / 'apps/web/src/ui/brand/logo-mark.svg', 'h-')
    pills = ['Two-step login', 'Sealed sender', 'Safety codes', 'Photos without metadata', 'Open source']
    px, pieces = 0, []
    widths = [len(p) * 8.4 + 34 for p in pills]
    total = sum(widths) + 12 * (len(pills) - 1)
    px = (W - total) / 2
    for p, w in zip(pills, widths):
        pieces.append(
            f'<g transform="translate({px:.1f} 372)"><rect width="{w:.1f}" height="34" rx="17" fill="#131020" '
            f'stroke="#A88BFF" stroke-opacity=".28"/><text x="{w/2:.1f}" y="22" text-anchor="middle" '
            f'font-family="{FONT}" font-size="14.5" font-weight="500" fill="#D9D1F5">{p}</text></g>')
        px += w + 12
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" role="img" aria-label="Orbit — end-to-end encrypted messaging">
<title>Orbit — end-to-end encrypted messaging</title>
<defs>{SKY_DEFS}
<clipPath id="frame"><rect width="{W}" height="{H}" rx="28"/></clipPath>
</defs>
<g clip-path="url(#frame)">
<rect width="{W}" height="{H}" fill="#000"/>
<ellipse cx="300" cy="140" rx="420" ry="230" fill="url(#neb1)"/>
<ellipse cx="1010" cy="330" rx="430" ry="220" fill="url(#neb2)"/>
<ellipse cx="760" cy="60" rx="300" ry="160" fill="url(#neb3)"/>
{stars(W, H, 260, 7)}
{sparkle(118, 92, 9, '#B79CFF', .9)}{sparkle(1168, 84, 7, '#E9C8FF', .8)}{sparkle(1082, 402, 6, '#C25FD6', .8)}{sparkle(196, 396, 5, '#9C6BFF', .7)}{sparkle(964, 150, 4, '#FFFFFF', .7)}
<path d="M880 40 L1010 104" stroke="url(#hair)" stroke-width="1.4" stroke-linecap="round" opacity=".7"/>
<circle cx="640" cy="150" r="96" fill="#6A3DE8" opacity=".35" filter="url(#glow)"/>
<svg x="530" y="40" width="220" height="220" viewBox="{vb}">{logo}</svg>
<text x="640" y="296" text-anchor="middle" font-family="{FONT}" font-size="64" font-weight="800" letter-spacing="-1.5" fill="url(#gradText)">Orbit</text>
<text x="640" y="336" text-anchor="middle" font-family="{FONT}" font-size="21" font-weight="500" fill="#A39BC2">End-to-end encrypted messaging. No phone number, no email — just a username.</text>
{''.join(pieces)}
<rect x=".5" y=".5" width="{W-1}" height="{H-1}" rx="27.5" fill="none" stroke="#fff" stroke-opacity=".07"/>
</g>
</svg>'''


def tick2(x, y, c):
    return (f'<path d="M{x} {y}l3 3 6-6.5M{x+5} {y+3}l1 0.2 6-6.7" fill="none" stroke="{c}" stroke-width="1.6" '
            f'stroke-linecap="round" stroke-linejoin="round"/>')


def avatar(cx, cy, r, initials, g1, g2, gid):
    return (f'<defs><linearGradient id="{gid}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="{g1}"/>'
            f'<stop offset="1" stop-color="{g2}"/></linearGradient></defs><circle cx="{cx}" cy="{cy}" r="{r}" fill="url(#{gid})"/>'
            f'<text x="{cx}" y="{cy + r*0.36:.1f}" text-anchor="middle" font-family="{FONT}" font-size="{r*0.9:.1f}" '
            f'font-weight="700" fill="#fff">{initials}</text>')


def chat():
    W, H = 1280, 760
    vb, logo = inner(ROOT / 'apps/web/src/ui/brand/logo-mark.svg', 'c-')
    T = lambda x, y, s, txt, fill='#EEEAFB', w=400, anchor='start', fam=FONT: (
        f'<text x="{x}" y="{y}" font-family="{fam}" font-size="{s}" font-weight="{w}" fill="{fill}" text-anchor="{anchor}">{txt}</text>')
    rows = [
        ('MC', 'Maya Chen', 'Photo · The view from the rooftop', '18:42', '#8F63FF', '#C25FD6', True, 0),
        ('JR', 'Jonas Reed', 'typing…', '18:10', '#4B6BFF', '#8F63FF', False, 2),
        ('AK', 'Aiko', 'Thanks! That worked', '16:20', '#3FA7E0', '#6A3DE8', False, 0),
        ('SV', 'Sam Vega', 'Voice of reason, as always', 'Mon', '#2FB59A', '#4B6BFF', False, 0),
        ('LN', 'Lena', 'See you on Saturday', 'Sun', '#E06A9E', '#A84BC9', False, 0),
    ]
    list_items = []
    for i, (ini, name, last, time, g1, g2, sel, unread) in enumerate(rows):
        y = 176 + i * 72
        bg = f'<rect x="96" y="{y-6}" width="300" height="64" rx="14" fill="#16122A"/>' if sel else ''
        lastfill = '#A88BFF' if last == 'typing…' else '#A39BC2'
        badge = (f'<circle cx="374" cy="{y+38}" r="10" fill="#6A3DE8"/>' + T(374, y + 42.5, 11.5, unread, '#fff', 700, 'middle')) if unread else ''
        list_items.append(bg + avatar(132, y + 26, 22, ini, g1, g2, f'av{i}') + T(166, y + 21, 15.5, name, '#EEEAFB', 600) +
                          T(166, y + 43, 13.5, last, lastfill) + T(384, y + 21, 12, time, '#7E76A0', 400, 'end') + badge)
    photo = '''<defs><radialGradient id="ph1" cx="35%" cy="45%" r="60%"><stop offset="0" stop-color="#E07BE8"/><stop offset=".45" stop-color="#7E52F5"/><stop offset="1" stop-color="#1B1150"/></radialGradient>
<radialGradient id="ph2" cx="75%" cy="70%" r="45%"><stop offset="0" stop-color="#4B6BFF" stop-opacity=".9"/><stop offset="1" stop-color="#4B6BFF" stop-opacity="0"/></radialGradient>
<clipPath id="phc"><rect x="468" y="430" width="300" height="180" rx="14"/></clipPath></defs>
<g clip-path="url(#phc)"><rect x="468" y="430" width="300" height="180" fill="url(#ph1)"/><rect x="468" y="430" width="300" height="180" fill="url(#ph2)"/>
<path d="M468 590 L540 548 L590 572 L660 520 L768 584 L768 610 L468 610Z" fill="#0B0820" opacity=".85"/>
<circle cx="700" cy="468" r="2" fill="#fff"/><circle cx="560" cy="476" r="1.4" fill="#fff"/><circle cx="628" cy="452" r="1.1" fill="#fff" opacity=".8"/><circle cx="742" cy="500" r="1.2" fill="#fff" opacity=".7"/></g>'''
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" role="img" aria-label="The Orbit web app: a chat with a photo, read ticks and a verified contact">
<title>The Orbit web app</title>
<defs>{SKY_DEFS}
<linearGradient id="out" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6A3DE8"/><stop offset="1" stop-color="#A84BC9"/></linearGradient>
<clipPath id="win"><rect x="20" y="20" width="{W-40}" height="{H-40}" rx="22"/></clipPath>
<clipPath id="convo"><rect x="420" y="108" width="500" height="{H-128}"/></clipPath>
<filter id="shadow" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="14"/></filter>
</defs>
<rect width="{W}" height="{H}" fill="none"/>
<rect x="30" y="34" width="{W-60}" height="{H-50}" rx="22" fill="#6A3DE8" opacity=".25" filter="url(#shadow)"/>
<g clip-path="url(#win)">
<rect x="20" y="20" width="{W-40}" height="{H-40}" fill="#000"/>
<!-- title bar -->
<rect x="20" y="20" width="{W-40}" height="44" fill="#0B0813"/>
<circle cx="46" cy="42" r="6" fill="#2A2540"/><circle cx="66" cy="42" r="6" fill="#2A2540"/><circle cx="86" cy="42" r="6" fill="#2A2540"/>
<rect x="560" y="30" width="160" height="24" rx="12" fill="#16122A"/>
{T(640, 47, 12.5, 'orbit.example', '#A39BC2', 500, 'middle')}
<!-- rail -->
<rect x="20" y="64" width="64" height="{H-84}" fill="#0B0813"/>
<svg x="30" y="76" width="44" height="44" viewBox="{vb}">{logo}</svg>
<rect x="34" y="138" width="36" height="36" rx="10" fill="#16122A"/>
<path d="M44 148h16v11h-9l-4 4v-4h-3z" fill="none" stroke="#C9BCFF" stroke-width="1.6" stroke-linejoin="round"/>
<path d="M42 199l3.5-9h13l3.5 9v6h-20z M42 199h6l1.5 3h5l1.5-3h6" fill="none" stroke="#7E76A0" stroke-width="1.6" stroke-linejoin="round"/>
<circle cx="64" cy="188" r="7" fill="#6A3DE8"/>{T(64, 191.5, 9.5, '1', '#fff', 700, 'middle')}
<rect x="44" y="232" width="16" height="11" rx="2" fill="none" stroke="#7E76A0" stroke-width="1.6"/><path d="M48 247h8" stroke="#7E76A0" stroke-width="1.6" stroke-linecap="round"/>
<circle cx="52" cy="{H-60}" r="15" fill="url(#out)"/>{T(52, H - 55, 11, 'YOU', '#fff', 700, 'middle')}
<!-- chat list -->
<rect x="84" y="64" width="324" height="{H-84}" fill="#05030A"/>
<rect x="408" y="64" width="1" height="{H-84}" fill="#fff" opacity=".07"/>
{T(104, 106, 24, 'Chats', '#EEEAFB', 700)}
<rect x="356" y="84" width="34" height="34" rx="11" fill="url(#out)"/><path d="M373 94v14M366 101h14" stroke="#fff" stroke-width="2" stroke-linecap="round"/>
<rect x="100" y="128" width="292" height="34" rx="11" fill="#131020"/>
<circle cx="120" cy="144" r="5.5" fill="none" stroke="#7E76A0" stroke-width="1.5"/><path d="M124 148l4 4" stroke="#7E76A0" stroke-width="1.5" stroke-linecap="round"/>
{T(136, 149.5, 13.5, 'Search', '#7E76A0')}
{''.join(list_items)}
{T(246, H - 44, 11.5, '🔒 Your chats are end-to-end encrypted', '#7E76A0', 400, 'middle')}
<!-- conversation -->
<g clip-path="url(#convo)">
<rect x="409" y="64" width="520" height="{H-84}" fill="#000"/>
<ellipse cx="660" cy="420" rx="300" ry="260" fill="url(#neb1)" opacity=".5"/>
<g opacity=".8">{stars(1280, 760, 140, 11, 1.0)}</g>
</g>
<rect x="409" y="64" width="520" height="64" fill="#05030A" opacity=".92"/>
{avatar(448, 96, 20, 'MC', '#8F63FF', '#C25FD6', 'avh')}
{T(478, 92, 16, 'Maya Chen', '#EEEAFB', 600)}
<path d="M582 81l6 2.4v4c0 3.4-2.6 5.8-6 6.8-3.4-1-6-3.4-6-6.8v-4z" fill="none" stroke="#A88BFF" stroke-width="1.4"/><path d="M579.4 87.6l1.8 1.8 3.4-3.6" fill="none" stroke="#A88BFF" stroke-width="1.4" stroke-linecap="round"/>
{T(478, 112, 12.5, '@maya · Verified', '#A39BC2')}
<rect x="512" y="144" width="314" height="26" rx="13" fill="#131020" stroke="#fff" stroke-opacity=".06"/>
{T(669, 161.5, 11.5, '🔒 Messages are end-to-end encrypted.', '#A39BC2', 400, 'middle')}
<rect x="632" y="186" width="74" height="24" rx="12" fill="#131020"/>{T(669, 202.5, 12, 'Today', '#A39BC2', 500, 'middle')}
<rect x="436" y="226" width="268" height="44" rx="18" fill="#16122A"/>{T(454, 253, 14.5, 'Are we still on for tonight?', '#EEEAFB')}
{T(446, 288, 11, '18:31', '#7E76A0')}
<rect x="610" y="300" width="292" height="66" rx="18" fill="url(#out)"/>
{T(628, 327, 14.5, 'Yes! Just finishing up here.', '#fff')}{T(628, 350, 14.5, 'Sending you a photo of the view', '#fff')}
{T(862, 384, 11, '18:33', '#7E76A0', 400, 'end')}{tick2(868, 380, '#A88BFF')}{T(886, 384, 11, 'Read', '#A88BFF', 500)}
<rect x="460" y="422" width="316" height="234" rx="18" fill="#16122A"/>
{photo}
{T(476, 640, 14.5, 'The view from the rooftop 🌌', '#EEEAFB')}
{T(470, 674, 11, '18:40', '#7E76A0')}
<rect x="436" y="{H-62}" width="420" height="40" rx="20" fill="#0B0813" stroke="#fff" stroke-opacity=".08"/>
<path d="M461 {H-48}l-6.5 6.5a4 4 0 0 0 5.6 5.6l8-8a6.5 6.5 0 0 0-9.2-9.2l-8 8" fill="none" stroke="#A39BC2" stroke-width="1.5" stroke-linecap="round" transform="translate(0 4)"/>
{T(484, H - 37, 14, 'Message Maya', '#7E76A0')}
<circle cx="884" cy="{H-42}" r="22" fill="url(#out)"/><path d="M876 {H-42}l16-7-5 15-3-6z" fill="#fff"/>
<!-- contact panel -->
<rect x="929" y="64" width="1" height="{H-84}" fill="#fff" opacity=".07"/>
<rect x="930" y="64" width="{W-950}" height="{H-84}" fill="#05030A"/>
{avatar(1095, 150, 44, 'MC', '#8F63FF', '#C25FD6', 'avp')}
{T(1095, 222, 19, 'Maya Chen', '#EEEAFB', 700, 'middle')}{T(1095, 244, 14, '@maya', '#A39BC2', 400, 'middle')}
<rect x="954" y="266" width="282" height="150" rx="18" fill="#0B0813" stroke="#fff" stroke-opacity=".07"/>
<path d="M977 282l7 2.8v4.6c0 4-3 6.8-7 7.8-4-1-7-3.8-7-7.8v-4.6z" fill="none" stroke="#A88BFF" stroke-width="1.5"/><path d="M974 289.6l2 2 4-4.2" fill="none" stroke="#A88BFF" stroke-width="1.5" stroke-linecap="round"/>
{T(994, 295, 15.5, 'Verified contact', '#EEEAFB', 700)}
{T(972, 320, 12.5, 'You compared safety codes in person.', '#A39BC2')}
<rect x="970" y="334" width="250" height="60" rx="10" fill="#131020"/>
{T(986, 359, 15, '37145 90821 44027', '#D9D1F5', 500, 'start', MONO)}{T(986, 382, 15, '66193 05582 71830', '#D9D1F5', 500, 'start', MONO)}
{T(958, 452, 13, 'PRIVACY', '#7E76A0', 600)}
{T(958, 486, 14.5, 'Send read receipts', '#EEEAFB')}<rect x="1192" y="472" width="40" height="22" rx="11" fill="#6A3DE8"/><circle cx="1221" cy="483" r="8" fill="#fff"/>
<rect x="958" y="506" width="274" height="1" fill="#fff" opacity=".07"/>
{T(958, 536, 14.5, 'Show typing', '#EEEAFB')}<rect x="1192" y="522" width="40" height="22" rx="11" fill="#6A3DE8"/><circle cx="1221" cy="533" r="8" fill="#fff"/>
<rect x="958" y="556" width="274" height="1" fill="#fff" opacity=".07"/>
{T(1095, 596, 14.5, 'Block Maya', '#FF7A99', 600, 'middle')}
</g>
<rect x="20.5" y="20.5" width="{W-41}" height="{H-41}" rx="21.5" fill="none" stroke="#fff" stroke-opacity=".1"/>
</svg>'''


def features():
    W, H = 1280, 280
    cards = [
        ('Private by design', ['Messages, photos and profiles are', 'end-to-end encrypted. The server', 'only ever stores ciphertext.'], 'lock'),
        ('Sealed sender', ['Between contacts the server never', 'learns who sent a message — and', 'strangers wait in Requests.'], 'envelope'),
        ('Verified contacts', ['Compare safety codes or scan a QR', 'code. A changed key is never', 'accepted silently.'], 'shield'),
        ('Clean photos', ['Photos are redrawn in your browser', 'before encryption: no location,', 'no camera data, ever.'], 'photo'),
    ]
    icons = {
        'lock': '<rect x="-11" y="-3" width="22" height="17" rx="4"/><path d="M-6.5 -3v-5a6.5 6.5 0 0 1 13 0v5"/><circle cx="0" cy="5.5" r="1.8" fill="#fff" stroke="none"/>',
        'envelope': '<rect x="-13" y="-9" width="26" height="19" rx="4"/><path d="M-12 -7l12 9 12-9"/>',
        'shield': '<path d="M0 -13l11 4.4v7.2c0 6.6-4.8 11.2-11 12.9-6.2-1.7-11-6.3-11-12.9v-7.2z"/><path d="M-4.6 0.4l3.2 3.2 6.2-6.6"/>',
        'photo': '<rect x="-13" y="-10" width="26" height="20" rx="4"/><circle cx="-5" cy="-3" r="2.6"/><path d="M-12 8l7.5-7 5 4.5 5-4 7.5 6"/>',
    }
    cw, gap = 290, 20
    x0 = (W - (4 * cw + 3 * gap)) / 2
    out = []
    for i, (title, lines, icon) in enumerate(cards):
        x = x0 + i * (cw + gap)
        body = ''.join(f'<text x="{x+26}" y="{176 + j*22}" font-family="{FONT}" font-size="14.5" fill="#A39BC2">{l}</text>' for j, l in enumerate(lines))
        out.append(f'''<g>
<rect x="{x}" y="36" width="{cw}" height="208" rx="22" fill="#0B0813" stroke="#A88BFF" stroke-opacity=".16"/>
<rect x="{x}" y="36" width="{cw}" height="1.2" fill="url(#hair)"/>
<circle cx="{x+54}" cy="92" r="34" fill="#6A3DE8" opacity=".35" filter="url(#glow)"/>
<rect x="{x+26}" y="64" width="56" height="56" rx="16" fill="url(#out)"/>
<g transform="translate({x+54} 92)" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">{icons[icon]}</g>
<text x="{x+26}" y="150" font-family="{FONT}" font-size="19" font-weight="700" fill="#EEEAFB">{title}</text>
{body}
</g>''')
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" role="img" aria-label="Private by design, sealed sender, verified contacts, clean photos">
<title>What Orbit protects</title>
<defs>{SKY_DEFS}
<linearGradient id="out" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6A3DE8"/><stop offset="1" stop-color="#A84BC9"/></linearGradient>
<clipPath id="frame"><rect width="{W}" height="{H}" rx="28"/></clipPath>
</defs>
<g clip-path="url(#frame)">
<rect width="{W}" height="{H}" fill="#000"/>
<ellipse cx="200" cy="260" rx="380" ry="200" fill="url(#neb1)" opacity=".7"/>
<ellipse cx="1100" cy="40" rx="360" ry="180" fill="url(#neb2)" opacity=".6"/>
{stars(W, H, 150, 23)}
{''.join(out)}
<rect x=".5" y=".5" width="{W-1}" height="{H-1}" rx="27.5" fill="none" stroke="#fff" stroke-opacity=".07"/>
</g>
</svg>'''


(OUT / 'readme-hero.svg').write_text(hero())
(OUT / 'readme-app.svg').write_text(chat())
(OUT / 'readme-features.svg').write_text(features())
print('ok')
