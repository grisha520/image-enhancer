// api.js — публичный API обработки изображений.
// Оборачивает Web Worker и даёт методы + событие изменения статуса.

let _seq = 0;
function genId() {
  _seq += 1;
  return 'task_' + Date.now().toString(36) + '_' + _seq;
}

class ImageEnhancerAPI extends EventTarget {
  constructor() {
    super();
    this.tasks = new Map(); // taskId -> состояние задачи
    // Запускаем воркер как ES-модуль
    this.worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => this._onWorkerMessage(e.data);
    this.worker.onerror = (e) => console.error('Ошибка воркера:', e.message);
  }

  // 1. Метод постановки задачи: получает файл, возвращает идентификатор задачи
  submitTask(file, options = {}) {
    const id = genId();
    this.tasks.set(id, {
      id, status: 'queued', progress: 0,
      resultBlob: null, resultUrl: null, params: null, error: null,
    });
    this._emit(id, 'queued', 0);
    this.worker.postMessage({ type: 'process', taskId: id, file, options });
    return id;
  }

  // 2. Метод получения статуса: по id возвращает статус и прогресс
  getStatus(taskId) {
    const t = this.tasks.get(taskId);
    if (!t) return { status: 'unknown', progress: 0 };
    return { status: t.status, progress: t.progress, params: t.params };
  }

  // 3. Метод прерывания задачи
  cancelTask(taskId) {
    const t = this.tasks.get(taskId);
    if (!t) return { success: false, reason: 'not_found' };
    if (['done', 'error', 'cancelled'].includes(t.status)) {
      return { success: false, reason: 'already_finished' };
    }
    this.worker.postMessage({ type: 'cancel', taskId });
    return { success: true };
  }

  // 4. Метод получения готового изображения
  getResult(taskId) {
    const t = this.tasks.get(taskId);
    if (!t || t.status !== 'done') return null;
    return { blob: t.resultBlob, url: t.resultUrl };
  }

  // Обработка сообщений от воркера
  _onWorkerMessage(msg) {
    const t = this.tasks.get(msg.taskId);
    if (!t) return;

    if (msg.params) t.params = msg.params;

    if (msg.type === 'progress') {
      t.status = 'processing';
      t.progress = msg.progress;
      this._emit(t.id, t.status, t.progress, t.params);
    } else if (msg.type === 'done') {
      t.status = 'done';
      t.progress = 100;
      t.resultBlob = msg.blob;
      t.resultUrl = URL.createObjectURL(msg.blob);
      this._emit(t.id, 'done', 100, t.params);
    } else if (msg.type === 'cancelled') {
      t.status = 'cancelled';
      this._emit(t.id, 'cancelled', t.progress);
    } else if (msg.type === 'error') {
      t.status = 'error';
      t.error = msg.error;
      this._emit(t.id, 'error', t.progress);
    }
  }

  // Событие изменения статуса задачи
  _emit(taskId, status, progress, params = null) {
    this.dispatchEvent(new CustomEvent('statuschange', {
      detail: { taskId, status, progress, params },
    }));
  }
}

// Единственный экземпляр на всё приложение
export const api = new ImageEnhancerAPI();