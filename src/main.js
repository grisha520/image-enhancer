// main.js — интерфейс: загрузка, слайдер, связь с API обработки.
import { api } from './api.js';

const $ = (id) => document.getElementById(id);

const fileInput = $('fileInput');
const selectBtn = $('selectBtn');
const dropZone  = $('dropZone');
const fileInfo  = $('fileInfo');
const stage     = $('stage');
const params    = $('params');
const controls  = $('controls');
const compare   = $('compare');
const beforeImg = $('beforeImg');
const afterImg  = $('afterImg');
const beforeClip = $('beforeClip');
const handle    = $('handle');

const processBtn  = $('processBtn');
const cancelBtn   = $('cancelBtn');
const downloadBtn = $('downloadBtn');

const progressSection = $('progressSection');
const progressBar = $('progressBar');
const statusText  = $('statusText');

const valBright = $('valBright'), valContrast = $('valContrast'), valSat = $('valSat');
const barBright = $('barBright'), barContrast = $('barContrast'), barSat = $('barSat');

let currentFile = null;
let currentTaskId = null;
let resultUrl = null;
let startTime = 0;

// --- Поддержка HEIC/HEIF: конвертируем в PNG на лету ---
let heicLoading = null;
function ensureHeic() {
  if (window.heic2any) return Promise.resolve();
  if (heicLoading) return heicLoading;
  heicLoading = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js';
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Не удалось загрузить декодер HEIC'));
    document.head.appendChild(s);
  });
  return heicLoading;
}

async function normalizeFile(file) {
  const isHeic = /\.(heic|heif)$/i.test(file.name) || /image\/hei[cf]/i.test(file.type);
  if (!isHeic) return file;
  try {
    await ensureHeic();
    const out = await window.heic2any({ blob: file, toType: 'image/png' });
    const blob = Array.isArray(out) ? out[0] : out;
    return new File([blob], file.name.replace(/\.(heic|heif)$/i, '.png'), { type: 'image/png' });
  } catch (err) {
    console.warn('HEIC-конвертация не потребовалась:', err);
    return file;
  }
}

// --- выбор файла ---
selectBtn.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', (e) => {
  if (e.target.files[0]) handleFile(e.target.files[0]);
});
dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('dragover'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('dragover');
  if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]);
});

async function handleFile(rawFile) {
  let file;
  try {
    file = await normalizeFile(rawFile);
  } catch (err) {
    alert('Не удалось открыть файл: ' + err.message);
    return;
  }
  currentFile = file;
  const url = URL.createObjectURL(file);

  afterImg.onload = () => {
    const mpx = (afterImg.naturalWidth * afterImg.naturalHeight / 1_000_000).toFixed(1);
    const mb  = (file.size / 1_048_576).toFixed(2);
    fileInfo.textContent =
      `${file.name} · ${afterImg.naturalWidth}×${afterImg.naturalHeight} · ${mpx} Мпк · ${mb} МБ`;
    fileInfo.hidden = false;
    stage.hidden = false;
    params.hidden = false;
    controls.hidden = false;
    syncOverlaySize();
    setSplit(50);
  };
  afterImg.src = url;
  beforeImg.src = url;

  resetParams();
  progressSection.hidden = true;
  downloadBtn.disabled = true;
  cancelBtn.disabled = true;
  processBtn.disabled = false;
}

// --- слайдер сравнения ---
function setSplit(percent) {
  percent = Math.max(0, Math.min(100, percent));
  beforeClip.style.width = percent + '%';
  handle.style.left = percent + '%';
}
function syncOverlaySize() { beforeImg.style.width = compare.clientWidth + 'px'; }
window.addEventListener('resize', syncOverlaySize);

let dragging = false;
function moveTo(clientX) {
  const rect = compare.getBoundingClientRect();
  setSplit(((clientX - rect.left) / rect.width) * 100);
}
compare.addEventListener('pointerdown', (e) => { dragging = true; moveTo(e.clientX); });
window.addEventListener('pointermove', (e) => { if (dragging) moveTo(e.clientX); });
window.addEventListener('pointerup', () => { dragging = false; });

// --- запуск обработки ---
processBtn.addEventListener('click', () => {
  if (!currentFile) return;
  progressSection.hidden = false;
  processBtn.disabled = true;
  cancelBtn.disabled = false;
  downloadBtn.disabled = true;
  setProgress(0, 'Постановка задачи…');
  startTime = performance.now();
  currentTaskId = api.submitTask(currentFile);
});

cancelBtn.addEventListener('click', () => {
  if (currentTaskId) api.cancelTask(currentTaskId);
});

downloadBtn.addEventListener('click', () => {
  if (!resultUrl) return;
  const base = currentFile ? currentFile.name.replace(/\.[^.]+$/, '') : 'image';
  const a = document.createElement('a');
  a.href = resultUrl;
  a.download = 'enhanced_' + base + '.png';
  a.click();
});

// --- реакция на события API ---
api.addEventListener('statuschange', (e) => {
  const { taskId, status, progress, params: p } = e.detail;
  if (taskId !== currentTaskId) return;
  if (p) updateParams(p);

  if (status === 'queued') setProgress(progress, 'В очереди…');
  else if (status === 'processing') setProgress(progress, `Обработка… ${Math.round(progress)}%`);
  else if (status === 'done') {
    const secs = ((performance.now() - startTime) / 1000).toFixed(1);
    setProgress(100, `Готово за ${secs} с`);
    const r = api.getResult(taskId);
    if (r) {
      resultUrl = r.url;
      afterImg.onload = () => { syncOverlaySize(); setSplit(50); };
      afterImg.src = r.url;
      downloadBtn.disabled = false;
    }
    cancelBtn.disabled = true;
    processBtn.disabled = false;
  }
  else if (status === 'cancelled') {
    setProgress(progress, 'Отменено');
    cancelBtn.disabled = true;
    processBtn.disabled = false;
  }
  else if (status === 'error') {
    setProgress(progress, 'Ошибка обработки');
    cancelBtn.disabled = true;
    processBtn.disabled = false;
  }
});

function setProgress(percent, text) {
  progressBar.style.width = percent + '%';
  statusText.textContent = text;
}

// --- параметры, подобранные системой ---
function fmt(factor) {
  const pct = Math.round((factor - 1) * 100);
  return (pct >= 0 ? '+' : '') + pct + '%';
}
function barWidth(factor) {
  return Math.max(0, Math.min(100, (factor - 0.5) * 100)) + '%';
}
function updateParams(p) {
  valBright.textContent = fmt(p.brightness);
  valContrast.textContent = fmt(p.contrast);
  valSat.textContent = fmt(p.saturation);
  barBright.style.width = barWidth(p.brightness);
  barContrast.style.width = barWidth(p.contrast);
  barSat.style.width = barWidth(p.saturation);
}
function resetParams() {
  valBright.textContent = '—'; valContrast.textContent = '—'; valSat.textContent = '—';
  barBright.style.width = '50%'; barContrast.style.width = '50%'; barSat.style.width = '50%';
}

console.log('Интерфейс загружен');