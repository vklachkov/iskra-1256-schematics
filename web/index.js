const list = document.querySelector('#schematics');
const searchForm = document.querySelector('#search-form');
const searchInput = document.querySelector('#search-query');
const clearSearch = document.querySelector('#clear-search');
const searchStatus = document.querySelector('#search-status');
const viewport = document.querySelector('#viewport');
const sheet = document.querySelector('#sheet');
const image = document.querySelector('#schematic');
const textLayer = document.querySelector('#text-layer');
const status = document.querySelector('#status');
const textPopup = document.querySelector('#text-popup');
const popupText = document.querySelector('#popup-text');
const componentSource = document.querySelector('#component-source');
const closePopup = document.querySelector('#close-popup');
const filenameButton = document.querySelector('#filename');
const filenamePopup = document.querySelector('#filename-popup');
const zoomIn = document.querySelector('#zoom-in');
const zoomOut = document.querySelector('#zoom-out');
const reset = document.querySelector('#reset');

const searchDelay = 180;
const minScale = 0.25;
const maxScale = 32;
const zoomStep = 1.25;
const sheetPadding = 16;
const dragThreshold = 5;
const wheelHistoryInterval = 200;
const schematicsByFilename = new Map();
const schematicsById = new Map();
const ocrBlocksByIndex = new Map();
const popupsByBlock = new WeakMap();
const defaultView = { x: 0, y: 0, scale: 1 };

let selection;
let ocrController;
let drag;
let scale = defaultView.scale;
let x = defaultView.x;
let y = defaultView.y;
let popupSource;
let lastWheelTime = -Infinity;
let searchTimer;
let searchController;
let renderedQuery = '';
let highlightedIndices = new Set();
let tableRow = [];

function positionTextPopup() {
  if (textPopup.hidden || !popupSource) return;

  const bounds = viewport.getBoundingClientRect();
  const anchor = popupSource.getBoundingClientRect();
  const width = textPopup.offsetWidth;
  const gap = 10;
  const padding = 8;
  const spaceAbove = anchor.top - bounds.top - gap - padding;
  const spaceBelow = bounds.bottom - anchor.bottom - gap - padding;
  textPopup.style.maxHeight = '';
  const above = textPopup.offsetHeight > spaceBelow && spaceAbove > spaceBelow;
  textPopup.style.maxHeight = `${Math.max(0, Math.floor(above ? spaceAbove : spaceBelow))}px`;
  const height = textPopup.offsetHeight;
  const center = (anchor.left + anchor.right) / 2 - bounds.left;
  const left = Math.max(padding, Math.min(bounds.width - width - padding, center - width / 2));
  const anchorY = above ? anchor.top - height - gap : anchor.bottom + gap;
  const top = Math.max(padding, Math.min(bounds.height - height - padding, anchorY - bounds.top));

  textPopup.style.left = `${left}px`;
  textPopup.style.top = `${top}px`;
  textPopup.style.setProperty('--arrow-x', `${Math.max(12, Math.min(width - 12, center - left))}px`);
  textPopup.classList.toggle('above', above);
}

function showText(block, keyboard = false) {
  popupSource = block;
  textPopup.hidden = false;
  const popup = popupsByBlock.get(block);
  popupText.textContent = popup?.text ?? block.getAttribute('aria-label');
  setComponentSource(popup);
  if (keyboard) textPopup.focus({ preventScroll: true });
  positionTextPopup();
}

function setComponentSource(popup) {
  const source = schematicsById.get(popup?.tableSheetId);
  componentSource.hidden = !source;
  if (!source) {
    componentSource.removeAttribute('href');
    componentSource.onclick = null;
    return;
  }

  componentSource.href = tableRowUrl(source, popup.row);
  componentSource.onclick = event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigateToTable(source, popup.row);
  };
}

function hideText(restoreFocus = false) {
  if (restoreFocus) popupSource?.focus({ preventScroll: true });
  textPopup.hidden = true;
  popupText.textContent = '';
  popupSource = null;
  setComponentSource();
}

