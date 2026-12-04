import { files, pathsById } from './files.js';

const list = document.querySelector('#schematics');
const viewport = document.querySelector('#viewport');
const sheet = document.querySelector('#sheet');
const image = document.querySelector('#schematic');
const textLayer = document.querySelector('#text-layer');
const status = document.querySelector('#status');
const textPopup = document.querySelector('#text-popup');
const popupText = document.querySelector('#popup-text');
const closePopup = document.querySelector('#close-popup');
const zoomIn = document.querySelector('#zoom-in');
const zoomOut = document.querySelector('#zoom-out');
const reset = document.querySelector('#reset');

const collator = new Intl.Collator('ru', { numeric: true });
const minScale = 0.25;
const maxScale = 32;
const zoomStep = 1.25;
const sheetPadding = 16;
const dragThreshold = 5;

let selection;
let ocrController;
let drag;
let scale = 1;
let x = 0;
let y = 0;
let popupSource;

function showText(block) {
  popupSource = block;
  textPopup.hidden = false;
  popupText.textContent = block.getAttribute('aria-label');
}

function hideText(restoreFocus = false) {
  if (restoreFocus) popupSource?.focus({ preventScroll: true });
  textPopup.hidden = true;
  popupText.textContent = '';
  popupSource = null;
}

function showStatus(message) {
  status.textContent = message;
  status.hidden = !message;
  sheet.hidden = Boolean(message);
  viewport.classList.toggle('ready', !message);
  updateControls();
}

function updateControls() {
  zoomIn.disabled = sheet.hidden || scale >= maxScale;
  zoomOut.disabled = sheet.hidden || scale <= minScale;
  reset.disabled = sheet.hidden;
}

function render() {
  sheet.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
  updateControls();
}

function fit() {
  if (sheet.hidden) return;

  const { naturalWidth, naturalHeight } = image;
  const ratio = Math.min(
    Math.max(1, viewport.clientWidth - sheetPadding * 2) / naturalWidth,
    Math.max(1, viewport.clientHeight - sheetPadding * 2) / naturalHeight,
    1,
  );

  sheet.style.width = `${naturalWidth * ratio}px`;
  sheet.style.height = `${naturalHeight * ratio}px`;
}

function resetView() {
  scale = 1;
  x = y = 0;
  render();
}

function zoom(factor, anchorX = 0, anchorY = 0) {
  if (sheet.hidden) return;
  const next = Math.max(minScale, Math.min(maxScale, scale * factor));
  const ratio = next / scale;
  x = anchorX + (x - anchorX) * ratio;
  y = anchorY + (y - anchorY) * ratio;
  scale = next;
  render();
}

function validTextBox(box, imageWidth, imageHeight) {
  if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return false;

  const [left, top, width, height] = box;
  return left >= 0 && top >= 0 && width > 0 && height > 0 &&
    left + width <= imageWidth && top + height <= imageHeight;
}

function renderTextLayer(blocks) {
  const { naturalWidth, naturalHeight } = image;
  const fragment = document.createDocumentFragment();

  for (const entry of blocks) {
    const { box, text } = entry ?? {};
    if (typeof text !== 'string' || !text.trim() || !validTextBox(box, naturalWidth, naturalHeight)) continue;

    const [left, top, width, height] = box;
    const block = document.createElement('button');
    block.type = 'button';
    block.className = 'text-block';
    block.setAttribute('aria-label', text);
    block.style.left = `${left / naturalWidth * 100}%`;
    block.style.top = `${top / naturalHeight * 100}%`;
    block.style.width = `${width / naturalWidth * 100}%`;
    block.style.height = `${height / naturalHeight * 100}%`;
    block.innerHTML = '<svg aria-hidden="true"><rect width="100%" height="100%" vector-effect="non-scaling-stroke"/></svg>';
    block.addEventListener('click', event => {
      if (!event.detail) showText(block);
    });
    fragment.append(block);
  }

  textLayer.replaceChildren(fragment);
}

function stopOcr() {
  ocrController?.abort();
  ocrController = null;
  hideText();
  textLayer.replaceChildren();
}

async function loadOcr(id) {
  ocrController = new AbortController();
  const { signal } = ocrController;

  try {
    const response = await fetch(`ocr/${encodeURIComponent(id)}.json`, { cache: 'no-store', signal });
    if (!response.ok) return;

    const data = await response.json();
    if (signal.aborted || data?.id !== id || data.file !== pathsById[id]) return;

    const { blocks, imageSize } = data;
    if (!Array.isArray(blocks) || imageSize?.[0] !== image.naturalWidth ||
      imageSize?.[1] !== image.naturalHeight) return;

    renderTextLayer(blocks);
  } catch {
    // The image remains usable without an OCR overlay.
  }
}

