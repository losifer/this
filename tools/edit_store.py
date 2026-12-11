"""Edit-mode back end for tools/dev-server.py.

Maps elements of index.html to their exact source spans, so edits made in
the browser patch only the spots that changed (the rest of the file keeps
its formatting, entities and comments byte for byte).

Every element whose tag is in MARK gets a number, in document order. The
dev server injects those numbers as data-eid="N" into the page it serves;
the edit client sends changes back keyed by them, along with a hash of the
file it was served, so a stale page can't overwrite newer source.
"""
import hashlib
import html
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from html.parser import HTMLParser

MARK = {'h1', 'h2', 'h3', 'h4', 'h5', 'p', 'dt', 'dd', 'figcaption', 'blockquote',
        'img', 'video', 'button', 'li', 'ul', 'ol', 'hr', 'dl', 'header'}
# text blocks edit mode can add, in the site's own styles
TEXT_STYLES = {
    'title': '<h3 class="project-subtitle"{ref}>{html}</h3>',
    'subtitle': '<h4 class="project-subtitle shot-subtitle"{ref}>{html}</h4>',
    'bold': '<p class="project-desc is-bold"{ref}>{html}</p>',
    'paragraph': '<p class="project-desc"{ref}>{html}</p>',
    'caption': '<p class="project-caption"{ref}>{html}</p>',
}
BLOCK = {'h1', 'h2', 'h3', 'h4', 'h5', 'p', 'blockquote', 'ul', 'ol', 'hr', 'dl', 'header'}
TEXT = {'h1', 'h2', 'h3', 'h4', 'h5', 'p', 'dt', 'dd', 'figcaption', 'blockquote'}
VOID = {'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
        'source', 'track', 'wbr'}
ATTRS = {'src', 'poster', 'data-full', 'width', 'height', 'alt', 'aria-label'}
PATH_ATTRS = {'src', 'poster', 'data-full'}
# markup an edited text element may not gain: block structure, or anything executable
BAD_HTML = re.compile(r'<\s*/?\s*(script|style|iframe|object|embed|div|section|'
                      r'h[1-6]|p|dt|dd|figcaption|blockquote|li|ul|ol|img|video|button)\b'
                      r'|\son\w+\s*=|javascript:', re.I)


class EditError(Exception):
    def __init__(self, msg, status=400):
        super().__init__(msg)
        self.status = status


class _Spans(HTMLParser):
    def __init__(self, src):
        super().__init__(convert_charrefs=False)
        self.src = src
        self.line_starts = [0]
        for m in re.finditer('\n', src):
            self.line_starts.append(m.end())
        self.marked, self.stack = [], []

    def _off(self):
        line, col = self.getpos()
        return self.line_starts[line - 1] + col

    def _open(self, tag, attrs, void):
        start = self._off()
        text = self.get_starttag_text()
        el = {'tag': tag, 'start': start, 'open_end': start + len(text), 'attrs': dict(attrs),
              'kids': [], 'parent': self.stack[-1] if self.stack else None,
              'depth': len(self.stack), 'eid': None}
        if el['parent'] is not None:
            el['parent']['kids'].append(el)
        if tag in MARK:
            el['eid'] = len(self.marked)
            self.marked.append(el)
        if void:
            el['close_start'] = el['close_end'] = el['open_end']
        else:
            self.stack.append(el)

    def handle_starttag(self, tag, attrs):
        self._open(tag, attrs, tag in VOID)

    def handle_startendtag(self, tag, attrs):
        self._open(tag, attrs, True)

    def handle_endtag(self, tag):
        pos = self._off()
        end = self.src.index('>', pos) + 1
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i]['tag'] == tag:
                for implicit in self.stack[i + 1:]:      # closed by omission
                    implicit['close_start'] = implicit['close_end'] = pos
                el = self.stack[i]
                el['close_start'], el['close_end'] = pos, end
                del self.stack[i:]
                return


def parse(src):
    p = _Spans(src)
    p.feed(src)
    p.close()
    return p.marked


def file_hash(data):
    return hashlib.sha256(data).hexdigest()[:16]