function showFilename(open) {
  filenamePopup.hidden = !open;
  filenameButton.setAttribute('aria-expanded', String(open));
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
  centerTable();
  positionTextPopup();
}

function centerTable() {
  if (!tableRow.length || drag?.moved || sheet.hidden) return;
  const boxes = tableRow.map(index => ocrBlocksByIndex.get(String(index))).filter(Boolean);
  if (!boxes.length) return;

  const left = Math.min(...boxes.map(box => box.offsetLeft));
  const right = Math.max(...boxes.map(box => box.offsetLeft + box.offsetWidth));
  const top = Math.min(...boxes.map(box => box.offsetTop));
  const bottom = Math.max(...boxes.map(box => box.offsetTop + box.offsetHeight));
  const horizontalScale = viewport.clientWidth * 0.85 / Math.max(1, right - left);
  const verticalScale = viewport.clientHeight * 0.75 / Math.max(1, bottom - top);
  const nextScale = Math.max(minScale, Math.min(8, horizontalScale, verticalScale));
  setView({
    x: (sheet.offsetWidth - left - right) * nextScale / 2,
    y: (sheet.offsetHeight - top - bottom) * nextScale / 2,
    scale: nextScale,
  });
}

function navigateToTable(source, indices) {
  hideText();
  viewport.focus({ preventScroll: true });
  const changed = selection !== source;
  openSchematic(source);
  if (changed) setView(defaultView);
  syncSelection(changed);
  saveView(false, indices);
  centerTable();
}

function setView(view) {
  ({ x, y, scale } = view);
  render();
}

function resetView() {
  setView(defaultView);
  saveView();
}

function zoom(factor, anchorX = 0, anchorY = 0, wheelTime = -Infinity) {
  if (sheet.hidden) return;
  const next = Math.max(minScale, Math.min(maxScale, scale * factor));
  if (next === scale) return;

  hideText();
  const ratio = next / scale;
  x = anchorX + (x - anchorX) * ratio;
  y = anchorY + (y - anchorY) * ratio;
  scale = next;
  render();
  saveView(wheelTime - lastWheelTime < wheelHistoryInterval);
  lastWheelTime = wheelTime;
}

function validTextBox(box, imageWidth, imageHeight) {
  if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return false;

  const [left, top, width, height] = box;
  return left >= 0 && top >= 0 && width > 0 && height > 0 &&
    left + width <= imageWidth && top + height <= imageHeight;
}

function syncHighlights() {
  if (!ocrBlocksByIndex.size) return;
  const result = selection && list.querySelector(`button[data-schematic="${CSS.escape(selection.id)}"][data-matches]`);
  const matches = new Set(result?.dataset.matches.split(' '));
  for (const index of highlightedIndices) {
    if (!matches.has(index)) ocrBlocksByIndex.get(index)?.classList.remove('search-match');
  }
  for (const index of matches) {
    if (!highlightedIndices.has(index)) ocrBlocksByIndex.get(index)?.classList.add('search-match');
  }
  highlightedIndices = matches;
}

function renderTextLayer(blocks, popups) {
  const { naturalWidth, naturalHeight } = image;
  const fragment = document.createDocumentFragment();

  for (const [index, entry] of blocks.entries()) {
    const { box, text } = entry ?? {};
    if (typeof text !== 'string' || !text.trim() || !validTextBox(box, naturalWidth, naturalHeight)) continue;

    const [left, top, width, height] = box;
    const block = document.createElement('button');
    block.type = 'button';
    block.className = 'text-block';
    block.dataset.ocrIndex = index;
    ocrBlocksByIndex.set(block.dataset.ocrIndex, block);
    if (popups?.[index]) popupsByBlock.set(block, popups[index]);
    block.setAttribute('aria-label', text);
    block.style.left = `${left / naturalWidth * 100}%`;
    block.style.top = `${top / naturalHeight * 100}%`;
    block.style.width = `${width / naturalWidth * 100}%`;
    block.style.height = `${height / naturalHeight * 100}%`;
    block.innerHTML = '<svg aria-hidden="true"><rect width="100%" height="100%" vector-effect="non-scaling-stroke"/></svg>';
    block.addEventListener('click', event => {
      if (!event.detail) showText(block, true);
    });
    fragment.append(block);
  }

  textLayer.replaceChildren(fragment);
  syncHighlights();
}