function updateFileUrl(filename) {
  const url = new URL(location.href);
  if (url.searchParams.get('file') === filename) return;

  url.searchParams.set('file', filename);
  history.replaceState(history.state, '', url);
}

function openSchematic(button, id, filename) {
  if (selection?.button === button && image.hasAttribute('src')) return;

  selection?.button.removeAttribute('aria-current');
  selection = { button, id };
  button.setAttribute('aria-current', 'true');

  if (drag) endDrag(drag.id);
  stopOcr();
  showStatus('Загрузка схемы…');
  image.alt = button.textContent;
  image.src = pathsById[id].split('/').map(encodeURIComponent).join('/');
  updateFileUrl(filename);
}

function renderSchematics() {
  const requested = new URLSearchParams(location.search).get('file');
  let selected;

  for (const [title, ids] of Object.entries(files)) {
    if (!ids.length) continue;

    const section = document.createElement('section');
    const heading = document.createElement('h2');
    const items = document.createElement('ul');
    heading.textContent = title;

    for (const id of [...ids].sort((a, b) => collator.compare(pathsById[a], pathsById[b]))) {
      const filename = pathsById[id].split('/').at(-1);
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = filename.replace(/\.[^.]+$/, '');
      button.addEventListener('click', () => openSchematic(button, id, filename));
      if (!selected && filename === requested) selected = button;
      item.append(button);
      items.append(item);
    }

    section.append(heading, items);
    list.append(section);
  }

  const initial = selected ?? list.querySelector('button');
  if (initial) initial.click();
  else showStatus('В каталоге нет схем.');
  selected?.scrollIntoView({ block: 'nearest' });
}

image.addEventListener('load', () => {
  if (!selection) return;

  showStatus('');
  fit();
  resetView();
  loadOcr(selection.id);
});

image.addEventListener('error', () => {
  stopOcr();
  image.removeAttribute('src');
  showStatus('Не удалось открыть схему.');
});

zoomIn.addEventListener('click', () => zoom(zoomStep));
zoomOut.addEventListener('click', () => zoom(1 / zoomStep));
reset.addEventListener('click', resetView);
closePopup.addEventListener('click', () => hideText(true));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !textPopup.hidden) hideText(document.activeElement === closePopup);
});

viewport.addEventListener('wheel', event => {
  if (sheet.hidden) return;
  event.preventDefault();
  const rect = viewport.getBoundingClientRect();
  const step = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
  zoom(Math.exp(-event.deltaY * step * 0.002),
    event.clientX - rect.left - rect.width / 2,
    event.clientY - rect.top - rect.height / 2);
}, { passive: false });

viewport.addEventListener('pointerdown', event => {
  if (sheet.hidden || drag || event.button !== 0) return;
  event.preventDefault();
  drag = {
    id: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    block: event.target.closest('.text-block'),
    moved: false,
  };
  viewport.setPointerCapture(drag.id);
});

function pointerDistance(event) {
  return Math.hypot(event.clientX - drag.x, event.clientY - drag.y);
}

viewport.addEventListener('pointermove', event => {
  if (drag?.id !== event.pointerId) return;
  if (!drag.moved) {
    if (pointerDistance(event) < dragThreshold) return;
    const transform = new DOMMatrixReadOnly(getComputedStyle(sheet).transform);
    x = transform.e;
    y = transform.f;
    scale = transform.a;
    drag.moved = true;
    viewport.classList.add('dragging');
  }
  x += event.clientX - drag.x;
  y += event.clientY - drag.y;
  drag.x = event.clientX;
  drag.y = event.clientY;
  render();
});

function endDrag(id) {
  if (drag?.id !== id) return;
  drag = null;
  viewport.classList.remove('dragging');
  if (viewport.hasPointerCapture(id)) viewport.releasePointerCapture(id);
}

viewport.addEventListener('pointerup', event => {
  if (drag?.id !== event.pointerId) return;
  const { block, moved } = drag;
  const clicked = !moved && pointerDistance(event) < dragThreshold;
  const hit = clicked && document.elementFromPoint(event.clientX, event.clientY);
  endDrag(event.pointerId);
  if (hit && hit === block) showText(block);
  else if (clicked) hideText();
});

for (const type of ['pointercancel', 'lostpointercapture']) {
  viewport.addEventListener(type, event => endDrag(event.pointerId));
}

new ResizeObserver(fit).observe(viewport);
renderSchematics();
