"""
Обучение нейросети, подбирающей коэффициенты коррекции изображения:
яркость, контраст, насыщенность.

Подход (самообучение без ручной разметки):
  1. генерируем множество разнообразных изображений (разная яркость/контраст/цвет);
  2. считаем 5 признаков — глобальную статистику изображения;
  3. целевые коэффициенты задаём продуманной эвристикой (мягко привести
     статистику к «хорошему» диапазону, без пере-коррекции);
  4. сеть учится воспроизводить и обобщать отображение «признаки -> коэффициенты».

В браузере на инференсе работает ТОЛЬКО сеть (прямой проход). Эвристика нужна
лишь здесь, оффлайн, чтобы создать обучающие цели.

Запуск:  python training/train.py
Результат: models/model.json  (тот самый файл, что использует приложение)

Скрипт детерминирован (seed=42): повторный запуск даёт идентичную модель.
"""
import os
import json
import numpy as np

rng = np.random.default_rng(42)

# Веса яркости (Rec.709), как в canvas-фильтрах
LR, LG, LB = 0.2126, 0.7152, 0.0722


def luma(rgb):
    return LR * rgb[..., 0] + LG * rgb[..., 1] + LB * rgb[..., 2]


def features(rgb):
    """5 признаков из изображения (значения ~0..1)."""
    L = luma(rgb)
    sat = rgb.max(axis=-1) - rgb.min(axis=-1)
    return np.array([
        L.mean(),
        L.std(),
        np.percentile(L, 5),
        np.percentile(L, 95),
        sat.mean(),
    ], dtype=np.float64)


def make_image(H=48, W=48):
    """Разнообразное изображение со случайной яркостью/контрастом/цветом."""
    base_mean = rng.uniform(0.12, 0.88)
    spread = rng.uniform(0.04, 0.34)
    gray = np.clip(rng.normal(base_mean, spread, (H, W)), 0, 1)
    color_amt = rng.uniform(0.0, 0.65)
    cast = rng.normal(0, 0.10, 3)
    rgb = gray[..., None] + color_amt * rng.normal(0, 0.15, (H, W, 3)) + cast
    return np.clip(rgb, 0, 1)


def target_params(f):
    """Эвристические целевые коэффициенты (мягкая авто-нормализация)."""
    meanL, stdL, p05, p95, meanS = f
    TARGET_L, TARGET_C, TARGET_S = 0.48, 0.20, 0.22
    b = TARGET_L / max(meanL, 0.04)
    c = TARGET_C / max(stdL, 0.03)
    s = TARGET_S / max(meanS, 0.03)
    STRENGTH = 0.60  # мягкость: тянем к 1, чтобы не пере-корректировать
    b = 1 + (b - 1) * STRENGTH
    c = 1 + (c - 1) * STRENGTH
    s = 1 + (s - 1) * STRENGTH
    b = np.clip(b, 0.70, 1.60)
    c = np.clip(c, 0.80, 1.40)
    s = np.clip(s, 0.85, 1.25)
    return np.array([b, c, s], dtype=np.float64)


# --- Датасет ---
N = 6000
X = np.zeros((N, 5))
Y = np.zeros((N, 3))
for i in range(N):
    f = features(make_image())
    X[i] = f
    Y[i] = target_params(f)

# Стандартизация входов
feat_mean = X.mean(axis=0)
feat_std = X.std(axis=0) + 1e-8
Xs = (X - feat_mean) / feat_std

# --- Крошечная MLP: 5 -> 16 (relu) -> 3 ---
H = 16
W1 = rng.normal(0, 0.5, (H, 5))
b1 = np.zeros(H)
W2 = rng.normal(0, 0.5, (3, H))
b2 = np.array([1.0, 1.0, 1.0])  # старт около «ничего не менять»


def forward(x):
    z1 = x @ W1.T + b1
    a1 = np.maximum(0, z1)
    out = a1 @ W2.T + b2
    return z1, a1, out