function stopOcr() {
  ocrController?.abort();
  ocrController = null;
  tableRow = [];
  hideText();
  textLayer.replaceChildren();
  ocrBlocksByIndex.clear();
  highlightedIndices.clear();
}

async function loadOcr(id) {
  ocrController = new AbortController();
  const { signal } = ocrController;

  try {
    const response = await fetch(`ocr/${encodeURIComponent(id)}.json`, { cache: 'no-store', signal });
    if (!response.ok) return;

    const data = await response.json();
    if (signal.aborted || data?.id !== id || data.file !== schematicsById.get(id)?.path) return;

    const { blocks, imageSize, popups } = data;
    if (!Array.isArray(blocks) || imageSize?.[0] !== image.naturalWidth ||
      imageSize?.[1] !== image.naturalHeight) return;

    renderTextLayer(blocks, popups);
    centerTable();
  } catch {
    // The image remains usable without an OCR overlay.
  }
}

function tableRowUrl(source, row) {
  const url = new URL(location.href);
  url.searchParams.set('file', source.filename);
  url.searchParams.set('row', row.join(','));
  for (const param of ['x', 'y', 'zoom']) url.searchParams.delete(param);
  return url;
}

function currentViewUrl() {
  const url = new URL(location.href);
  url.searchParams.set('file', selection.filename);
  url.searchParams.delete('row');
  url.searchParams.set('x', x);
  url.searchParams.set('y', y);
  url.searchParams.set('zoom', scale);
  return url;
}

function saveView(replace = false, row = []) {
  tableRow = row;
  lastWheelTime = -Infinity;
  const url = row.length ? tableRowUrl(selection, row) : currentViewUrl();
  if (url.href === location.href) return;

  if (replace) history.replaceState(history.state, '', url);
  else history.pushState(history.state, '', url);
}

function viewNumber(params, name, fallback) {
  const value = params.get(name)?.trim();
  const number = value ? Number(value) : NaN;
  return Math.abs(number) <= Number.MAX_SAFE_INTEGER ? number : fallback;
}

function restoreView() {
  if (drag) endDrag(drag.id, false);
  hideText();
  lastWheelTime = -Infinity;
  const params = new URLSearchParams(location.search);
  const filename = params.get('file');
  const requested = schematicsByFilename.get(filename);
  const next = requested ?? schematicsByFilename.values().next().value;
  if (!next) return;

  const changed = next !== selection;
  openSchematic(next);
  const rowParam = params.get('row');
  const hasTableRow = requested && /^\d{1,5}(,\d{1,5}){0,15}$/.test(rowParam);
  tableRow = hasTableRow ? rowParam.split(',') : [];
  setView(filename !== null && !requested ? defaultView : {
    x: viewNumber(params, 'x', defaultView.x),
    y: viewNumber(params, 'y', defaultView.y),
    scale: Math.max(minScale, Math.min(maxScale, viewNumber(params, 'zoom', defaultView.scale))),
  });
  centerTable();
  syncSelection(changed);
}

function openSchematic(next) {
  if (selection === next && image.hasAttribute('src')) return;

  selection = next;
  filenameButton.textContent = next.label;
  filenamePopup.textContent = next.label;
  filenameButton.parentElement.hidden = false;
  showFilename(false);
  stopOcr();
  showStatus('Загрузка схемы…');
  image.alt = next.label;
  image.src = next.path.split('/').map(encodeURIComponent).join('/');
}