def annotate(src):
    """The page with data-eid on every marked element (for serving only)."""
    out, last = [], 0
    for el in parse(src):
        i = el['open_end'] - 1                               # the closing '>'
        if src[i - 1] == '/':
            i -= 1
        out.append(src[last:i])
        out.append(f' data-eid="{el["eid"]}"')
        last = i
    out.append(src[last:])
    return ''.join(out)


def _safe_path(root, value):
    """A project asset path, relative to the repo, that exists."""
    root = os.path.abspath(root)
    rel = value.split('?', 1)[0]
    full = os.path.normpath(os.path.join(root, rel))
    projects = os.path.join(root, 'projects') + os.sep
    if not full.startswith(projects) or not os.path.isfile(full):
        raise EditError(f'not a project file: {value}')
    return full


def _set_attrs(tag_text, attrs):
    for key, val in attrs.items():
        esc = html.escape(str(val), quote=True)
        pat = re.compile(r'(\s' + re.escape(key) + r'\s*=\s*)("[^"]*"|\'[^\']*\'|[^\s>]+)')
        if pat.search(tag_text):
            tag_text = pat.sub(lambda m: f'{m.group(1)}"{esc}"', tag_text, count=1)
        else:
            i = len(tag_text) - (2 if tag_text.endswith('/>') else 1)
            tag_text = f'{tag_text[:i]} {key}="{esc}"{tag_text[i:]}'
    return tag_text


REF = re.compile(r' data-edit-ref="n?\d+"')
NEW_REF = re.compile(r'^n\d+$')   # an item added earlier in the same save


def _find(src, ref):
    for el in parse(src):
        if el['attrs'].get('data-edit-ref') == str(ref):
            return el
    raise EditError(f'lost track of element {ref}')


def _clip_icon(src):
    m = re.search(r'<span class="clip-icon".*?</span>', src, re.S)
    return m.group(0) if m else ''


def _new_item(src, kind, media, light, ref):
    """Markup for an added image or clip: a figure whose button opens it in the lightbox."""
    esc = lambda v: html.escape(str(v), quote=True)
    label = esc(media.get('label') or ('Expand image' if kind == 'image' else 'Expand clip'))
    cls = 'clip is-light' if light else 'clip'
    if kind == 'image':
        full = media['src']
        inner = (f'<img src="{esc(media["src"])}" alt="" width="{media["width"]}" height="{media["height"]}" '
                 f'loading="lazy" decoding="async">')
    else:
        full = media['full']
        inner = (f'<video class="project-video" src="{esc(media["src"])}" poster="{esc(media["poster"])}" '
                 f'width="{media["width"]}" height="{media["height"]}" muted playsinline preload="none" aria-hidden="true"></video>')
    return [f'<li data-edit-ref="{ref}">',
            '  <figure class="shot">',
            f'    <button class="{cls}" type="button" data-full="{esc(full)}" aria-label="{label}">',
            f'      {inner}',
            f'      {_clip_icon(src)}',
            '    </button>',
            '  </figure>',
            '</li>']


