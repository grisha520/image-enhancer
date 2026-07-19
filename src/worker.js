// worker.js — фоновый поток: декодирование, ML-подбор параметров, коррекция.
// Работает отдельно от интерфейса, поэтому браузер не зависает.

// --- Загрузка модели (один раз) ---
let modelPromise = null;
function loadModel() {
  if (!modelPromise) {
    const url = new URL('../models/model.json', import.meta.url);
    modelPromise = fetch(url).then((r) => {
      if (!r.ok) throw new Error('Не удалось загрузить модель');
      return r.json();
    });
  }
  return modelPromise;
}

const cancelled = new Set();

self.onmessage = async (e) => {
  const msg = e.data;
  if (msg.type === 'cancel') { cancelled.add(msg.taskId); return; }
  if (msg.type === 'process') {
    try {
      await processTask(msg.taskId, msg.file, msg.options);
    } catch (err) {
      self.postMessage({ type: 'error', taskId: msg.taskId, error: String(err) });
    }
  }
};

function report(taskId, progress, params) {
  self.postMessage({ type: 'progress', taskId, progress, params });
}
function checkCancelled(taskId) {
  if (cancelled.has(taskId)) {
    cancelled.delete(taskId);
    self.postMessage({ type: 'cancelled', taskId });
    return true;
  }
  return false;
}

// --- Признаки: считаем на уменьшенной копии 64x64 (быстро даже для 15 Мпк) ---
function extractFeatures(bitmap) {
  const S = 64;
  const c = new OffscreenCanvas(S, S);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, S, S);
  const data = ctx.getImageData(0, 0, S, S).data;
  const n = S * S;
  const lum = new Float32Array(n);
  let sumL = 0, sumSat = 0;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = data[p] / 255, g = data[p + 1] / 255, b = data[p + 2] / 255;
    const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lum[i] = L; sumL += L;
    sumSat += Math.max(r, g, b) - Math.min(r, g, b);
  }
  const meanL = sumL / n;
  let varL = 0;
  for (let i = 0; i < n; i++) { const d = lum[i] - meanL; varL += d * d; }
  const stdL = Math.sqrt(varL / n);
  const sorted = Float32Array.from(lum).sort();
  const p05 = sorted[Math.floor(0.05 * (n - 1))];
  const p95 = sorted[Math.floor(0.95 * (n - 1))];
  const meanS = sumSat / n;
  return [meanL, stdL, p05, p95, meanS];
}

// --- Прямой проход сети: 5 -> 16 (relu) -> 3 ---
function predict(model, feats) {
  const { featMean, featStd, W1, b1, W2, b2, clip } = model;
  const x = feats.map((v, i) => (v - featMean[i]) / featStd[i]);
  const H = b1.length;
  const h = new Array(H);
  for (let i = 0; i < H; i++) {
    let s = b1[i];
    for (let j = 0; j < x.length; j++) s += W1[i][j] * x[j];
    h[i] = s > 0 ? s : 0; // ReLU
  }
  const out = new Array(3);
  for (let k = 0; k < 3; k++) {
    let s = b2[k];
    for (let i = 0; i < H; i++) s += W2[k][i] * h[i];
    out[k] = s;
  }
  const cl = (v, [lo, hi]) => Math.min(hi, Math.max(lo, v));
  return {
    brightness: +cl(out[0], clip.brightness).toFixed(3),
    contrast:   +cl(out[1], clip.contrast).toFixed(3),
    saturation: +cl(out[2], clip.saturation).toFixed(3),
  };
}

async function processTask(taskId, file, options) {
  report(taskId, 5);

  // 0. Модель
  const model = await loadModel();
  if (checkCancelled(taskId)) return;

  // 1. Декодирование
  const bitmap = await createImageBitmap(file);
  if (checkCancelled(taskId)) return;
  report(taskId, 30);

  // 2. Нейросеть подбирает параметры по статистике изображения
  const feats = extractFeatures(bitmap);
  const params = predict(model, feats);
  report(taskId, 55, params);
  if (checkCancelled(taskId)) return;

  // 3. Применение коррекции на полном разрешении (быстро, на видеокарте)
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d');
  ctx.filter =
    `brightness(${params.brightness}) contrast(${params.contrast}) saturate(${params.saturation})`;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  report(taskId, 80, params);
  if (checkCancelled(taskId)) return;

  // 4. Кодирование результата
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  report(taskId, 95, params);
  if (checkCancelled(taskId)) return;

  self.postMessage({ type: 'done', taskId, blob, params });
}