function indexSchematics({ files, pathsById }) {
  for (const id of Object.values(files).flat()) {
    if (schematicsById.has(id)) continue;
    const path = pathsById[id];
    const filename = path.split('/').at(-1);
    const entry = { id, path, filename, label: filename.replace(/\.[^.]+$/, '') };
    schematicsById.set(id, entry);
    schematicsByFilename.set(filename, entry);
  }

  if (schematicsByFilename.size) {
    restoreView();
    if (!tableRow.length) saveView(true);
  } else {
    showStatus('В каталоге нет схем.');
  }
}

let previousSchematic;

function syncSelection(scroll = false) {
  let previous = list.querySelector('#previous-schematic');
  const buttons = [...list.querySelectorAll('button[data-schematic]')]
    .filter(button => !previous?.contains(button));
  const inResults = entry => buttons.some(button => button.dataset.schematic === entry.id);

  if (selection && !inResults(selection)) previousSchematic = selection;
  if (!previousSchematic || inResults(previousSchematic)) {
    previous?.remove();
  } else {
    if (!previous) {
      previous = document.createElement('section');
      previous.id = 'previous-schematic';
      previous.innerHTML = '<h2>Ранее открытый файл</h2><ul><li><button type="button"></button></li></ul>';
      list.prepend(previous);
    }
    const button = previous.querySelector('button');
    button.dataset.schematic = previousSchematic.id;
    button.textContent = previousSchematic.label;
    buttons.unshift(button);
  }

  let active;
  for (const button of buttons) {
    if (button.dataset.schematic === selection?.id) {
      button.setAttribute('aria-current', 'true');
      active ??= button;
    } else {
      button.removeAttribute('aria-current');
    }
  }
  if (scroll) active?.scrollIntoView({ block: 'nearest' });
}

function showSearchStatus(message = '') {
  searchStatus.textContent = message;
  searchStatus.hidden = !message;
}

async function refreshResults(query) {
  const controller = new AbortController();
  searchController = controller;
  const url = new URL(location.href);
  if (query) url.searchParams.set('q', query);
  else url.searchParams.delete('q');

  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const html = await response.text();
    if (controller.signal.aborted) return;
    const page = new DOMParser().parseFromString(html, 'text/html');
    const results = page.querySelector('#schematics');
    if (!results) throw new Error('Missing search results');
    list.replaceChildren(...results.childNodes);
    renderedQuery = query;
    syncSelection();
    syncHighlights();
    list.scrollTop = 0;
    showSearchStatus();
  } catch {
    if (!controller.signal.aborted) showSearchStatus('Не удалось обновить результаты.');
  }
}

function pageQuery() {
  return new URLSearchParams(location.search).get('q')?.trim() ?? '';
}

function updateSearch({ delay = 0, save = false } = {}) {
  clearTimeout(searchTimer);
  searchController?.abort();
  clearSearch.disabled = !searchInput.value;
  if (!searchStatus.hidden) showSearchStatus();
  const query = searchInput.value.trim();
  const apply = () => {
    if (save) {
      const url = new URL(location.href);
      if (query) url.searchParams.set('q', query);
      else url.searchParams.delete('q');
      if (location.href !== url.href) history.replaceState(history.state, '', url);
    }
    if (query !== renderedQuery) refreshResults(query);
  };
  if (delay) searchTimer = setTimeout(apply, delay);
  else apply();
}

list.addEventListener('scroll', () => {
  searchForm.classList.toggle('scrolled', list.scrollTop > 0);
});

list.addEventListener('click', event => {
  const entry = schematicsById.get(event.target.closest('button[data-schematic]')?.dataset.schematic);
  if (!entry || (selection === entry && image.hasAttribute('src'))) return;
  if (drag) endDrag(drag.id);
  const changed = selection !== entry;
  openSchematic(entry);
  syncSelection();
  if (changed) resetView();
});

