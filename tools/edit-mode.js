// Edit mode for the local dev server (tools/dev-server.py injects this; the
// deployed site never loads it).
//
//   Edit     turns editing on: click any heading, paragraph or caption to
//            change its text; drag images and clips to reorder them; drop a
//            PNG/JPG or MOV/MP4 onto an image or clip to replace it.
//            Drop a file near the edge of an image or clip (a line shows
//            where) to add it there, or above/below a paragraph or heading
//            to start a new full-width block. Each grid and stack also has
//            an "add" slot at its end. The × on each
//            image or clip removes it: click it, then confirm, and Update
//            asks once more before writing any removals.
//            Hover a block on a project page and use "+ Text" to add a
//            Title, Subtitle, Bold, Paragraph or Caption below it (left
//            empty, it's dropped).
//   Update   writes the changes into index.html (only the spots that changed).
//   Discard  reloads the page and drops unsaved changes.
(() => {
  const CFG = window.__EDIT;
  if (!CFG) return;
  const STORE = 'dev-edit-mode';
  const TEXT = 'h1,h2,h3,h4,h5,p,dt,dd,figcaption,blockquote';
  const SKIP = 'dialog, nav, svg, .__edit-bar, .__edit-ui, script, style';

  const textEdits = new Map();   // eid -> element
  const attrEdits = new Map();   // eid -> {attr: value}
  const orderEdits = new Map();  // eid -> list element
  const addEdits = [];           // {eid (list), kind, media, light}
  const removeEdits = new Set(); // eid of each removed list item
  const original = new Map();    // eid -> innerHTML when editing began
  let on = false, busy = 0, reloadPending = false;

  // ---- toolbar --------------------------------------------------------
  const css = document.createElement('style');
  css.textContent = `
    .__edit-bar { position: fixed; left: 16px; bottom: 16px; z-index: 2147483000; display: flex; gap: 8px;
      align-items: center; padding: 6px; border-radius: 999px; background: #2a1421; color: #f3e9d7;
      font: 500 13px/1 Inter, system-ui, sans-serif; box-shadow: 0 6px 24px rgba(0,0,0,.25); }
    .__edit-bar button { font: inherit; border: 0; border-radius: 999px; padding: 8px 14px; cursor: pointer;
      background: rgba(243,233,215,.12); color: inherit; }
    .__edit-bar button:hover { background: rgba(243,233,215,.22); }
    .__edit-bar button[data-a="save"] { background: #f3e9d7; color: #2a1421; }
    .__edit-bar button[hidden] { display: none; }
    .__edit-bar .__edit-status { padding: 0 6px; opacity: .8; white-space: nowrap; }
    .__editing [data-eid][contenteditable] { outline: 1px dashed rgba(150,70,100,.45); outline-offset: 4px; border-radius: 2px; cursor: text; }
    .__editing [data-eid][contenteditable]:focus { outline: 2px solid rgba(150,70,100,.8); }
    .__editing li[draggable="true"] { cursor: grab; }
    .__editing li.__edit-dragging { opacity: .35; }
    .__editing .__edit-drop { outline: 3px solid #b0567a !important; outline-offset: 3px; }
    .__editing .__edit-busy { position: relative; }
    .__editing .clip { cursor: grab; }
    li.__edit-add { list-style: none; display: grid; place-items: center; min-height: 120px; padding: 16px;
      border: 1.5px dashed rgba(150,70,100,.5); border-radius: 12px; color: rgba(150,70,100,.9);
      font: 500 13px/1.3 Inter, system-ui, sans-serif; text-align: center; background: rgba(150,70,100,.04); }
    li.__edit-add.__edit-drop { background: rgba(150,70,100,.12); }
    .__editing li.__edit-removable { position: relative; }
    .__edit-remove { position: absolute; top: 10px; right: 10px; z-index: 5; width: 30px; height: 30px;
      display: grid; place-items: center; border: 0; border-radius: 999px; cursor: pointer;
      background: rgba(42,20,33,.78); color: #f3e9d7; font: 400 18px/1 system-ui, sans-serif; }
    .__edit-remove:hover { background: #8a2f52; }
    .__edit-line { position: fixed; z-index: 2147482999; background: #b0567a; border-radius: 3px; pointer-events: none;
      box-shadow: 0 0 0 3px rgba(176,86,122,.18); }
    .__edit-line[hidden] { display: none; }
    .__edit-progress { position: absolute; inset: 0; z-index: 6; display: grid; place-content: center; gap: 10px;
      padding: 16px; border-radius: 12px; background: rgba(236,226,211,.82); backdrop-filter: blur(2px);
      color: #2a1421; font: 500 13px/1.2 Inter, system-ui, sans-serif; text-align: center; }
    .__edit-progress-track { width: min(260px, 60vw); height: 6px; border-radius: 99px; background: rgba(150,70,100,.18); overflow: hidden; }
    .__edit-progress-fill { height: 100%; width: 0; border-radius: inherit; background: #8a2f52; transition: width .4s ease; }
    .__edit-indeterminate .__edit-progress-fill { width: 35% !important; animation: __edit-slide 1.1s ease-in-out infinite; }
    @keyframes __edit-slide { from { transform: translateX(-110%); } to { transform: translateX(300%); } }
    li.__edit-pending { position: relative; }
    .__edit-ui { position: fixed; z-index: 2147483001; font: 500 12px/1 Inter, system-ui, sans-serif; }
    .__edit-ui[hidden] { display: none; }
    .__edit-tools { display: flex; gap: 4px; }
    .__edit-tools button[hidden] { display: none; }
    .__edit-move, .__edit-del { border: 0; border-radius: 999px; width: 28px; height: 26px; cursor: pointer;
      background: #2a1421; color: #f3e9d7; box-shadow: 0 2px 10px rgba(0,0,0,.2); font: 500 14px/1 system-ui, sans-serif; }
    .__edit-move { cursor: grab; }
    .__edit-del.__edit-arm { width: auto; padding: 0 12px; background: #8a2f52; font: 600 12px/1 Inter, system-ui, sans-serif; }
    .__edit-plus { border: 0; border-radius: 999px; padding: 6px 10px; cursor: pointer; white-space: nowrap;
      background: #2a1421; color: #f3e9d7; box-shadow: 0 2px 10px rgba(0,0,0,.2); font: inherit; }
    .__edit-menu { position: absolute; left: 0; top: calc(100% + 6px); display: grid; min-width: 150px; padding: 6px;
      border-radius: 12px; background: #2a1421; box-shadow: 0 8px 28px rgba(0,0,0,.28); }
    .__edit-menu[hidden] { display: none; }
    .__edit-menu button { border: 0; background: none; color: #f3e9d7; text-align: left; padding: 8px 10px;
      border-radius: 8px; cursor: pointer; font: 500 13px/1.2 Inter, system-ui, sans-serif; }
    .__edit-menu button:hover, .__edit-menu button:focus-visible { background: rgba(243,233,215,.14); }
    .__edit-menu .m-title { font: 400 18px/1 "Bebas Neue", sans-serif; letter-spacing: .02em; }
    .__edit-menu .m-subtitle { font: 400 15px/1 "Bebas Neue", sans-serif; letter-spacing: .02em; }
    .__edit-menu .m-bold { font-weight: 700; }
    .__edit-menu .m-caption { font-size: 11px; opacity: .75; }
    .__edit-newtext { outline: 1px dashed rgba(150,70,100,.6); outline-offset: 4px; min-width: 8ch; }
    .__edit-newtext:empty::before { content: attr(data-placeholder); opacity: .45; pointer-events: none; }
    li.__edit-pending { list-style: none; display: grid; place-items: center; min-height: 140px; border-radius: 12px;
      border: 1.5px dashed rgba(150,70,100,.5); color: rgba(150,70,100,.9); font: 500 13px/1 Inter, system-ui, sans-serif; }
    .__edit-remove.__edit-arm { width: auto; padding: 0 14px; background: #8a2f52; font: 600 13px/1 Inter, system-ui, sans-serif; }
    .__editing li.__edit-arming > :not(.__edit-remove) { opacity: .4; outline: 2px solid #8a2f52; outline-offset: 2px; border-radius: 12px; }
  `;
  document.head.appendChild(css);
  const bar = document.createElement('div');
  bar.className = '__edit-bar';
  bar.innerHTML = '<button type="button" data-a="toggle">Edit</button>' +
    '<span class="__edit-status" aria-live="polite"></span>' +
    '<button type="button" data-a="discard" hidden>Discard</button>' +
    '<button type="button" data-a="save" hidden>Update</button>';
  document.body.appendChild(bar);
  const status = bar.querySelector('.__edit-status');
  const btn = a => bar.querySelector(`[data-a="${a}"]`);

  const dirty = () => textEdits.size + attrEdits.size + orderEdits.size + addEdits.length + removeEdits.size;
  const clearAll = () => { textEdits.clear(); attrEdits.clear(); orderEdits.clear(); addEdits.length = 0; removeEdits.clear(); };
  function refresh(msg) {
    btn('toggle').textContent = on ? 'Done' : 'Edit';
    const n = dirty();
    btn('save').hidden = btn('discard').hidden = !n;
    status.textContent = msg != null ? msg
      : busy ? 'Converting…'
      : reloadPending && !n ? 'Files changed on disk'
      : n ? `${n} change${n > 1 ? 's' : ''}` : (on ? 'Editing' : '');
  }

  // while edit mode is on, a file change shouldn't wipe unsaved edits
  window.__editHold = () => {
    if (!on && !dirty()) return location.reload();
    reloadPending = true;
    refresh();
  };

  // ---- text ------------------------------------------------------------
  const textEls = () => [...document.querySelectorAll('[data-eid]')]
    .filter(el => el.matches(TEXT) && !el.closest(SKIP) && el.textContent.trim());

  function setText(enable) {
    textEls().forEach(el => {
      if (enable) {
        if (!original.has(el.dataset.eid)) original.set(el.dataset.eid, el.innerHTML);
        el.contentEditable = 'true';
        el.spellcheck = true;
      } else {
        el.removeAttribute('contenteditable');
        el.removeAttribute('spellcheck');
      }
    });
  }
  document.addEventListener('input', e => {
    const el = e.target.closest && e.target.closest('[data-eid][contenteditable]');
    if (!el) return;
    if (el.innerHTML === original.get(el.dataset.eid)) textEdits.delete(el.dataset.eid);
    else textEdits.set(el.dataset.eid, el);
    refresh();
  });
  document.addEventListener('keydown', e => {
    if (!on || !e.target.isContentEditable) return;
    if (e.key === 'Enter') { e.preventDefault(); document.execCommand('insertLineBreak'); }
    if (e.key === 'Escape') e.target.blur();
  }, true);
  document.addEventListener('paste', e => {
    if (!on || !e.target.closest || !e.target.closest('[contenteditable]')) return;
    e.preventDefault();
    document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
  }, true);
  // in edit mode, clicks edit instead of following links or opening the lightbox
  document.addEventListener('click', e => {
    if (!on || e.target.closest('.__edit-bar, .__edit-ui')) return;
    const x = e.target.closest('.__edit-remove');
    if (x) { e.preventDefault(); e.stopPropagation(); armOrRemove(x); return; }
    disarm();
    if (e.target.closest('[contenteditable], .clip')) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  // ---- reorder ---------------------------------------------------------
  // list items that hold an image or clip, in a list whose children are all
  // list items (the grids and stacks on project pages)
  const isMediaItem = li => li.matches('li[data-eid]') && li.querySelector('img, video') &&
    !li.closest(SKIP) && [...li.parentElement.children].every(c => c.matches('li[data-eid], li.__edit-add'));

  // the × goes on the innermost items (a stack of one clip inside a row
  // would otherwise show two); removing a list's last item removes its row
  const removable = () => [...document.querySelectorAll('li[data-eid]')].filter(li =>
    isMediaItem(li) && ![...li.querySelectorAll('li[data-eid]')].some(isMediaItem));
  function setRemove(enable) {
    document.querySelectorAll('.__edit-remove').forEach(b => b.remove());
    document.querySelectorAll('.__edit-removable').forEach(li => li.classList.remove('__edit-removable'));
    if (!enable) return;
    removable().forEach(li => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = '__edit-remove';
      b.setAttribute('aria-label', 'Remove this item');
      b.textContent = '×';
      li.classList.add('__edit-removable');
      li.appendChild(b);
    });
  }
  // two steps: the first click arms the button ("Remove?"), a second click
  // within a few seconds removes; anything else (or waiting) cancels
  let armed = null, armTimer = 0;
  function disarm() {
    if (!armed) return;
    armed.classList.remove('__edit-arm');
    armed.textContent = '×';
    armed.setAttribute('aria-label', 'Remove this item');
    armed.parentElement && armed.parentElement.classList.remove('__edit-arming');
    armed = null;
    clearTimeout(armTimer);
  }
  function armOrRemove(x) {
    if (armed === x) { disarm(); removeItem(x.parentElement); return; }
    disarm();
    armed = x;
    x.classList.add('__edit-arm');
    x.textContent = 'Remove?';
    x.setAttribute('aria-label', 'Click again to remove this item');
    x.parentElement.classList.add('__edit-arming');
    armTimer = setTimeout(disarm, 4000);
  }
  document.addEventListener('keydown', e => { if (e.key === 'Escape') disarm(); });

  // the key an edit uses for an item: its data-eid, or the ref of an
  // item added this session
  const keyOf = el => el && el.__textItem && !el.dataset.eid ? (el.firstElementChild && el.firstElementChild.__added ? el.firstElementChild.__added.ref : null)
    : el && el.__added ? el.__added.ref
    : el && el.dataset && el.dataset.eid != null ? +el.dataset.eid : null;

  // adds placed next to an item that's being removed move to its neighbour
  function reanchor(li) {
    const gone = new Set([li, ...li.querySelectorAll('li')].map(keyOf).filter(k => k != null));
    const deps = addEdits.filter(a => gone.has(a.eid));
    if (!deps.length) return;
    const mine = new Set(deps);
    const sib = dir => { for (let x = li[dir]; x; x = x[dir]) if (keyOf(x) != null && !mine.has(x.__added)) return x; };
    const prev = sib('previousElementSibling'), next = sib('nextElementSibling');
    const list = li.parentElement;
    const to = li.__added ? { eid: li.__added.eid, position: li.__added.position }
      : prev ? { eid: keyOf(prev), position: 'after' }
      : next ? { eid: keyOf(next), position: 'before' }
      : list.dataset.eid ? { eid: +list.dataset.eid, position: 'end' } : null;
    deps.forEach(a => to ? Object.assign(a, to) : null);
  }

  function removeItem(li) {
    // climb out of wrappers that would be left empty
    for (;;) {
      const list = li.parentElement;
      const others = [...list.children].filter(c => c !== li && keyOf(c) != null);
      const outer = list.closest('li[data-eid]');
      if (others.length || !outer || !list.dataset.eid) break;
      li = outer;
    }
    reanchor(li);
    if (li.__added) addEdits.splice(addEdits.indexOf(li.__added), 1);
    else removeEdits.add(li.dataset.eid);
    const list = li.parentElement;
    li.remove();
    // a block started this session goes once it's empty
    if (list.__preview && ![...list.children].some(c => keyOf(c) != null)) list.remove();
    if (list.dataset.eid && orderEdits.has(list.dataset.eid)) orderEdits.set(list.dataset.eid, list);
    refresh();
  }

  // lists of images / clips get an add slot at the end
  const mediaLists = () => [...document.querySelectorAll('ul[data-eid], ol[data-eid]')].filter(list =>
    !list.closest(SKIP) && [...list.children].some(c => c.matches('li[data-eid]') && isMediaItem(c)));
  function setSlots(enable) {
    document.querySelectorAll('li.__edit-add').forEach(li => li.remove());
    if (!enable) return;
    mediaLists().forEach(list => {
      const li = document.createElement('li');
      li.className = '__edit-add';
      li.textContent = list.matches('.shot-grid, .clips--two') || getComputedStyle(list).gridTemplateColumns.split(' ').length > 1
        ? '+ Drop an image or video to add it to this grid'
        : '+ Drop an image or video to add it here';
      list.appendChild(li);
    });
  }

  function setDrag(enable) {
    document.querySelectorAll('li[data-eid]').forEach(li => {
      if (!isMediaItem(li) || li.parentElement.children.length < 2) return;
      if (enable) li.draggable = true; else li.removeAttribute('draggable');
    });
  }
  let dragged = null;
  document.addEventListener('dragstart', e => {
    if (!on) return;
    const li = e.target.closest && e.target.closest('li[draggable="true"]');
    if (!li || e.target.closest('[contenteditable]')) return;
    // the innermost draggable item under the pointer wins
    dragged = li;
    li.classList.add('__edit-dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', 'reorder');
    e.stopPropagation();
  });
  document.addEventListener('dragend', () => {
    if (dragged) dragged.classList.remove('__edit-dragging');
    dragged = null;
  });

  // ---- drop files: replace, or add where the line shows ------------------
  const hasFiles = e => [...(e.dataTransfer && e.dataTransfer.types || [])].includes('Files');
  function mediaTarget(node) {
    const zone = node.closest && node.closest('.clip, figure, .project-thumb');
    if (!zone || zone.closest(SKIP)) return null;
    const media = zone.querySelector('video[data-eid], img[data-eid]');
    return media ? { type: 'replace', zone, media } : null;
  }
  // Near an item's edge -> add beside it; over its middle -> replace it;
  // over a paragraph or heading -> a new block above or below it.
  function dropTarget(e) {
    const t = e.target;
    if (!t.closest || t.closest(SKIP)) return null;
    const slot = t.closest('li.__edit-add');
    if (slot) return { type: 'end', zone: slot, list: slot.parentElement };
    const li = t.closest('li.__edit-removable');
    if (li) {
      const r = li.getBoundingClientRect();
      const fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
      const row = [...li.parentElement.children].some(x => x !== li && x.matches('li.__edit-removable') &&
        Math.abs(x.getBoundingClientRect().top - r.top) < 4);
      const edge = row ? Math.min(fx, 1 - fx) : Math.min(fy, 1 - fy);
      const media = !li.__added && li.querySelector('video[data-eid], img[data-eid]');
      if (edge < 0.22 || !media) return { type: 'insert', li, before: row ? fx < 0.5 : fy < 0.5, row, rect: r };
      return { type: 'replace', zone: media.closest('.clip, figure') || li, media };
    }
    const text = t.closest(TEXT);
    if (text && text.dataset.eid && text.closest('.page--project') && !text.closest('li')) {
      const r = text.getBoundingClientRect();
      return { type: 'text', el: text, before: e.clientY < r.top + r.height / 2, rect: r };
    }
    return mediaTarget(t);
  }

  const line = document.createElement('div');
  line.className = '__edit-line';
  line.hidden = true;
  document.body.appendChild(line);
  function showLine(tg) {
    if (!tg || !tg.rect) { line.hidden = true; return; }
    const r = tg.rect, st = line.style;
    line.hidden = false;
    if (tg.row) {
      const x = tg.before ? r.left - 12 : r.right + 12;
      Object.assign(st, { left: x - 2 + 'px', top: r.top + 'px', width: '4px', height: r.height + 'px' });
    } else {
      const y = tg.before ? r.top - 12 : r.bottom + 12;
      Object.assign(st, { left: r.left + 'px', top: y - 2 + 'px', width: r.width + 'px', height: '4px' });
    }
  }
  let hovered = null;
  const hover = z => {
    if (hovered && hovered !== z) hovered.classList.remove('__edit-drop');
    hovered = z;
    if (z) z.classList.add('__edit-drop');
  };

  document.addEventListener('dragover', e => {
    if (!on) return;
    if (hasFiles(e)) {
      const tg = dropTarget(e);
      hover(tg && (tg.type === 'replace' || tg.type === 'end') ? tg.zone : null);
      showLine(tg && (tg.type === 'insert' || tg.type === 'text') ? tg : null);
      if (tg) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }
      return;
    }
    if (!dragged) return;
    const over = e.target.closest && e.target.closest('li[draggable="true"]');
    // keep the add slot last
    if (!over && e.target.closest && e.target.closest('li.__edit-add')) return;
    if (!over || over === dragged || over.parentElement !== dragged.parentElement) return;
    e.preventDefault();
    const r = over.getBoundingClientRect();
    // split each item diagonally, so this works for rows, columns and grids
    const before = (e.clientX - r.left) / r.width + (e.clientY - r.top) / r.height < 1;
    const ref = before ? over : over.nextElementSibling;
    if (ref !== dragged && dragged.nextElementSibling !== ref) {
      over.parentElement.insertBefore(dragged, ref);
      orderEdits.set(dragged.parentElement.dataset.eid, dragged.parentElement);
      refresh();
    }
  });
  const clearDrop = () => { hover(null); showLine(null); };
  document.addEventListener('dragleave', e => { if (!e.relatedTarget) clearDrop(); });
  document.addEventListener('dragend', clearDrop);
  document.addEventListener('drop', e => {
    if (!on) return;
    if (!hasFiles(e)) { if (dragged) e.preventDefault(); return; }
    e.preventDefault();
    const tg = dropTarget(e);
    clearDrop();
    const file = e.dataTransfer.files[0];
    if (!tg || !file) return;
    if (tg.type === 'replace') return replace(tg, file);
    if (tg.type === 'end') {
      return addAt({ eid: +tg.list.dataset.eid, position: 'end' }, file, tg.list,
        li => tg.list.insertBefore(li, tg.zone));
    }
    if (tg.type === 'insert') {
      return addAt({ eid: keyOf(tg.li), position: tg.before ? 'before' : 'after' }, file, tg.li,
        li => tg.li.parentElement.insertBefore(li, tg.before ? tg.li : tg.li.nextSibling));
    }
    // beside text: a new full-width block (previewed as its own stack)
    addAt({ eid: +tg.el.dataset.eid, position: tg.before ? 'before' : 'after' }, file, tg.el, li => {
      const ol = document.createElement('ol');
      ol.className = 'shots';
      ol.__preview = true;
      ol.appendChild(li);
      tg.el.parentElement.insertBefore(ol, tg.before ? tg.el : tg.el.nextSibling);
    });
  });
  // a file dropped anywhere else shouldn't navigate away from the page
  window.addEventListener('dragover', e => { if (on && hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', e => { if (on && hasFiles(e)) e.preventDefault(); });

  const setAttr = (el, attrs) => {
    if (!el || !el.dataset.eid) return;
    Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
    attrEdits.set(el.dataset.eid, { ...(attrEdits.get(el.dataset.eid) || {}), ...attrs });
  };

  async function replace({ zone, media }, file) {
    const isVideo = media.tagName === 'VIDEO';
    const kind = kindOf(file);
    if ((kind === 'video') !== isVideo) {
      refresh(isVideo ? 'Drop a video on a clip' : 'Drop an image on an image');
      return;
    }
    busy++;
    zone.classList.add('__edit-busy');
    refresh();
    const bar = progressIn(zone);
    bar.set('Uploading', 0);
    try {
      const out = await convert(file, kind, media.getAttribute('src'), false, bar.set);
      const button = media.closest('button.clip');
      if (isVideo) {
        setAttr(media, { src: out.src, poster: out.poster, width: out.width, height: out.height });
        media.load();
        if (button) setAttr(button, { 'data-full': out.full });
      } else {
        setAttr(media, { src: out.src, width: out.width, height: out.height });
        if (button) setAttr(button, { 'data-full': out.src });
      }
      busy--;
      refresh();
    } catch (err) {
      busy--;
      refresh('Upload failed: ' + err.message);
    } finally {
      bar.remove();
      zone.classList.remove('__edit-busy');
    }
  }

  const kindOf = file => /^video\//.test(file.type) || /\.(mov|mp4|m4v)$/i.test(file.name) ? 'video' : 'image';
  // target: the file being replaced, or (adding) any file in the folder to add to.
  // onProgress(label, fraction or null) follows the upload, then the encode.
  function convert(file, kind, target, adding, onProgress = () => {}) {
    const job = Math.random().toString(36).slice(2) + Date.now().toString(36);
    let poll = 0, uploaded = false;
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/__edit/upload');
      Object.entries({ 'Content-Type': 'application/octet-stream', 'X-Kind': kind, 'X-Filename': file.name,
        'X-Target': target, 'X-Add': adding ? '1' : '0', 'X-Job': job }).forEach(([k, v]) => xhr.setRequestHeader(k, v));
      xhr.upload.onprogress = e => { if (e.lengthComputable && !uploaded) onProgress('Uploading', e.loaded / e.total); };
      xhr.upload.onload = () => {
        uploaded = true;
        onProgress(kind === 'video' ? 'Preparing' : 'Converting', null);
        // the server reports encode progress while this request waits
        poll = setInterval(async () => {
          try {
            const r = await fetch('/__edit/progress?job=' + job);
            const p = await r.json();
            if (p.phase !== 'Waiting') onProgress(p.phase, p.frac);
          } catch (_) { /* keep waiting */ }
        }, 500);
      };
      const done = () => clearInterval(poll);
      xhr.onload = () => {
        done();
        let out = {};
        try { out = JSON.parse(xhr.responseText); } catch (_) { /* fall through */ }
        if (xhr.status >= 200 && xhr.status < 300) resolve(out);
        else reject(new Error(out.error || `server said ${xhr.status}`));
      };
      xhr.onerror = () => { done(); reject(new Error('lost connection to the dev server')); };
      xhr.send(file);
    });
  }

  // a progress bar laid over a box (the spot an add holds, or the item being replaced)
  function progressIn(box) {
    const el = document.createElement('div');
    el.className = '__edit-progress';
    el.innerHTML = '<div class="__edit-progress-label"></div><div class="__edit-progress-track"><div class="__edit-progress-fill"></div></div>';
    box.appendChild(el);
    const label = el.querySelector('.__edit-progress-label'), fill = el.querySelector('.__edit-progress-fill');
    return {
      set(text, frac) {
        const pct = frac == null ? null : Math.round(frac * 100);
        label.textContent = pct == null ? text + '…' : `${text} ${pct}%`;
        el.classList.toggle('__edit-indeterminate', pct == null);
        fill.style.width = pct == null ? '' : pct + '%';
        status.textContent = label.textContent;
      },
      remove() { el.remove(); },
    };
  }

  // a file in the right folder: same kind nearby, else anything on the page
  function nearMedia(from, kind) {
    const want = kind === 'video' ? 'video[src]' : 'img[src]';
    for (const box of [from.closest('ul, ol'), from.closest('.page, section'), document]) {
      if (!box) continue;
      const m = box.querySelector(want) || box.querySelector('img[src], video[src]');
      if (m && m.getAttribute('src').startsWith('projects/')) return m;
    }
    return null;
  }

  let seq = 0;
  async function addAt(anchor, file, from, place) {
    const kind = kindOf(file);
    const near = nearMedia(from, kind);
    if (!near) return refresh('No project folder to add to here');
    // hold the spot while it converts
    const li = document.createElement('li');
    li.className = '__edit-pending';
    li.style.aspectRatio = '16 / 10';
    place(li);
    busy++;
    refresh();
    const bar = progressIn(li);
    bar.set('Uploading', 0);
    let msg;
    try {
      const out = await convert(file, kind, near.getAttribute('src'), true, bar.set);
      bar.remove();
      li.style.aspectRatio = '';
      const name = file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ');
      const label = (kind === 'image' ? 'Expand image: ' : 'Expand clip: ') + name;
      const added = { ...anchor, kind, light: !!out.light, media: { ...out, label }, ref: 'n' + (++seq) };
      addEdits.push(added);
      li.className = '__edit-removable';
      li.innerHTML = '<figure class="shot"><button class="clip' + (out.light ? ' is-light' : '') + '" type="button">' +
        (kind === 'image'
          ? `<img src="${out.src}" alt="" width="${out.width}" height="${out.height}">`
          : `<video class="project-video" src="${out.src}" poster="${out.poster}" width="${out.width}" height="${out.height}" muted playsinline loop autoplay></video>`) +
        '</button></figure><button type="button" class="__edit-remove" aria-label="Remove this item">×</button>';
      li.__added = added;
    } catch (err) {
      const list = li.parentElement;
      li.remove();
      if (list && list.__preview && !list.children.length) list.remove();
      msg = 'Add failed: ' + err.message;
    } finally {
      busy--;
      refresh(msg);
    }
  }

  // ---- text blocks: add, move, remove --------------------------------------
  const STYLES = {
    title:     { label: 'Title',     tag: 'h3', cls: 'project-subtitle' },
    subtitle:  { label: 'Subtitle',  tag: 'h4', cls: 'project-subtitle shot-subtitle' },
    bold:      { label: 'Bold',      tag: 'p',  cls: 'project-desc is-bold' },
    paragraph: { label: 'Paragraph', tag: 'p',  cls: 'project-desc' },
    caption:   { label: 'Caption',   tag: 'p',  cls: 'project-caption' },
  };
  // the style an existing text element maps to (null: it can't be moved)
  const styleOf = el =>
    el.matches('h3.project-subtitle') ? 'title'
    : el.matches('h4.shot-subtitle') ? 'subtitle'
    : el.matches('p.project-desc.is-bold') ? 'bold'
    : el.matches('p.project-desc') ? 'paragraph'
    : el.matches('p.project-caption, figcaption') ? 'caption' : null;
  const BLOCKS = 'h1,h2,h3,h4,h5,p,blockquote,ul,ol,hr,dl,header';
  const PAGE_LEVEL = '.page--project .page-inner, .page--project .project-sub';
  const keyed = el => keyOf(el) != null;
  const inMediaList = li => li && li.parentElement && li.parentElement.matches('ul, ol') &&
    li.parentElement.closest('.page--project') && !li.closest(SKIP) &&
    [...li.parentElement.children].some(c => c.querySelector && c.querySelector('img, video'));
  const textOf = li => li && [...li.children].find(c => c.matches(TEXT) || c.classList.contains('__edit-newtext'));

  // what the hover toolbar acts on: an item in an image list (media or text),
  // or a block directly in a project page / section
  function blockAt(node) {
    const li = node.closest && node.closest('li');
    if (li && inMediaList(li) && (keyed(li) || li.__textItem)) return li;
    for (let el = node; el && el.closest; el = el.parentElement) {
      const b = el.closest(BLOCKS);
      if (!b) return null;
      if ((keyed(b) || b.__preview) && b.parentElement && b.parentElement.matches(PAGE_LEVEL)) return b;
      el = b;
    }
    return null;
  }
  // the text element a block stands for, if it's text
  const textTarget = b => b && (b.matches('li') ? textOf(b) : (b.matches(TEXT) || b.classList.contains('__edit-newtext')) ? b : null);
  const canRemoveText = t => t && !t.closest('header, .project-meta') && (t.__added || t.dataset.eid);

  const ui = document.createElement('div');
  ui.className = '__edit-ui';
  ui.hidden = true;
  ui.innerHTML = '<div class="__edit-tools">' +
    '<button type="button" class="__edit-plus" aria-haspopup="menu">+ Text</button>' +
    '<button type="button" class="__edit-move" draggable="true" aria-label="Drag to move this text" title="Drag to move">⠿</button>' +
    '<button type="button" class="__edit-del" aria-label="Remove this text" title="Remove">×</button></div>' +
    '<div class="__edit-menu" role="menu" hidden>' +
    Object.entries(STYLES).map(([k, v]) => `<button type="button" role="menuitem" data-style="${k}" class="m-${k}">${v.label}</button>`).join('') + '</div>';
  document.body.appendChild(ui);
  const menu = ui.querySelector('.__edit-menu');
  const moveBtn = ui.querySelector('.__edit-move'), delBtn = ui.querySelector('.__edit-del');
  let uiBlock = null;
  function placeUi(block) {
    if (uiBlock !== block) disarmText();
    uiBlock = block;
    const t = textTarget(block);
    moveBtn.hidden = !(t && (t.__added || styleOf(t)) && canRemoveText(t));
    delBtn.hidden = !canRemoveText(t);
    const r = block.getBoundingClientRect();
    ui.hidden = false;
    ui.style.left = Math.max(8, r.left - 8) + 'px';
    ui.style.top = Math.max(8, r.bottom - 14) + 'px';
  }
  document.addEventListener('mousemove', e => {
    if (!on || !menu.hidden || textDrag || e.target.closest('.__edit-ui')) return;
    const b = blockAt(e.target);
    if (b) placeUi(b); else if (!e.target.closest('.page--project')) ui.hidden = true;
  }, { passive: true });
  window.addEventListener('scroll', () => { if (on && menu.hidden && !textDrag) ui.hidden = true; }, { passive: true });
  ui.querySelector('.__edit-plus').addEventListener('click', () => {
    menu.hidden = !menu.hidden;
    if (!menu.hidden) menu.querySelector('button').focus();
  });
  document.addEventListener('mousedown', e => { if (!e.target.closest('.__edit-ui')) { menu.hidden = true; disarmText(); } });
  menu.addEventListener('click', e => {
    const b = e.target.closest('[data-style]');
    if (!b || !uiBlock) return;
    menu.hidden = true;
    ui.hidden = true;
    addText(uiBlock, b.dataset.style);
  });

  // put text el beside ref (an item in a list -> wrapped in its own item)
  function placeText(el, ref, before) {
    const inList = ref.matches('li');
    let node = el;
    const wrap = el.parentElement && el.parentElement.__textItem ? el.parentElement : null;
    if (inList) {
      node = wrap || Object.assign(document.createElement('li'), { __textItem: true });
      node.__textItem = true;
      if (node !== wrap) node.appendChild(el);
    } else if (wrap) {
      wrap.remove();
    }
    ref.parentElement.insertBefore(node, before ? ref : ref.nextSibling);
  }

  function addText(block, style) {
    const st = STYLES[style];
    const el = document.createElement(st.tag);
    el.className = st.cls + ' __edit-newtext';
    el.dataset.placeholder = `${st.label} (leave empty to drop it)`;
    el.contentEditable = 'true';
    el.__added = { type: 'addtext', style, ref: 'n' + (++seq), el };
    addEdits.push(el.__added);
    placeText(el, block, false);
    el.focus();
    refresh();
  }

  // an existing text element becomes a new one (removed where it was, added
  // where it now is); new ones just move
  function detachExisting(t) {
    if (t.__added) return;
    const wrapper = t.parentElement.matches('li') && textOf(t.parentElement) === t &&
      [...t.parentElement.children].length === 1 ? t.parentElement : null;
    const gone = wrapper || t;
    reanchor(gone);
    const oldKey = keyOf(gone);
    removeEdits.add(gone.dataset.eid);
    textEdits.delete(t.dataset.eid);
    const style = styleOf(t);
    t.__added = { type: 'addtext', style, ref: 'n' + (++seq), el: t };
    addEdits.filter(d => d.eid === oldKey).forEach(d => { d.eid = t.__added.ref; });
    addEdits.push(t.__added);
    t.removeAttribute('data-eid');
    t.className = STYLES[style].cls + ' __edit-newtext';
    if (wrapper) { wrapper.removeAttribute('data-eid'); wrapper.__textItem = true; }
  }

  // remove: same two-step confirm as images
  let textArmed = false, textTimer = 0;
  function disarmText() {
    textArmed = false;
    clearTimeout(textTimer);
    delBtn.textContent = '×';
    delBtn.classList.remove('__edit-arm');
  }
  delBtn.addEventListener('click', () => {
    const t = textTarget(uiBlock);
    if (!canRemoveText(t)) return;
    if (!textArmed) {
      textArmed = true;
      delBtn.textContent = 'Remove?';
      delBtn.classList.add('__edit-arm');
      textTimer = setTimeout(disarmText, 4000);
      return;
    }
    disarmText();
    ui.hidden = true;
    const wrap = t.parentElement.matches('li') && t.parentElement.children.length === 1 ? t.parentElement : null;
    const node = wrap || t;
    if (t.__added) {
      addEdits.filter(d => d.eid === t.__added.ref).forEach(d => Object.assign(d, { eid: t.__added.eid, position: t.__added.position }));
      addEdits.splice(addEdits.indexOf(t.__added), 1);
    } else {
      reanchor(node);
      removeEdits.add(node.dataset.eid);
      textEdits.delete(t.dataset.eid);
    }
    node.remove();
    refresh();
  });

  // drag the ⠿ handle: a line shows where the text will land
  let textDrag = null, textDrop = null;
  moveBtn.addEventListener('dragstart', e => {
    const t = textTarget(uiBlock);
    if (!t) return e.preventDefault();
    textDrag = t;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/x-edit-move', '1');
    try { e.dataTransfer.setDragImage(t, 10, 10); } catch (_) { /* default image */ }
    t.classList.add('__edit-dragging');
  });
  function textDropAt(e) {
    const tgt = e.target.closest ? e.target : null;
    if (!tgt || tgt.closest(SKIP)) return null;
    const b = blockAt(tgt);
    if (!b || b === textDrag || b.contains(textDrag) && !b.matches('ol, ul')) return null;
    const r = b.getBoundingClientRect();
    if (b.matches('li')) {
      const row = [...b.parentElement.children].some(x => x !== b && x.matches('li') && Math.abs(x.getBoundingClientRect().top - r.top) < 4);
      const before = row ? e.clientX < r.left + r.width / 2 : e.clientY < r.top + r.height / 2;
      return { ref: b, before, row, rect: r };
    }
    return { ref: b, before: e.clientY < r.top + r.height / 2, row: false, rect: r };
  }
  document.addEventListener('dragover', e => {
    if (!textDrag) return;
    textDrop = textDropAt(e);
    showLine(textDrop);
    if (textDrop) e.preventDefault();
  });
  document.addEventListener('drop', e => {
    if (!textDrag) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const t = textDrag, d = textDrop;
    if (d) {
      detachExisting(t);
      placeText(t, d.ref, d.before);
      refresh();
    }
  }, true);
  moveBtn.addEventListener('dragend', () => {
    if (textDrag) textDrag.classList.remove('__edit-dragging');
    textDrag = textDrop = null;
    showLine(null);
    ui.hidden = true;
  });

  // where a new or moved text block sits, worked out from the page at save
  // time: after the nearest item before it, else before the next existing one,
  // else at the end of its list
  function anchorOf(a) {
    const el = a.el;
    const node = el.parentElement && el.parentElement.__textItem ? el.parentElement : el;
    const usable = x => keyed(x) && !(x.__added && x.__added.type === 'addtext' && !x.__added.el.textContent.trim()) &&
      !(x.__textItem && textOf(x) && textOf(x).__added && !textOf(x).textContent.trim());
    const keyFor = x => x.__textItem ? keyOf(textOf(x)) : keyOf(x);
    for (let x = node.previousElementSibling; x; x = x.previousElementSibling) {
      if (x.__textItem ? textOf(x) && usable(textOf(x)) : usable(x)) return { eid: keyFor(x), position: 'after' };
    }
    for (let x = node.nextElementSibling; x; x = x.nextElementSibling) {
      if (x.dataset && x.dataset.eid) return { eid: +x.dataset.eid, position: 'before' };
    }
    const list = node.parentElement;
    if (list && list.dataset.eid) return { eid: +list.dataset.eid, position: 'end' };
    return null;
  }

  // ---- save ------------------------------------------------------------
  async function save() {
    if (busy) return refresh('Wait for the conversion to finish');
    if (removeEdits.size && !confirm(`Update will remove ${removeEdits.size} item${removeEdits.size > 1 ? 's' : ''} from the page. Continue?`)) {
      return refresh();
    }
    const ops = [];
    textEdits.forEach((el, eid) => ops.push({ type: 'html', eid: +eid, html: el.innerHTML.replace(/<br>$/, '') }));
    attrEdits.forEach((attrs, eid) => ops.push({ type: 'attrs', eid: +eid, attrs }));
    // removals before reorders, so each reorder lists what's left
    removeEdits.forEach(eid => ops.push({ type: 'remove', eid: +eid }));
    orderEdits.forEach((list, eid) => ops.push({
      type: 'order', eid: +eid, children: [...list.children].filter(c => c.dataset.eid).map(c => +c.dataset.eid),
    }));
    // new / moved text: anchor from where it sits now; empty ones are dropped
    for (const a of addEdits.filter(a => a.type === 'addtext')) {
      if (!a.el.textContent.trim()) continue;
      const anc = anchorOf(a);
      if (!anc) return refresh('Could not place a text block');
      Object.assign(a, anc);
    }
    for (const a of addEdits.filter(a => a.type === 'addtext' && !a.el.textContent.trim())) {
      addEdits.splice(addEdits.indexOf(a), 1);
      (a.el.parentElement && a.el.parentElement.__textItem ? a.el.parentElement : a.el).remove();
    }
    // an add placed beside another new item has to come after it
    const done = new Set(), pending = [...addEdits];
    while (pending.length) {
      const i = pending.findIndex(a => typeof a.eid !== 'string' || done.has(a.eid));
      const a = pending.splice(i === -1 ? 0 : i, 1)[0];
      done.add(a.ref);
      if (a.type === 'addtext') {
        ops.push({ type: 'addtext', eid: a.eid, position: a.position, style: a.style, ref: a.ref,
          html: a.el.innerHTML.replace(/<br>$/, '') });
      } else {
        const { eid, position, kind, light, media, ref } = a;
        ops.push({ type: 'add', eid, position, kind, light, media, ref });
      }
    }
    refresh('Saving…');
    try {
      const res = await fetch('/__edit/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: CFG.hash, ops }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || res.statusText);
      clearAll();
      sessionStorage.setItem(STORE, '1');
      location.reload();
    } catch (err) {
      refresh('Not saved: ' + err.message);
    }
  }

  // ---- mode ------------------------------------------------------------
  function setMode(enable) {
    on = enable;
    document.documentElement.classList.toggle('__editing', on);
    setText(on);
    setDrag(on);
    setSlots(on);
    setRemove(on);
    if (!on) { ui.hidden = true; menu.hidden = true; }
    if (on) sessionStorage.setItem(STORE, '1'); else sessionStorage.removeItem(STORE);
    if (!on && reloadPending && !dirty()) return location.reload();
    refresh();
  }
  bar.addEventListener('click', e => {
    const a = e.target.closest('button') && e.target.closest('button').dataset.a;
    if (a === 'toggle') setMode(!on);
    else if (a === 'save') save();
    else if (a === 'discard') { clearAll(); location.reload(); }
  });
  window.addEventListener('beforeunload', e => { if (dirty()) { e.preventDefault(); e.returnValue = ''; } });

  if (sessionStorage.getItem(STORE)) setMode(true); else refresh();
})();