def apply(root, path, payload):
    with open(path, 'rb') as f:
        data = f.read()
    if payload.get('hash') != file_hash(data):
        raise EditError('index.html changed since this page loaded. Reload, then redo the edits.', 409)
    src = data.decode('utf-8')
    els = parse(src)
    ops = payload.get('ops', [])

    def get(eid):
        if not isinstance(eid, int) or not 0 <= eid < len(els):
            raise EditError(f'unknown element {eid!r}')
        return els[eid]

    # Tag every element an edit refers to with a temporary data-edit-ref, so
    # each step can find it again even after earlier steps moved things.
    refs = set()
    for op in ops:
        refs.add(op.get('eid'))
        if op.get('type') == 'order':
            refs.update(op.get('children') or [])
    new_refs = {r for r in refs if isinstance(r, str) and NEW_REF.match(r)}
    added = {op.get('ref') for op in ops if op.get('type') in ('add', 'addtext')}
    if not new_refs <= added:
        raise EditError('an edit refers to an item that is not being added')
    refs -= new_refs
    for eid in sorted((get(e) for e in refs), key=lambda el: -el['start']):
        i = eid['open_end'] - (2 if src[eid['open_end'] - 2] == '/' else 1)
        src = f'{src[:i]} data-edit-ref="{eid["eid"]}"{src[i:]}'

    for op in ops:
        kind, ref = op.get('type'), op.get('eid')
        el = _find(src, ref)
        if kind == 'html':
            new = str(op.get('html', ''))
            if el['tag'] not in TEXT:
                raise EditError(f'<{el["tag"]}> is not editable text')
            if BAD_HTML.search(new) or len(new) > 20000:
                raise EditError(f'unsupported markup in edited <{el["tag"]}>')
            new = re.sub(r'\s(data-eid|data-edit-ref|contenteditable|spellcheck)="[^"]*"', '', new)
            src = src[:el['open_end']] + new + src[el['close_start']:]
        elif kind == 'attrs':
            attrs = op.get('attrs') or {}
            for key, val in attrs.items():
                if key not in ATTRS:
                    raise EditError(f'attribute {key} is not editable')
                if key in PATH_ATTRS:
                    _safe_path(root, str(val))
                if key in ('width', 'height') and not str(val).isdigit():
                    raise EditError(f'{key} must be a number')
            src = src[:el['start']] + _set_attrs(src[el['start']:el['open_end']], attrs) + src[el['open_end']:]
        elif kind == 'order':
            if el['tag'] not in ('ul', 'ol'):
                raise EditError('only list items can be reordered')
            kids = el['kids']
            if any(k['tag'] != 'li' for k in kids):
                raise EditError('list has children that cannot be reordered')
            want = [str(c) for c in op.get('children') or []]
            by_ref = {k['attrs'].get('data-edit-ref'): k for k in kids}
            if sorted(want) != sorted(r for r in by_ref if r) or len(want) != len(kids):
                raise EditError('reorder does not match the list')
            pieces, pos = [], el['open_end']
            for slot, r in zip(kids, want):
                k = by_ref[r]
                pieces += [src[pos:slot['start']], src[k['start']:k['close_end']]]
                pos = slot['close_end']
            pieces.append(src[pos:el['close_start']])
            src = src[:el['open_end']] + ''.join(pieces) + src[el['close_start']:]
        elif kind == 'remove':
            if el['tag'] != 'li' and el['tag'] not in TEXT:
                raise EditError('only list items and text can be removed')
            # take the item's whole line(s), so no blank line is left behind
            start = el['start']
            line_start = src.rfind('\n', 0, start)
            if line_start != -1 and not src[line_start + 1:start].strip():
                start = line_start
            src = src[:start] + src[el['close_end']:]
        elif kind == 'addtext':
            style, ref = op.get('style'), str(op.get('ref', ''))
            position = op.get('position', 'after')
            new = str(op.get('html', ''))
            if style not in TEXT_STYLES or position not in ('before', 'after', 'end') or not NEW_REF.match(ref):
                raise EditError('bad text block')
            if position == 'end' and el['tag'] not in ('ul', 'ol'):
                raise EditError('text can only go at the end of a list')
            if position != 'end' and el['tag'] not in BLOCK and el['tag'] != 'li':
                raise EditError(f'cannot add text next to <{el["tag"]}>')
            if BAD_HTML.search(new) or len(new) > 20000:
                raise EditError('unsupported markup in the new text')
            new = re.sub(r'\s(data-eid|data-edit-ref|contenteditable|spellcheck)="[^"]*"', '', new)
            markup = TEXT_STYLES[style].format(ref=f' data-edit-ref="{ref}"', html=new)
            if el['tag'] == 'li' or position == 'end':        # among list items: its own item
                markup = f'<li>{markup}</li>'
            if position == 'end':
                anchor = el['kids'][-1]['start'] if el['kids'] else el['start']
                line_start = src.rfind('\n', 0, anchor) + 1
                indent = re.match(r'[ \t]*', src[line_start:]).group(0) + ('' if el['kids'] else '  ')
                at = el['kids'][-1]['close_end'] if el['kids'] else el['open_end']
                src = src[:at] + '\n' + indent + markup + src[at:]
                continue
            line_start = src.rfind('\n', 0, el['start']) + 1
            indent = re.match(r'[ \t]*', src[line_start:]).group(0)
            if position == 'after':
                src = src[:el['close_end']] + '\n' + indent + markup + src[el['close_end']:]
            else:
                src = src[:line_start] + indent + markup + '\n' + src[line_start:]
        elif kind == 'add':
            # position 'end' of a list; 'before'/'after' a list item (joins its
            # list) or a text element (starts a new full-width stack there)
            media_kind, media = op.get('kind'), op.get('media') or {}
            position, ref = op.get('position', 'end'), str(op.get('ref', ''))
            if media_kind not in ('image', 'video') or position not in ('end', 'before', 'after'):
                raise EditError('bad add')
            if not NEW_REF.match(ref):
                raise EditError('bad add reference')
            for key in (['src'] if media_kind == 'image' else ['src', 'full', 'poster']):
                _safe_path(root, str(media.get(key, '')))
            for key in ('width', 'height'):
                if not str(media.get(key, '')).isdigit():
                    raise EditError(f'{key} must be a number')
            item = _new_item(src, media_kind, media, bool(op.get('light')), ref)
            line_of = lambda pos: src.rfind('\n', 0, pos) + 1
            indent_of = lambda pos: re.match(r'[ \t]*', src[line_of(pos):]).group(0)
            if position == 'end':
                if el['tag'] not in ('ul', 'ol'):
                    raise EditError('items can only be added to the end of a list')
                anchor = el['kids'][-1]['start'] if el['kids'] else el['start']
                indent = indent_of(anchor) + ('' if el['kids'] else '  ')
                at = el['kids'][-1]['close_end'] if el['kids'] else el['open_end']
                lines = item
            elif el['tag'] == 'li':
                indent, lines = indent_of(el['start']), item
                at = el['close_end'] if position == 'after' else None
            elif el['tag'] in TEXT:
                indent = indent_of(el['start'])
                lines = ['<ol class="shots">'] + ['  ' + l for l in item] + ['</ol>']
                at = el['close_end'] if position == 'after' else None
            else:
                raise EditError(f'cannot add next to <{el["tag"]}>')
            if at is None:                                   # before: on its own line above
                at = line_of(el['start'])
                block = ''.join(indent + line + '\n' for line in lines)
            else:
                block = ''.join('\n' + indent + line for line in lines)
            src = src[:at] + block + src[at:]
        else:
            raise EditError(f'unknown edit {kind!r}')

    src = REF.sub('', src)
    tmp = path + '.edit-tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        f.write(src)
    os.replace(tmp, path)