# --- Обучение (Adam) ---
lr = 0.01
beta1, beta2, eps = 0.9, 0.999, 1e-8
mW1, vW1 = np.zeros_like(W1), np.zeros_like(W1)
mb1, vb1 = np.zeros_like(b1), np.zeros_like(b1)
mW2, vW2 = np.zeros_like(W2), np.zeros_like(W2)
mb2, vb2 = np.zeros_like(b2), np.zeros_like(b2)

n = Xs.shape[0]
t = 0


def adam(p, g, m, v):
    m[:] = beta1 * m + (1 - beta1) * g
    v[:] = beta2 * v + (1 - beta2) * (g * g)
    mhat = m / (1 - beta1 ** t)
    vhat = v / (1 - beta2 ** t)
    p -= lr * mhat / (np.sqrt(vhat) + eps)


for epoch in range(6000):
    z1, a1, out = forward(Xs)
    diff = out - Y
    loss = np.mean(diff ** 2)

    gout = 2 * diff / n
    gW2 = gout.T @ a1
    gb2 = gout.sum(axis=0)
    ga1 = gout @ W2
    gz1 = ga1 * (z1 > 0)
    gW1 = gz1.T @ Xs
    gb1 = gz1.sum(axis=0)

    t += 1
    adam(W1, gW1, mW1, vW1)
    adam(b1, gb1, mb1, vb1)
    adam(W2, gW2, mW2, vW2)
    adam(b2, gb2, mb2, vb2)

    if epoch % 1000 == 0:
        print(f"epoch {epoch:4d}  loss {loss:.6f}")
print(f"final loss {loss:.6f}")

# --- Проверка на характерных кейсах ---
def predict_raw(f):
    x = (f - feat_mean) / feat_std
    _, _, out = forward(x[None, :])
    o = out[0]
    return np.array([
        np.clip(o[0], 0.7, 1.6),
        np.clip(o[1], 0.8, 1.4),
        np.clip(o[2], 0.85, 1.25),
    ])


print("\nПроверка (признаки -> предсказанные b, c, s):")
cases = {
    "тёмное":      np.array([0.18, 0.10, 0.03, 0.40, 0.20]),
    "яркое":       np.array([0.80, 0.10, 0.55, 0.98, 0.20]),
    "плоское":     np.array([0.50, 0.05, 0.42, 0.58, 0.20]),
    "контрастное": np.array([0.50, 0.32, 0.05, 0.95, 0.20]),
    "блёклое":     np.array([0.50, 0.18, 0.20, 0.80, 0.06]),
    "перенасыщ":   np.array([0.50, 0.18, 0.20, 0.80, 0.55]),
    "хорошее":     np.array([0.50, 0.20, 0.18, 0.82, 0.42]),
}
for name, f in cases.items():
    b, c, s = predict_raw(f)
    print(f"  {name:12s}  b={b:.3f}  c={c:.3f}  s={s:.3f}")

# --- Экспорт в компактный JSON (в models/model.json) ---
def r(a, nd=5):
    return np.round(a, nd).tolist()

model = {
    "featMean": r(feat_mean),
    "featStd": r(feat_std),
    "W1": r(W1),   # [H][5]
    "b1": r(b1),   # [H]
    "W2": r(W2),   # [3][H]
    "b2": r(b2),   # [3]
    "clip": {"brightness": [0.7, 1.6], "contrast": [0.8, 1.4], "saturation": [0.85, 1.25]},
}
out_dir = os.path.join(os.path.dirname(__file__), "..", "models")
os.makedirs(out_dir, exist_ok=True)
out_path = os.path.join(out_dir, "model.json")
with open(out_path, "w") as fp:
    json.dump(model, fp, separators=(",", ":"))
print("\nСохранено:", os.path.normpath(out_path),
      "| размер:", len(json.dumps(model, separators=(',', ':'))), "байт")