searchInput.addEventListener('input', event => {
  if (!event.isComposing) updateSearch({ delay: searchDelay, save: true });
});
searchForm.addEventListener('submit', event => {
  event.preventDefault();
  updateSearch({ save: true });
});
clearSearch.addEventListener('click', () => {
  searchInput.value = '';
  updateSearch({ save: true });
  searchInput.focus();
});
window.addEventListener('popstate', () => {
  restoreView();
  if (searchInput.value.trim() !== pageQuery()) {
    searchInput.value = pageQuery();
    updateSearch();
  }
});

image.addEventListener('load', () => {
  if (!selection) return;

  showStatus('');
  fit();
  loadOcr(selection.id);
});

image.addEventListener('error', () => {
  stopOcr();
  image.removeAttribute('src');
  showStatus('Не удалось открыть схему.');
});

zoomIn.addEventListener('click', () => zoom(zoomStep));
zoomOut.addEventListener('click', () => zoom(1 / zoomStep));
reset.addEventListener('click', () => {
  hideText();
  resetView();
});
closePopup.addEventListener('click', () => hideText(true));
filenameButton.addEventListener('click', () => showFilename(filenamePopup.hidden));
document.addEventListener('pointerdown', event => {
  if (!filenamePopup.hidden && !filenameButton.parentElement.contains(event.target)) showFilename(false);
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (!filenamePopup.hidden) showFilename(false);
  else if (!textPopup.hidden) hideText(textPopup.contains(document.activeElement));
});

viewport.addEventListener('wheel', event => {
  if (sheet.hidden) return;
  event.preventDefault();
  const rect = viewport.getBoundingClientRect();
  const step = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
  zoom(Math.exp(-event.deltaY * step * 0.002),
    event.clientX - rect.left - rect.width / 2,
    event.clientY - rect.top - rect.height / 2,
    event.timeStamp);
}, { passive: false });

function textBlockAt(clientX, clientY) {
  let nearestBlock;
  let nearestDistance = Infinity;
  for (const element of document.elementsFromPoint(clientX, clientY)) {
    if (!element.matches('.text-block') || !textLayer.contains(element)) continue;
    const { left, top, width, height } = element.getBoundingClientRect();
    const offsetX = (clientX - left) / width - 0.5;
    const offsetY = (clientY - top) / height - 0.5;
    const distance = Math.hypot(offsetX, offsetY);
    if (distance < nearestDistance) {
      nearestBlock = element;
      nearestDistance = distance;
    }
  }
  return nearestBlock;
}

viewport.addEventListener('pointerdown', event => {
  if (sheet.hidden || drag || event.button !== 0) return;
  event.preventDefault();
  drag = {
    id: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    block: textBlockAt(event.clientX, event.clientY),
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
    hideText();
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

function endDrag(id, save = true) {
  if (drag?.id !== id) return;
  const { moved } = drag;
  drag = null;
  viewport.classList.remove('dragging');
  if (viewport.hasPointerCapture(id)) viewport.releasePointerCapture(id);
  if (save && moved) saveView();
}

viewport.addEventListener('pointerup', event => {
  if (drag?.id !== event.pointerId) return;
  const { block, moved } = drag;
  const clicked = !moved && pointerDistance(event) < dragThreshold;
  const hit = clicked && textBlockAt(event.clientX, event.clientY);
  endDrag(event.pointerId);
  if (hit && hit === block) showText(block);
  else if (clicked) hideText();
});

for (const type of ['pointercancel', 'lostpointercapture']) {
  viewport.addEventListener(type, event => endDrag(event.pointerId));
}

new ResizeObserver(fit).observe(viewport);
renderedQuery = pageQuery();
searchInput.value = renderedQuery;
clearSearch.disabled = !renderedQuery;
try {
  const response = await fetch('catalog.json');
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  indexSchematics(await response.json());
} catch {
  showStatus('Не удалось загрузить каталог схем.');
}