# ---- media replacement -------------------------------------------------

IMAGE_EXT = {'.png', '.jpg', '.jpeg', '.webp', '.gif', '.heic', '.tiff'}
VIDEO_EXT = {'.mov', '.mp4', '.m4v'}
MAX_UPLOAD = 2 * 1024 ** 3


def _slug(name):
    s = re.sub(r'[^a-z0-9]+', '-', name.lower()).strip('-')
    return s or 'media'


def _tool(name):
    found = shutil.which(name) or (f'/opt/homebrew/bin/{name}' if os.path.exists(f'/opt/homebrew/bin/{name}') else None)
    if not found:
        raise EditError(f'{name} is not installed', 500)
    return found


def _free_name(folder, base, ext, replacing):
    """base+ext in folder, unless that would clobber some other file."""
    n, cand = 1, base
    while True:
        full = os.path.join(folder, cand + ext)
        if not os.path.exists(full) or full == replacing:
            return cand
        n += 1
        cand = f'{base}-{n}'


def _dims(path):
    out = subprocess.run(['sips', '-g', 'pixelWidth', '-g', 'pixelHeight', path],
                         capture_output=True, text=True, check=True).stdout
    w = int(re.search(r'pixelWidth:\s*(\d+)', out).group(1))
    h = int(re.search(r'pixelHeight:\s*(\d+)', out).group(1))
    return w, h


def _is_light(path):
    """Mostly-light image? (gets the soft burgundy edge instead of a dark one)"""
    try:
        from PIL import Image, ImageStat
        with Image.open(path) as im:
            return ImageStat.Stat(im.convert('L').resize((64, 64))).mean[0] > 160
    except Exception:
        return False


def _encode(encoder, raw, out, width, kbps, report):
    """Run encode-video.swift, passing its progress (0..1) to report."""
    env = dict(os.environ, ENCODE_PROGRESS='1')
    proc = subprocess.Popen(['swift', encoder, raw, out, width, kbps], stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True, env=env)
    last = ''
    for line in proc.stdout:
        if line.startswith('progress '):
            try:
                report(float(line.split()[1]))
            except ValueError:
                pass
        elif line.strip():
            last = line
    err = proc.stderr.read()
    if proc.wait() != 0:
        raise subprocess.CalledProcessError(proc.returncode, 'encode-video.swift', output=last, stderr=err.encode())
    return last


