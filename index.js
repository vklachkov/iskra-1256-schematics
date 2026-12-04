import { files } from './files.js';

const list = document.querySelector('#schematics');
const viewport = document.querySelector('#viewport');
const image = document.querySelector('#schematic');
const status = document.querySelector('#status');
const zoomIn = document.querySelector('#zoom-in');
const zoomOut = document.querySelector('#zoom-out');
const reset = document.querySelector('#reset');
const collator = new Intl.Collator('ru', { numeric: true });
const minScale = 0.25;
const maxScale = 32;

let active;
let drag;
let scale = 1;
let x = 0;
let y = 0;

function showStatus(message) {
  status.textContent = message;
  status.hidden = !message;
  image.hidden = Boolean(message);
  viewport.classList.toggle('ready', !message);
  updateControls();
}

function updateControls() {
  zoomIn.disabled = image.hidden || scale >= maxScale;
  zoomOut.disabled = image.hidden || scale <= minScale;
  reset.disabled = image.hidden;
}

function render() {
  image.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
  updateControls();
}

function fit() {
  if (image.hidden) return;
  const ratio = Math.min(
    Math.max(1, viewport.clientWidth - 24) / image.naturalWidth,
    Math.max(1, viewport.clientHeight - 24) / image.naturalHeight,
    1,
  );
  image.style.width = `${image.naturalWidth * ratio}px`;
  image.style.height = `${image.naturalHeight * ratio}px`;
}

function resetView() {
  scale = 1;
  x = y = 0;
  render();
}

function zoom(factor, anchorX = 0, anchorY = 0) {
  if (image.hidden) return;
  const next = Math.max(minScale, Math.min(maxScale, scale * factor));
  const ratio = next / scale;
  x = anchorX + (x - anchorX) * ratio;
  y = anchorY + (y - anchorY) * ratio;
  scale = next;
  render();
}

function openSchematic(button, url, name) {
  if (active === button && image.hasAttribute('src')) return;
  active?.removeAttribute('aria-current');
  active = button;
  active.setAttribute('aria-current', 'true');
  if (drag) endDrag(drag.id);
  showStatus('Загрузка схемы…');
  image.alt = name;
  image.src = url;
}

function renderSchematics() {
  for (const [title, paths] of Object.entries(files)) {
    if (!paths.length) continue;
    const section = document.createElement('section');
    const heading = document.createElement('h2');
    const items = document.createElement('ul');
    heading.textContent = title;

    for (const path of [...paths].sort(collator.compare)) {
      const parts = path.split('/');
      const name = parts.at(-1).replace(/\.[^.]+$/, '');
      const url = parts.map(encodeURIComponent).join('/');
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = name;
      button.addEventListener('click', () => openSchematic(button, url, name));
      item.append(button);
      items.append(item);
    }

    section.append(heading, items);
    list.append(section);
  }

  const first = list.querySelector('button');
  if (first) first.click();
  else showStatus('В каталоге нет схем.');
}

image.addEventListener('load', () => {
  showStatus('');
  fit();
  resetView();
});

image.addEventListener('error', () => {
  image.removeAttribute('src');
  showStatus('Не удалось открыть схему.');
});

zoomIn.addEventListener('click', () => zoom(1.25));
zoomOut.addEventListener('click', () => zoom(1 / 1.25));
reset.addEventListener('click', resetView);

viewport.addEventListener('wheel', event => {
  if (image.hidden) return;
  event.preventDefault();
  const rect = viewport.getBoundingClientRect();
  const step = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
  zoom(Math.exp(-event.deltaY * step * 0.002),
    event.clientX - rect.left - rect.width / 2,
    event.clientY - rect.top - rect.height / 2);
}, { passive: false });

viewport.addEventListener('pointerdown', event => {
  if (image.hidden || drag || event.button !== 0) return;
  event.preventDefault();
  const transform = new DOMMatrixReadOnly(getComputedStyle(image).transform);
  x = transform.e;
  y = transform.f;
  scale = transform.a;
  drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
  viewport.setPointerCapture(drag.id);
  viewport.classList.add('dragging');
  render();
});

viewport.addEventListener('pointermove', event => {
  if (drag?.id !== event.pointerId) return;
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

for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  viewport.addEventListener(type, event => endDrag(event.pointerId));
}

new ResizeObserver(fit).observe(viewport);
renderSchematics();