def upload(root, rfile, length, kind, filename, target, adding=False, report=lambda phase, frac: None):
    if kind not in ('image', 'video'):
        raise EditError('unknown media kind')
    if not 0 < length <= MAX_UPLOAD:
        raise EditError('file too large or empty', 413)
    replacing = _safe_path(root, target)
    folder = os.path.dirname(replacing)
    if adding:
        # new files sit with their kind: clips in the project's videos/ folder, images beside it
        project = folder[:-len('/videos')] if folder.endswith(os.sep + 'videos') else folder
        folder = os.path.join(project, 'videos') if kind == 'video' else project
        os.makedirs(folder, exist_ok=True)
        replacing = None
    base, ext = os.path.splitext(os.path.basename(filename))
    ext = ext.lower()
    if ext not in (IMAGE_EXT if kind == 'image' else VIDEO_EXT):
        raise EditError(f'{ext or "that file"} is not a supported {kind}')
    base = _slug(base)
    v = int(time.time())
    rel = lambda p: os.path.relpath(p, root).replace(os.sep, '/') + f'?v={v}'

    work = tempfile.mkdtemp(prefix='edit-upload-')
    try:
        raw = os.path.join(work, 'upload' + ext)
        left = length
        with open(raw, 'wb') as f:
            while left:
                chunk = rfile.read(min(left, 1 << 20))
                if not chunk:
                    raise EditError('upload cut short')
                f.write(chunk)
                left -= len(chunk)

        if kind == 'image':
            base = _free_name(folder, base, '.webp', replacing)
            png = os.path.join(work, 'src.png')
            w, _ = _dims(raw)
            cmd = ['sips', '-s', 'format', 'png'] + (['--resampleWidth', '2000'] if w > 2000 else [])
            subprocess.run(cmd + [raw, '--out', png], capture_output=True, check=True)
            out = os.path.join(folder, base + '.webp')
            subprocess.run([_tool('cwebp'), '-quiet', '-q', '82', png, '-o', out], check=True)
            if ext == '.png':                      # keep the original (gitignored)
                shutil.copyfile(raw, os.path.join(folder, base + '.png'))
            w, h = _dims(out)
            return {'src': rel(out), 'width': w, 'height': h, 'light': _is_light(png)}

        # video: full size for the lightbox, a lighter one inline, a poster
        replacing_full = re.sub(r'-small(\.mp4)$', r'\1', replacing) if replacing else None
        base = _free_name(folder, base, '.mp4', replacing_full)
        encoder = os.path.join(root, 'tools', 'encode-video.swift')
        full = os.path.join(folder, base + '.mp4')
        small = os.path.join(folder, base + '-small.mp4')
        report('Preparing', None)
        _encode(encoder, raw, full, '1920', '3000', lambda f: report('Encoding', f * 0.5))
        summary = _encode(encoder, raw, small, '1280', '1800', lambda f: report('Encoding', 0.5 + f * 0.5))
        report('Finishing', None)
        try:
            os.remove(os.path.join(folder, base + '-small.jpg'))
        except OSError:
            pass
        if ext == '.mov':                          # keep the original (gitignored)
            shutil.copyfile(raw, os.path.join(folder, base + '.mov'))
        m = re.search(r'(\d+)x(\d+) @', summary)
        w, h = (int(m.group(1)), int(m.group(2))) if m else (1280, 810)
        poster = os.path.join(folder, base + '.jpg')
        return {'src': rel(small), 'full': rel(full), 'poster': rel(poster),
                'width': w, 'height': h, 'light': _is_light(poster)}
    except subprocess.CalledProcessError as e:
        raise EditError(f'conversion failed: {(e.stderr or b"")[-300:]!r}', 500)
    finally:
        shutil.rmtree(work, ignore_errors=True)


def config_script(data):
    return ('<script>window.__EDIT = ' + json.dumps({'hash': file_hash(data)}) + ';</script>'
            '<script src="/__edit/edit.js"></script>').encode()
