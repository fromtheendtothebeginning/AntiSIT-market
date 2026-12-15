// 扫描件：市场 Cordis 拓展。拍照 / 相册选图 → 自动找纸张四角 → 透视校正 → 滤镜 →
// 旋转 → 多页导出 PDF 或 JPG。
//
// 1.4.0 起：取景实时切边的识别算法搬回拓展——宿主只经 `scan({stream})` 推送摆正后的
// 灰度 JPEG 预览帧（事件 `camera.frame`），本拓展在 JS 里检测纸张四边形（双起点凸包 +
// 迭代直线拟合 + 梯度峰亚像素吸附 + 亮度轮廓候选 + 时序稳定）并经 `camera.setGuide` 画回
// 取景叠层。老宿主没有 setGuide 时不请求串流，自动沿用宿主自己的实现或纯手动取景。
//
// 1.3.0 起界面与滤镜体系仿照 CamScanner（扫描全能王）Windows 版 2.1.2 重写：
// 编辑器底部工具条分「裁剪 / 滤镜 / 旋转 / 页面」，裁剪显示原图 + 四角手柄与
// 「自动切边 / 全图 / 用取景框」，滤镜是横向缩略条（原图 / 增强并锐化 / 智能高清 /
// 增亮 / 去阴影 / 黑白 / 省墨 / 灰度 / 去彩笔）并支持「应用到所有页」，页面面板可
// 上下移动 / 旋转 / 删除 / 切换页面。仅参考了它的功能划分与文案命名，算法与代码全部
// 为本项目原创实现。
//
// 1.2.0 起：取景页自由拖出来的四角（宿主 ctx.camera.scan 返回的 quad）当先验，
// 按「四边各外扩 6%」裁块检测，并用四边形 IoU 判断检测是否跑偏；检测本身走
// 1600 + 800 双尺度交叉验证，两档 IoU 达标就按 0.7/0.3 混一次角点。
//
// 文件分两半：上半是纯函数（只吃 {data,width,height} 普通对象，不碰 window / document），
// 供 Node 冒烟测试直接 import；下半是 Cordis 插件与界面，只在 apply 之后才碰 DOM。
//
// 能力边界（界面文案同样据实写）：彩色笔迹与水印按颜色去除；黑、灰笔迹与灰度水印无法
// 与印刷体区分。「智能高清」没有云端模型，是去阴影 + 提亮 + 增强 + 锐化的本地合成档。

// 处理与导出的长边上限：手机内存与 8MB 单文件上限都靠它兜住。
const MAX_SIDE = 1600;
// 预览长边：改参数要能立刻看到结果，所以预览一律降采样。
const PREVIEW_SIDE = 880;
// 拖动四角时的预览长边：跟手优先。
const PREVIEW_FAST = 460;
// 取景框先验：检测结果与框的 IoU 低于它就不采信（说明检测跑到别的边缘上了）。
const PRIOR_IOU = 0.55;
// 取景框各边外扩比例：给纸角留一点余量。
const PRIOR_EXPAND = 0.06;
// 先验四边形的最小面积（占整幅比例）：比这更小说明框出来的不是一张纸，按没有先验处理。
const PRIOR_MIN_AREA = 0.01;
// 双尺度检测：主检测用 MAX_SIDE（1600），副检测固定 800，只做交叉验证。
const CROSS_SIDE = 800;
// 两档结果的 IoU 高于它才算「看到同一块纸边」，才把角点混到一起。
const CROSS_MERGE_IOU = 0.85;
// 混角点时高分那档的权重：另一档只负责把角点拉稳，不改变归属。
const CROSS_MERGE_WEIGHT = 0.7;
// 参数改动的合并窗口（ms）：连续点滤镜 / 拖开关时只在停下来后重算一次。
const PREVIEW_DEBOUNCE = 120;
// 宿主 files.save 的单文件上限（packages/plugin_ext/lib/ext_files.dart）。
const MAX_FILE_BYTES = 8 * 1024 * 1024;
// A4（pt，72dpi）。0 页边距：图按等比铺满内容框。
const A4_W = 595.28;
const A4_H = 841.89;
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const FILTERS = [
  { value: 'none', label: '原图' },
  { value: 'enhance', label: '增强并锐化' },
  { value: 'hd', label: '智能高清' },
  { value: 'brighten', label: '增亮' },
  { value: 'shadow', label: '去阴影' },
  { value: 'bw', label: '黑白' },
  { value: 'saveink', label: '省墨' },
  { value: 'gray', label: '灰度' },
  { value: 'ink', label: '去彩笔' },
];
// ==================== 纯函数：基础 ====================

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function makeImage(width, height) {
  return { data: new Uint8ClampedArray(width * height * 4), width: width, height: height };
}

function copyImage(img) {
  const out = makeImage(img.width, img.height);
  out.data.set(img.data);
  return out;
}

function grayImage(img) {
  const d = img.data;
  const n = img.width * img.height;
  const out = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    out[i] = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
  }
  return out;
}

function sobelMagnitude(gray, width, height) {
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const ym = y > 0 ? -width : 0;
    const yp = y < height - 1 ? width : 0;
    for (let x = 0; x < width; x++) {
      const xm = x > 0 ? -1 : 0;
      const xp = x < width - 1 ? 1 : 0;
      const i = y * width + x;
      const tl = gray[i + ym + xm];
      const tc = gray[i + ym];
      const tr = gray[i + ym + xp];
      const ml = gray[i + xm];
      const mr = gray[i + xp];
      const bl = gray[i + yp + xm];
      const bc = gray[i + yp];
      const br = gray[i + yp + xp];
      const gx = tr + 2 * mr + br - (tl + 2 * ml + bl);
      const gy = bl + 2 * bc + br - (tl + 2 * tc + tr);
      out[i] = Math.sqrt(gx * gx + gy * gy);
    }
  }
  return out;
}

// 大津阈值：对任意 0..255 的数组求前景 / 背景分界。
function otsuThreshold(values) {
  const hist = new Float64Array(256);
  let total = 0;
  for (let i = 0; i < values.length; i++) {
    hist[clamp(Math.round(values[i]), 0, 255)] += 1;
    total += 1;
  }
  if (!total) return 128;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 128;
  let bestVar = -1;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > bestVar) {
      bestVar = between;
      best = t;
    }
  }
  return best;
}

// 直方图求分位 / 中位数：比排序上百万个浮点快得多。
function percentile(values, ratio) {
  const hist = new Float64Array(256);
  for (let i = 0; i < values.length; i++) hist[clamp(Math.round(values[i]), 0, 255)] += 1;
  const target = Math.max(1, Math.round(values.length * clamp(ratio, 0, 1)));
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= target) return i;
  }
  return 255;
}

function medianValue(values) {
  return percentile(values, 0.5);
}

// 浮点数组的高分位（Sobel 幅值能到 1442，不能用 0..255 的直方图，会被截断）。
function percentileFloat(values, ratio) {
  let max = 0;
  for (let i = 0; i < values.length; i++) if (values[i] > max) max = values[i];
  if (!(max > 0)) return 0;
  const bins = 512;
  const scale = (bins - 1) / max;
  const hist = new Float64Array(bins);
  for (let i = 0; i < values.length; i++) {
    const b = Math.round(values[i] * scale);
    hist[b < 0 ? 0 : b >= bins ? bins - 1 : b] += 1;
  }
  const target = Math.max(1, Math.round(values.length * clamp(ratio, 0, 1)));
  let acc = 0;
  for (let i = 0; i < bins; i++) {
    acc += hist[i];
    if (acc >= target) return (i + 0.5) / scale;
  }
  return max;
}

// 积分图盒式模糊：窗口再大也是 O(w*h)，去阴影的照明估计用它。
function boxBlurIntegral(src, width, height, radius) {
  const r = Math.max(0, Math.round(radius));
  if (r < 1 || width < 2 || height < 2) return Float32Array.from(src);
  const iw = width + 1;
  const sum = new Float64Array(iw * (height + 1));
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    for (let x = 0; x < width; x++) {
      rowSum += src[y * width + x];
      sum[(y + 1) * iw + (x + 1)] = sum[y * iw + (x + 1)] + rowSum;
    }
  }
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(height - 1, y + r);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(width - 1, x + r);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const a = (y1 + 1) * iw + (x1 + 1);
      const b = y0 * iw + (x1 + 1);
      const c = (y1 + 1) * iw + x0;
      const e = y0 * iw + x0;
      out[y * width + x] = (sum[a] - sum[b] - sum[c] + sum[e]) / area;
    }
  }
  return out;
}

// 双线性采样一张小网格（照明图 / 缩略图都按它放大回原尺寸）。
function bilinearGrid(grid, gw, gh, x, y) {
  const fx = clamp(x, 0, gw - 1);
  const fy = clamp(y, 0, gh - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(x0 + 1, gw - 1);
  const y1 = Math.min(y0 + 1, gh - 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const top = grid[y0 * gw + x0] * (1 - tx) + grid[y0 * gw + x1] * tx;
  const bottom = grid[y1 * gw + x0] * (1 - tx) + grid[y1 * gw + x1] * tx;
  return top * (1 - ty) + bottom * ty;
}

// 区域平均降采样：只取点会有锯齿，边缘检测会被锯齿骗到。
function downscaleImage(img, maxSide) {
  const w = img.width;
  const h = img.height;
  const limit = Math.max(1, Math.round(maxSide || Math.max(w, h)));
  if (Math.max(w, h) <= limit) {
    if (img.data instanceof Uint8ClampedArray) return { data: img.data, width: w, height: h, shared: true };
    const copy = makeImage(w, h);
    copy.data.set(img.data);
    return copy;
  }
  const scale = limit / Math.max(w, h);
  const outW = Math.max(1, Math.round(w * scale));
  const outH = Math.max(1, Math.round(h * scale));
  const out = makeImage(outW, outH);
  const sx = w / outW;
  const sy = h / outH;
  const d = img.data;
  const o = out.data;
  for (let y = 0; y < outH; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.min(h, Math.floor((y + 1) * sy)));
    for (let x = 0; x < outW; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.min(w, Math.floor((x + 1) * sx)));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let yy = y0; yy < y1; yy++) {
        const row = yy * w;
        for (let xx = x0; xx < x1; xx++) {
          const p = (row + xx) * 4;
          r += d[p];
          g += d[p + 1];
          b += d[p + 2];
          n += 1;
        }
      }
      const q = (y * outW + x) * 4;
      if (n) {
        o[q] = r / n;
        o[q + 1] = g / n;
        o[q + 2] = b / n;
      }
      o[q + 3] = 255;
    }
  }
  return out;
}

// ==================== 纯函数：几何 / 透视 ====================

// 四点按顺时针排成 左上 → 右上 → 右下 → 左下（屏幕坐标 y 向下）。
function orderQuad(points) {
  if (!points || points.length !== 4) return null;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < 4; i++) {
    cx += points[i][0];
    cy += points[i][1];
  }
  cx /= 4;
  cy /= 4;
  const sorted = points.slice().sort(function (a, b) {
    return Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx);
  });
  let start = 0;
  for (let i = 1; i < 4; i++) {
    if (sorted[i][0] + sorted[i][1] < sorted[start][0] + sorted[start][1]) start = i;
  }
  const out = [];
  for (let i = 0; i < 4; i++) out.push(sorted[(start + i) % 4].slice());
  return out;
}

function quadArea(quad) {
  if (!quad || quad.length !== 4) return 0;
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(sum) / 2;
}

function pointDist(a, b) {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  return Math.sqrt(dx * dx + dy * dy);
}

function quadMinSide(quad) {
  let min = Infinity;
  for (let i = 0; i < 4; i++) {
    const d = pointDist(quad[i], quad[(i + 1) % 4]);
    if (d < min) min = d;
  }
  return min;
}

// 凹四边形不可能是纸：四个叉积必须同号。
function isConvexQuad(quad) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const c = quad[(i + 2) % 4];
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(cross) < 1e-9) return false;
    const s = cross > 0 ? 1 : -1;
    if (!sign) sign = s;
    else if (s !== sign) return false;
  }
  return sign !== 0;
}

// 近共线 / 太扁的四边形：角点定位已经不可信，交给用户手动拖。
function quadIsDegenerate(quad) {
  if (!isConvexQuad(quad)) return true;
  const ref = quadMinSide(quad) * quadMinSide(quad);
  if (!(ref > 0)) return true;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const c = quad[(i + 2) % 4];
    const cross = Math.abs((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]));
    if (cross < ref * 0.06) return true;
  }
  return false;
}

// 四角统一用 0..1 归一化坐标存：预览 / 导出 / 拖动都按同一份值缩放。
function fullFrameQuad() {
  return [[0, 0], [1, 0], [1, 1], [0, 1]];
}

function quadToPixels(quad, width, height) {
  const q = quad && quad.length === 4 ? quad : fullFrameQuad();
  return q.map(function (p) {
    return [clamp(p[0], 0, 1) * width, clamp(p[1], 0, 1) * height];
  });
}

// 输出尺寸取对边长度的平均（上+下)/2、(左+右)/2：斜拍时不把字压扁。
function quadOutputSize(quad) {
  const q = orderQuad(quad) || fullFrameQuad();
  const width = (pointDist(q[0], q[1]) + pointDist(q[3], q[2])) / 2;
  const height = (pointDist(q[0], q[3]) + pointDist(q[1], q[2])) / 2;
  return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
}

// 解 8 个未知数（h33 = 1）。这里直接解 dst→src（逆映射），避免再求逆矩阵。
// 奇异（退化四边形）返回 null，调用方退回等比缩放。
function solveHomography(src, dst) {
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const x = src[i][0];
    const y = src[i][1];
    const u = dst[i][0];
    const v = dst[i][1];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  const n = 8;
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(A[r][col]) > Math.abs(A[pivot][col])) pivot = r;
    }
    if (Math.abs(A[pivot][col]) < 1e-9) return null;
    if (pivot !== col) {
      const rt = A[pivot];
      A[pivot] = A[col];
      A[col] = rt;
      const bt = b[pivot];
      b[pivot] = b[col];
      b[col] = bt;
    }
    const pv = A[col][col];
    for (let c = col; c < n; c++) A[col][c] /= pv;
    b[col] /= pv;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = A[r][col];
      if (!f) continue;
      for (let c = col; c < n; c++) A[r][c] -= f * A[col][c];
      b[r] -= f * b[col];
    }
  }
  return Float64Array.from([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], 1]);
}

// 单应变换 + 双线性采样。quad 是**源图里的像素坐标**，结果铺满 outW×outH。
function warpPerspective(img, quad, outW, outH) {
  const w = img.width;
  const h = img.height;
  const ow = Math.max(1, Math.round(outW || w));
  const oh = Math.max(1, Math.round(outH || h));
  const out = makeImage(ow, oh);
  const corners = quad && quad.length === 4
    ? orderQuad(quad)
    : [[0, 0], [w - 1, 0], [w - 1, h - 1], [0, h - 1]];
  const H = solveHomography([[0, 0], [ow, 0], [ow, oh], [0, oh]], corners);
  const d = img.data;
  const o = out.data;
  const ratioX = w / ow;
  const ratioY = h / oh;
  for (let y = 0; y < oh; y++) {
    const v = y + 0.5;
    for (let x = 0; x < ow; x++) {
      const u = x + 0.5;
      let sx;
      let sy;
      if (H) {
        const den = H[6] * u + H[7] * v + H[8];
        sx = (H[0] * u + H[1] * v + H[2]) / (den || 1);
        sy = (H[3] * u + H[4] * v + H[5]) / (den || 1);
      } else {
        sx = u * ratioX;
        sy = v * ratioY;
      }
      const fx = clamp(sx - 0.5, 0, w - 1);
      const fy = clamp(sy - 0.5, 0, h - 1);
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const x1 = Math.min(x0 + 1, w - 1);
      const y1 = Math.min(y0 + 1, h - 1);
      const tx = fx - x0;
      const ty = fy - y0;
      const p00 = (y0 * w + x0) * 4;
      const p10 = (y0 * w + x1) * 4;
      const p01 = (y1 * w + x0) * 4;
      const p11 = (y1 * w + x1) * 4;
      const q = (y * ow + x) * 4;
      for (let c = 0; c < 3; c++) {
        const top = d[p00 + c] * (1 - tx) + d[p10 + c] * tx;
        const bottom = d[p01 + c] * (1 - tx) + d[p11 + c] * tx;
        o[q + c] = top * (1 - ty) + bottom * ty;
      }
      o[q + 3] = 255;
    }
  }
  return out;
}

// 3x3 最大滤波（可分离）：把 Sobel 出来的细边缘连成片，断口才不会被当成噪声扔掉。
function dilateMask(mask, width, height, times) {
  let cur = mask;
  const passes = Math.max(0, Math.round(times || 0));
  for (let t = 0; t < passes; t++) {
    const tmp = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        let v = cur[row + x];
        if (!v && x > 0 && cur[row + x - 1]) v = 1;
        if (!v && x < width - 1 && cur[row + x + 1]) v = 1;
        tmp[row + x] = v;
      }
    }
    const out = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      const row = y * width;
      const up = y > 0 ? row - width : -1;
      const down = y < height - 1 ? row + width : -1;
      for (let x = 0; x < width; x++) {
        let v = tmp[row + x];
        if (!v && up >= 0 && tmp[up + x]) v = 1;
        if (!v && down >= 0 && tmp[down + x]) v = 1;
        out[row + x] = v;
      }
    }
    cur = out;
  }
  return cur;
}

// 4 连通域标记：给出每块的像素数与包围盒，由调用方挑选。
// 挑「包围盒最大」而不是「像素最多」：纸张边缘是一圈细线，像素数可能比正文块还少，
// 但它的包围盒几乎就是整张纸——正文块再密也只是纸中间的一小块。
function labelComponents(mask, width, height) {
  const labels = new Int32Array(width * height);
  const stack = new Int32Array(width * height);
  const items = [];
  let label = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || labels[i]) continue;
    label += 1;
    let sp = 0;
    stack[sp++] = i;
    labels[i] = label;
    let area = 0;
    let x0 = width;
    let y0 = height;
    let x1 = -1;
    let y1 = -1;
    while (sp > 0) {
      const cur = stack[--sp];
      area += 1;
      const x = cur % width;
      const y = (cur - x) / width;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (x > 0) {
        const n = cur - 1;
        if (mask[n] && !labels[n]) { labels[n] = label; stack[sp++] = n; }
      }
      if (x < width - 1) {
        const n = cur + 1;
        if (mask[n] && !labels[n]) { labels[n] = label; stack[sp++] = n; }
      }
      if (y > 0) {
        const n = cur - width;
        if (mask[n] && !labels[n]) { labels[n] = label; stack[sp++] = n; }
      }
      if (y < height - 1) {
        const n = cur + width;
        if (mask[n] && !labels[n]) { labels[n] = label; stack[sp++] = n; }
      }
    }
    items.push({ label: label, area: area, x0: x0, y0: y0, x1: x1, y1: y1 });
  }
  return { labels: labels, items: items };
}


// 连通域轮廓点：邻域里有一个背景就算边界，凸包只吃这些点就够了。
function componentBoundary(mask, width, height) {
  const pts = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      const left = x > 0 ? mask[y * width + x - 1] : 0;
      const right = x < width - 1 ? mask[y * width + x + 1] : 0;
      const up = y > 0 ? mask[(y - 1) * width + x] : 0;
      const down = y < height - 1 ? mask[(y + 1) * width + x] : 0;
      if (!left || !right || !up || !down) pts.push([x, y]);
    }
  }
  return pts;
}

// 凸包（Andrew monotone chain）。
function convexHull(points) {
  if (!points || points.length < 3) return (points || []).slice();
  const pts = points.slice().sort(function (a, b) {
    return a[0] - b[0] || a[1] - b[1];
  });
  function cross(o, a, b) {
    return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  }
  const lower = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function pointSegmentDistance(p, a, b) {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const len2 = vx * vx + vy * vy;
  if (!len2) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = clamp(((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / len2, 0, 1);
  return Math.hypot(p[0] - (a[0] + t * vx), p[1] - (a[1] + t * vy));
}

// 总体最小二乘直线拟合：返回点法式 n·p = c。
function fitLineNormal(points) {
  const n = points.length;
  if (n < 6) return null;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += points[i][0];
    my += points[i][1];
  }
  mx /= n;
  my /= n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = points[i][0] - mx;
    const dy = points[i][1] - my;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  if (sxx + syy < 1e-6) return null;
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const nx = -Math.sin(theta);
  const ny = Math.cos(theta);
  return { nx: nx, ny: ny, c: nx * mx + ny * my };
}

function intersectLines(l1, l2) {
  const det = l1.nx * l2.ny - l1.ny * l2.nx;
  if (Math.abs(det) < 1e-6) return null;
  return [
    (l1.c * l2.ny - l1.ny * l2.c) / det,
    (l1.nx * l2.c - l1.c * l2.nx) / det,
  ];
}

// 纸角常被阴影 / 反光糊掉（那一段边缘点根本不存在），极值点会往内缩；
// 但四条边上的点是完整的，所以按「离哪条边最近」分组拟合四条直线，再两两求交把角找回来。
// 拟合失败（点数不够 / 平行 / 结果不合法）返回 null，交给调用方用极值点。
function fitQuadFromLines(points, quad, bandScale) {
  // 按「到四条边所在直线的距离」分组（允许投影略超出端点）：纸角被阴影吃掉时初始角点
  // 会落在边上，线段距离会被端点截断凑不够点；放宽 band（第一轮 0.07，第二轮 0.025）
  // 能把四条边拉回真实位置，再由直线求交把角找回来。
  const scale = bandScale == null ? 0.025 : bandScale;
  const band = Math.max(4, quadMinSide(quad) * scale);
  const band2 = band * band;
  const groups = [[], [], [], []];
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    let best = -1;
    let bestDist = Infinity;
    for (let s = 0; s < 4; s++) {
      const a = quad[s];
      const b = quad[(s + 1) % 4];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len2 = dx * dx + dy * dy;
      if (len2 < 1e-6) continue;
      const vx = pt[0] - a[0];
      const vy = pt[1] - a[1];
      const t = (vx * dx + vy * dy) / len2;
      if (t < -0.15 || t > 1.15) continue;
      const cross = dx * vy - dy * vx;
      const d2 = (cross * cross) / len2;
      if (d2 < bestDist) {
        bestDist = d2;
        best = s;
      }
    }
    if (best >= 0 && bestDist <= band2) groups[best].push(pt);
  }
  const lines = [];
  for (let s = 0; s < 4; s++) {
    const line = fitLineNormal(groups[s]);
    if (!line) return null;
    lines.push(line);
  }
  const corners = [];
  for (let i = 0; i < 4; i++) {
    const pt = intersectLines(lines[(i + 3) % 4], lines[i]);
    if (!pt) return null;
    corners.push(pt);
  }
  const ordered = orderQuad(corners);
  if (!ordered || !isConvexQuad(ordered)) return null;
  if (quadMinSide(ordered) < quadMinSide(quad) * 0.6) return null;
  return ordered;
}
// 面积最大化微调：极值点常落在纸张边缘的某一段上，往邻域里找一个让四边形面积更大的点，
// 两轮就基本贴到真正的角上（约束：必须仍然是凸四边形）。
function refineQuad(quad, points, radius, rounds) {
  let cur = quad.map(function (p) { return p.slice(); });
  const total = Math.max(1, Math.round(rounds || 1));
  for (let round = 0; round < total; round++) {
    let improved = false;
    for (let c = 0; c < 4; c++) {
      const base = cur[c];
      let bestPoint = base;
      let bestArea = quadArea(cur);
      for (let i = 0; i < points.length; i++) {
        const p = points[i];
        if (Math.abs(p[0] - base[0]) > radius) continue;
        if (Math.abs(p[1] - base[1]) > radius) continue;
        const trial = [cur[0], cur[1], cur[2], cur[3]];
        trial[c] = p;
        if (!isConvexQuad(trial)) continue;
        const area = quadArea(trial);
        if (area > bestArea + 1e-6) {
          bestArea = area;
          bestPoint = p;
        }
      }
      if (bestPoint !== base) {
        cur[c] = bestPoint;
        improved = true;
      }
    }
    if (!improved) break;
  }
  return cur;
}

// ---------- 取景框先验（归一化四边形 0..1，TL → TR → BR → BL）----------

// 宿主的 quad 是归一化四角：点数不对 / NaN / 面积过小 / 非凸一律丢掉，当没有先验
// —— 几何里不能进脏值，一个错位的先验比没有先验更容易把纸裁歪。
// 顺序在归一化后重排一次：宿主约定就是 TL,TR,BR,BL，但重排成本可忽略，而且这样
// 后面「同名角加权平均」只依赖下标，不再依赖两端顺序恰好一致。
function normalizeQuad(value) {
  if (!value || typeof value !== 'object' || value.length !== 4) return null;
  const pts = [];
  for (let i = 0; i < 4; i++) {
    const p = value[i];
    if (!p || typeof p !== 'object' || p.length == null || p.length < 2) return null;
    const x = Number(p[0]);
    const y = Number(p[1]);
    if (!isFinite(x) || !isFinite(y)) return null;
    pts.push([clamp(x, 0, 1), clamp(y, 0, 1)]);
  }
  // 先按宿主给的顺序验凸：orderQuad 会把任意四点按「绕形心的角度」重排成不自交的
  // 顺序，等于把交叉四边形悄悄「修好」，非凸就漏检了。宿主契约是 TL,TR,BR,BL，
  // 合法四角在这个顺序下必然同号；交叉 / 凹的一律当坏先验。
  if (!isConvexQuad(pts)) return null;
  const quad = orderQuad(pts);
  if (!quad) return null;
  if (quadArea(quad) < PRIOR_MIN_AREA) return null;
  if (!isConvexQuad(quad)) return null;
  if (quadIsDegenerate(quad)) return null;
  return quad;
}

// 宿主的 frame 是归一化矩形；缺字段 / NaN / 反向 / 太小一律当没有——几何里不能进 NaN。
function normalizeRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const x = Number(rect.x);
  const y = Number(rect.y);
  const w = Number(rect.w);
  const h = Number(rect.h);
  if (!isFinite(x) || !isFinite(y) || !isFinite(w) || !isFinite(h)) return null;
  const x0 = clamp(Math.min(x, x + w), 0, 1);
  const y0 = clamp(Math.min(y, y + h), 0, 1);
  const x1 = clamp(Math.max(x, x + w), 0, 1);
  const y1 = clamp(Math.max(y, y + h), 0, 1);
  const rw = x1 - x0;
  const rh = y1 - y0;
  if (rw < 0.06 || rh < 0.06) return null;
  return { x: x0, y: y0, w: rw, h: rh };
}

// 取景框往外扩一圈：用户很难把纸角正好塞进框里，检测需要一点余量。
// 6% 是折中——再大就把桌面噪点拉回候选，再小会切掉外翻的纸角。
function expandRect(rect, pad) {
  if (!rect) return null;
  const p = pad == null ? PRIOR_EXPAND : pad;
  const x0 = clamp(rect.x - rect.w * p, 0, 1);
  const y0 = clamp(rect.y - rect.h * p, 0, 1);
  const x1 = clamp(rect.x + rect.w * (1 + p), 0, 1);
  const y1 = clamp(rect.y + rect.h * (1 + p), 0, 1);
  return { x: x0, y: y0, w: Math.max(0.06, x1 - x0), h: Math.max(0.06, y1 - y0) };
}

function rectToQuad(rect) {
  if (!rect) return fullFrameQuad();
  return [
    [rect.x, rect.y],
    [rect.x + rect.w, rect.y],
    [rect.x + rect.w, rect.y + rect.h],
    [rect.x, rect.y + rect.h],
  ];
}

// 从宿主 scan() / capture() 的返回里取先验四角。
// 新宿主给 quad（归一化四角）；只有 frame 的旧宿主按轴对齐矩形换算；两者都没有
//（相册选图）返回 null。注意 quad **存在但形状不合法**时不再退回 frame：那说明宿主
// 契约已经坏了，拿一个错位的 frame 当先验比没有先验更容易把纸裁歪。
function priorFromScan(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.quad != null) return normalizeQuad(result.quad);
  const rect = normalizeRect(result.frame);
  return rect ? rectToQuad(rect) : null;
}

// detectQuad 的 prior 既接受归一化四边形，也接受 1.1.x 那套归一化矩形。
function priorArg(value) {
  if (!value) return null;
  if (value.length === 4) return normalizeQuad(value);
  const rect = normalizeRect(value);
  return rect ? rectToQuad(rect) : null;
}

// 四边形的外接矩形（归一化）。裁块与「还在框附近吗」的判断都按它走。
function quadBounds(quad) {
  const q = orderQuad(quad) || fullFrameQuad();
  let x0 = 1;
  let y0 = 1;
  let x1 = 0;
  let y1 = 0;
  for (let i = 0; i < 4; i++) {
    const p = q[i];
    if (p[0] < x0) x0 = p[0];
    if (p[1] < y0) y0 = p[1];
    if (p[0] > x1) x1 = p[0];
    if (p[1] > y1) y1 = p[1];
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

// 先验四边各往外推「边长 × 6%」，再取推完的凸包外接矩形当检测区域。
// 为什么不直接放大外接矩形：斜拍时四角的边不与画幅对齐，放大外接矩形会在两端
// 各白给一大块，桌面 / 手指又从那儿溜进连通域；按真实四条边推，多出来的面积贴着纸边。
function expandQuadRect(quad, pad) {
  const q = orderQuad(quad);
  if (!q) return null;
  const p = pad == null ? PRIOR_EXPAND : Math.max(0, pad);
  const box = quadBounds(q);
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < 4; i++) {
    cx += q[i][0];
    cy += q[i][1];
  }
  cx /= 4;
  cy /= 4;
  const lines = [];
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const len = pointDist(a, b);
    const ux = len > 1e-9 ? (b[0] - a[0]) / len : 1;
    const uy = len > 1e-9 ? (b[1] - a[1]) / len : 0;
    // 外法线：边中点相对形心的方向就是「外面」
    let nx = -uy;
    let ny = ux;
    if (nx * ((a[0] + b[0]) / 2 - cx) + ny * ((a[1] + b[1]) / 2 - cy) < 0) {
      nx = -nx;
      ny = -ny;
    }
    const d = p * len;
    // 点法式直线：平移后的边过点 a + n·d
    lines.push({ nx: nx, ny: ny, c: nx * (a[0] + nx * d) + ny * (a[1] + ny * d) });
  }
  const corners = [];
  for (let i = 0; i < 4; i++) {
    const hit = intersectLines(lines[(i + 3) % 4], lines[i]);
    if (!hit || !isFinite(hit[0]) || !isFinite(hit[1])) return expandRect(box, p);
    corners.push(hit);
  }
  // 推完的角会跑出 0..1（外扩本来就该出去）：expandRect 负责夹回画面并保底 6%
  return expandRect(quadBounds(corners), 0);
}

// 按归一化矩形裁像素：先裁再检测，正文 / 桌面 / 手指都被挡在框外。
function cropRect(img, rect) {
  const w = img.width;
  const h = img.height;
  const x0 = clamp(Math.round(rect.x * w), 0, w - 1);
  const y0 = clamp(Math.round(rect.y * h), 0, h - 1);
  const x1 = clamp(Math.round((rect.x + rect.w) * w), x0 + 1, w);
  const y1 = clamp(Math.round((rect.y + rect.h) * h), y0 + 1, h);
  const cw = x1 - x0;
  const ch = y1 - y0;
  const out = makeImage(cw, ch);
  for (let y = 0; y < ch; y++) {
    const at = ((y0 + y) * w + x0) * 4;
    out.data.set(img.data.subarray(at, at + cw * 4), y * cw * 4);
  }
  return out;
}

// 多边形有向面积（鞋带公式）。orderQuad 出来的是「屏幕顺时针」，面积为正。
function polygonSignedArea(poly) {
  if (!poly || poly.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

// 统一成 CCW（面积为正）：裁剪算法的「内侧」判断依赖绕向。
function ensureCcw(poly) {
  return polygonSignedArea(poly) < 0 ? poly.slice().reverse() : poly;
}

// 凸多边形裁剪（Sutherland–Hodgman）。两个四边形都是凸的，求交用它：
// 比栅格化准（不丢亚像素），也比枚举边线特例短。
function clipConvexPolygon(subject, clip) {
  let out = ensureCcw(subject);
  const bounds = ensureCcw(clip);
  for (let i = 0; i < bounds.length && out.length; i++) {
    const a = bounds[i];
    const b = bounds[(i + 1) % bounds.length];
    const input = out;
    out = [];
    for (let j = 0; j < input.length; j++) {
      const cur = input[j];
      const nxt = input[(j + 1) % input.length];
      const sc = (b[0] - a[0]) * (cur[1] - a[1]) - (b[1] - a[1]) * (cur[0] - a[0]);
      const sn = (b[0] - a[0]) * (nxt[1] - a[1]) - (b[1] - a[1]) * (nxt[0] - a[0]);
      if (sc >= 0) out.push(cur);
      if ((sc >= 0) !== (sn >= 0)) {
        const t = sc / (sc - sn);
        out.push([cur[0] + (nxt[0] - cur[0]) * t, cur[1] + (nxt[1] - cur[1]) * t]);
      }
    }
  }
  return out;
}

// 两个四边形的 IoU：检测结果和取景框差太多，说明检测跑到别的边缘上了，该信框。
function quadIoU(a, b) {
  const qa = orderQuad(a);
  const qb = orderQuad(b);
  if (!qa || !qb) return 0;
  const inter = Math.abs(polygonSignedArea(clipConvexPolygon(qa, qb)));
  const union = quadArea(qa) + quadArea(qb) - inter;
  return union > 1e-9 ? clamp(inter / union, 0, 1) : 0;
}

// 凸包取四角的两种起点：轴对齐极值（x+y / x-y）+ 最远点对（菱形，纸大幅旋转时也稳）。
function hullQuadAxis(hull) {
  if (!hull || hull.length < 4) return null;
  let tl = null;
  let tr = null;
  let br = null;
  let bl = null;
  let minS = Infinity;
  let maxS = -Infinity;
  let minD = Infinity;
  let maxD = -Infinity;
  for (let i = 0; i < hull.length; i++) {
    const p = hull[i];
    const s = p[0] + p[1];
    const d = p[0] - p[1];
    if (s < minS) { minS = s; tl = p; }
    if (s > maxS) { maxS = s; br = p; }
    if (d > maxD) { maxD = d; tr = p; }
    if (d < minD) { minD = d; bl = p; }
  }
  if (!tl || !tr || !br || !bl) return null;
  const quad = orderQuad([tl, tr, br, bl]);
  if (!quad || !isConvexQuad(quad)) return null;
  return quad;
}

function hullQuadDiamond(hull) {
  if (!hull || hull.length < 4) return null;
  let a = 0;
  let c = 0;
  let bestD = -1;
  for (let i = 0; i < hull.length; i++) {
    for (let j = i + 1; j < hull.length; j++) {
      const dx = hull[i][0] - hull[j][0];
      const dy = hull[i][1] - hull[j][1];
      const d2 = dx * dx + dy * dy;
      if (d2 > bestD) {
        bestD = d2;
        a = i;
        c = j;
      }
    }
  }
  if (bestD <= 1) return null;
  const pa = hull[a];
  const pc = hull[c];
  const ex = pc[0] - pa[0];
  const ey = pc[1] - pa[1];
  let b = -1;
  let d = -1;
  let maxPos = 0;
  let maxNeg = 0;
  for (let i = 0; i < hull.length; i++) {
    if (i === a || i === c) continue;
    const cross = ex * (hull[i][1] - pa[1]) - ey * (hull[i][0] - pa[0]);
    if (cross > maxPos) { maxPos = cross; b = i; }
    if (cross < maxNeg) { maxNeg = cross; d = i; }
  }
  if (b < 0 || d < 0) return null;
  const quad = orderQuad([pa, hull[b], pc, hull[d]]);
  if (!quad || !isConvexQuad(quad)) return null;
  return quad;
}

function hullQuads(hull) {
  const out = [];
  const axis = hullQuadAxis(hull);
  if (axis) out.push(axis);
  const diamond = hullQuadDiamond(hull);
  if (diamond) out.push(diamond);
  return out;
}

// 边缘支持度：沿候选四边形的每条边等距采样，统计落在梯度图上的比例。
// 面积大不等于对：桌面边缘、书脊阴影也能拼出一个大四边形；这条指标问的是
//「这四条边是不是真的压在纸上」。每条边按比例平方后平均，三条边对不上拿不到高分。
function edgeSupport(mag, width, height, quad, thr) {
  const q = orderQuad(quad);
  if (!q) return 0;
  const need = Math.max(6, thr * 0.75);
  let sum = 0;
  for (let s = 0; s < 4; s++) {
    const a = q[s];
    const b = q[(s + 1) % 4];
    const steps = clamp(Math.round(pointDist(a, b) / 3), 6, 56);
    let hit = 0;
    for (let i = 0; i < steps; i++) {
      const t = (i + 0.5) / steps;
      const x = Math.round(a[0] + (b[0] - a[0]) * t);
      const y = Math.round(a[1] + (b[1] - a[1]) * t);
      if (x < 1 || y < 1 || x >= width - 1 || y >= height - 1) continue;
      // 四边形是从「膨胀过两次」的边缘上拟合出来的，比真实纸边常外扩 2–3px，
      // 所以在 7×7 里取最大值；只查 3×3 会把整条边误判成「不在梯度上」。
      let best = 0;
      for (let dy = -3; dy <= 3; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        const base = yy * width + x;
        for (let dx = -3; dx <= 3; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          const v = mag[base + dx];
          if (v > best) best = v;
        }
      }
      if (best >= need) hit += 1;
    }
    const ratio = hit / steps;
    sum += ratio * ratio;
  }
  return sum / 4;
}

// 3×3 最小滤波（可分离）：亮度轮廓候选做形态学闭运算时用来把墨点孔洞填上。
function erodeMask(mask, width, height, times) {
  let cur = mask;
  const passes = Math.max(0, Math.round(times || 0));
  for (let t = 0; t < passes; t++) {
    const tmp = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const p = row + x;
        let v = cur[p];
        if (v && x > 0 && !cur[p - 1]) v = 0;
        if (v && x < width - 1 && !cur[p + 1]) v = 0;
        tmp[p] = v;
      }
    }
    const out = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      const row = y * width;
      const up = y > 0 ? row - width : -1;
      const down = y < height - 1 ? row + width : -1;
      for (let x = 0; x < width; x++) {
        const p = row + x;
        let v = tmp[p];
        if (v && up >= 0 && !tmp[up + x]) v = 0;
        if (v && down >= 0 && !tmp[down + x]) v = 0;
        out[p] = v;
      }
    }
    cur = out;
  }
  return cur;
}

function largestComponentKeep(mask, width, height) {
  const labeled = labelComponents(mask, width, height);
  let best = null;
  for (let i = 0; i < labeled.items.length; i++) {
    const item = labeled.items[i];
    if (!best || item.area > best.area) best = item;
  }
  const keep = new Uint8Array(width * height);
  if (!best) return { keep: keep, area: 0 };
  const labels = labeled.labels;
  for (let i = 0; i < labels.length; i++) if (labels[i] === best.label) keep[i] = 1;
  return { keep: keep, area: best.area };
}

function sampleMag(mag, width, height, x, y) {
  if (x < 0 || y < 0 || x > width - 1 || y > height - 1) return 0;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = x0 + 1 < width ? x0 + 1 : x0;
  const y1 = y0 + 1 < height ? y0 + 1 : y0;
  const tx = x - x0;
  const ty = y - y0;
  const p00 = mag[y0 * width + x0];
  const p10 = mag[y0 * width + x1];
  const p01 = mag[y1 * width + x0];
  const p11 = mag[y1 * width + x1];
  const top = p00 * (1 - tx) + p10 * tx;
  const bottom = p01 * (1 - tx) + p11 * tx;
  return top * (1 - ty) + bottom * ty;
}

// 沿四边形每条边的法向在原始梯度图上找梯度峰（亚像素），拟四条直线求交：去掉膨胀带来的
// 2~3px 外扩误差，把角点精度从 ~4px 拉回 <1px。
function snapQuadToEdges(quad, mag, width, height, thr) {
  let cur = quad.map(function (p) { return p.slice(); });
  const minNeed = Math.max(6, thr * 0.55);
  for (let iter = 0; iter < 2; iter++) {
    const band = iter === 0 ? 6 : 2.5;
    const lines = [];
    for (let s = 0; s < 4; s++) {
      const a = cur[s];
      const b = cur[(s + 1) % 4];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len < 8) return null;
      const ux = dx / len;
      const uy = dy / len;
      const px = -uy;
      const py = ux;
      const steps = Math.max(10, Math.round(len / 2.5));
      const pts = [];
      for (let i = 0; i < steps; i++) {
        const t = 0.12 + (0.76 * (i + 0.5)) / steps;
        const ox = a[0] + dx * t;
        const oy = a[1] + dy * t;
        let bestOff = 0;
        let bestV = -1;
        for (let off = -band; off <= band + 1e-4; off += 0.5) {
          const v = sampleMag(mag, width, height, ox + px * off, oy + py * off);
          if (v > bestV) {
            bestV = v;
            bestOff = off;
          }
        }
        if (bestV < minNeed) continue;
        const vl = sampleMag(mag, width, height, ox + px * (bestOff - 0.5), oy + py * (bestOff - 0.5));
        const vr = sampleMag(mag, width, height, ox + px * (bestOff + 0.5), oy + py * (bestOff + 0.5));
        const denom = vl - 2 * bestV + vr;
        let sub = 0;
        if (Math.abs(denom) > 1e-4) sub = clamp((0.25 * (vl - vr)) / denom, -0.25, 0.25);
        pts.push([ox + px * (bestOff + sub), oy + py * (bestOff + sub)]);
      }
      const line = pts.length >= 6 ? fitLineNormal(pts) : null;
      lines.push(line || { nx: px, ny: py, c: px * a[0] + py * a[1] });
    }
    const corners = [];
    for (let i = 0; i < 4; i++) {
      const pt = intersectLines(lines[(i + 3) % 4], lines[i]);
      if (!pt) return null;
      corners.push(pt);
    }
    const ordered = orderQuad(corners);
    if (!ordered || !isConvexQuad(ordered)) return null;
    if (quadMinSide(ordered) < quadMinSide(cur) * 0.55) return null;
    if (quadIsDegenerate(ordered)) return null;
    cur = ordered;
  }
  return cur;
}

// 从一组边界点出候选四边形：凸包取两个起点（轴对齐极值 / 菱形最远点对），各自做
// 面积最大化微调 + 宽/紧两轮直线拟合，返回所有通过面积/边长/凸性校验的候选。
function candidatesFromBoundary(points, width, height, minArea, minSideLimit, radius) {
  const out = [];
  if (!points || points.length < 8) return out;
  const hull = convexHull(points);
  const starts = hullQuads(hull);
  const n = width * height;
  for (let si = 0; si < starts.length; si++) {
    let quad = refineQuad(starts[si], points, radius, 2);
    const wide = fitQuadFromLines(points, quad, 0.07);
    if (wide) quad = wide;
    const tight = fitQuadFromLines(points, quad, 0.025);
    if (tight) quad = tight;
    quad = refineQuad(quad, points, radius, 2);
    const coverage = quadArea(quad) / n;
    if (coverage < minArea || coverage > 0.97) continue;
    if (quadMinSide(quad) < minSideLimit) continue;
    if (quadIsDegenerate(quad)) continue;
    let dup = false;
    for (let i = 0; i < out.length; i++) {
      const q = out[i];
      if (Math.abs(q[0][0] - quad[0][0]) < 1 && Math.abs(q[0][1] - quad[0][1]) < 1 && Math.abs(q[2][0] - quad[2][0]) < 1) {
        dup = true;
        break;
      }
    }
    if (!dup) out.push(quad);
  }
  return out;
}

// 亮度轮廓候选：纸面通常比桌面亮（或暗），Otsu 分割 + 形态学闭运算填文字孔洞后取最大
// 连通域的边界，补上纸边对比度低、梯度弱 / 被阴影吃掉一段的场景。
function brightRegionCandidates(gray, mag, edgeThr, width, height, minArea, minSideLimit, radius) {
  const n = width * height;
  const t = otsuThreshold(gray);
  let best = null;
  for (let inv = 0; inv < 2; inv++) {
    const invert = inv === 1;
    const mask = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const bright = gray[i] > t + 0.5;
      mask[i] = (invert ? !bright : bright) ? 1 : 0;
    }
    let m = dilateMask(mask, width, height, 2);
    m = erodeMask(m, width, height, 2);
    const lc = largestComponentKeep(m, width, height);
    if (lc.area < n * minArea) continue;
    const boundary = componentBoundary(lc.keep, width, height);
    if (boundary.length < 8) continue;
    const cands = candidatesFromBoundary(boundary, width, height, minArea, minSideLimit, radius);
    for (let ci = 0; ci < cands.length; ci++) {
      const q = cands[ci];
      const support = edgeSupport(mag, width, height, q, edgeThr);
      const coverage = quadArea(q) / n;
      const score = support * 0.65 + clamp(coverage, 0, 1) * 0.35;
      if (!best || score > best.score) {
        best = { quad: q, score: score, support: support, coverage: coverage };
      }
    }
  }
  return best;
}

// 检测内核：输入一张图，输出图内归一化四角 + 置信度。
// 两档梯度阈值（大津档抓清晰纸边，0.65 倍档抓背光浅色纸边）+ 亮度轮廓候选 + Hough 思路，
// 统一按「边缘支持度 0.65 + 覆盖率 0.35」打分；最后跨档边界合并拟合 + 梯度峰亚像素吸附。
function detectQuadCore(img, opt) {
  const o = opt || {};
  const limit = Math.max(64, Math.round(o.maxSide || 400));
  const small = downscaleImage(img, limit);
  const w = small.width;
  const h = small.height;
  const fallback = { quad: null, score: 0, support: 0, coverage: 0, source: '' };
  if (w < 16 || h < 16) return fallback;
  const gray = grayImage(small);
  const mag = sobelMagnitude(gray, w, h);
  const top = Math.max(1, percentileFloat(mag, 0.995));
  const mag8 = new Uint8ClampedArray(mag.length);
  for (let i = 0; i < mag.length; i++) mag8[i] = (mag[i] / top) * 255;
  const otsu = otsuThreshold(mag8);
  const otsuRaw = (otsu / 255) * top;
  const p99 = Math.max(1, percentileFloat(mag, 0.99));
  const base = Math.max(o.minEdge == null ? 10 : o.minEdge, Math.min(otsuRaw, Math.max(10, p99 * 0.25)));
  const thresholds = [base, Math.max(7, base * 0.65)];
  const minPixels = Math.max(12, Math.floor(w * h * 0.002));
  const minArea = o.minArea == null ? 0.05 : o.minArea;
  const minSideLimit = Math.min(w, h) * 0.14;
  const radius = Math.max(3, Math.round(Math.min(w, h) * 0.04));
  const boundaries = [];
  let best = null;
  const consider = function (q, support, coverage, source) {
    const score = support * 0.65 + clamp(coverage, 0, 1) * 0.35;
    if (!best || score > best.score) {
      best = { quad: q, score: score, support: support, coverage: coverage, source: source };
    }
  };
  for (let ti = 0; ti < thresholds.length; ti++) {
    const thr = thresholds[ti];
    const raw = new Uint8Array(w * h);
    for (let i = 0; i < raw.length; i++) raw[i] = mag[i] >= thr ? 1 : 0;
    const grown = dilateMask(raw, w, h, 2);
    const labeled = labelComponents(grown, w, h);
    const keptLabel = new Uint8Array(labeled.items.length + 1);
    let keptCount = 0;
    for (let i = 0; i < labeled.items.length; i++) {
      const item = labeled.items[i];
      if (item.area < minPixels) continue;
      keptLabel[item.label] = 1;
      keptCount += 1;
    }
    if (!keptCount) continue;
    const keep = new Uint8Array(w * h);
    for (let i = 0; i < labeled.labels.length; i++) {
      const l = labeled.labels[i];
      if (l && keptLabel[l]) keep[i] = 1;
    }
    const boundary = componentBoundary(keep, w, h);
    if (boundary.length >= 8) boundaries.push(boundary);
    const cands = candidatesFromBoundary(boundary, w, h, minArea, minSideLimit, radius);
    for (let ci = 0; ci < cands.length; ci++) {
      const q = cands[ci];
      const support = edgeSupport(mag, w, h, q, thr);
      const coverage = quadArea(q) / (w * h);
      consider(q, support, coverage, ti === 0 ? 'edge' : 'edge2');
    }
  }
  const bright = brightRegionCandidates(gray, mag, base, w, h, minArea, minSideLimit, radius);
  if (bright) consider(bright.quad, bright.support, bright.coverage, 'bright');
  if (!best) return fallback;
  let quad = best.quad;
  if (boundaries.length > 1) {
    const merged = [];
    for (let i = 0; i < boundaries.length; i++) {
      const list = boundaries[i];
      for (let k = 0; k < list.length; k++) merged.push(list[k]);
    }
    const fitted = fitQuadFromLines(merged, quad, 0.025);
    if (fitted) {
      const refined = refineQuad(fitted, merged, Math.max(3, Math.round(radius * 0.6)), 1);
      const coverage = quadArea(refined) / (w * h);
      if (
        coverage >= minArea &&
        coverage <= 0.97 &&
        quadMinSide(refined) >= quadMinSide(quad) * 0.6 &&
        !quadIsDegenerate(refined)
      ) {
        quad = refined;
        best.quad = refined;
        best.coverage = coverage;
      }
    }
  }
  const snapped = snapQuadToEdges(quad, mag, w, h, base);
  if (snapped) {
    const cov = quadArea(snapped) / (w * h);
    if (cov >= minArea * 0.8 && cov <= 0.97 && quadMinSide(snapped) >= minSideLimit * 0.9 && !quadIsDegenerate(snapped)) {
      quad = snapped;
      best.quad = snapped;
      best.coverage = cov;
      const sup = edgeSupport(mag, w, h, snapped, base);
      best.support = sup;
      best.score = sup * 0.65 + clamp(cov, 0, 1) * 0.35;
    }
  }
  const norm = quad.map(function (p) {
    return [clamp(p[0] / w, 0, 1), clamp(p[1] / h, 0, 1)];
  });
  return { quad: norm, score: clamp(best.score, 0, 1), support: best.support, coverage: best.coverage, source: best.source };
}

// 两个四边形「同名角」加权平均（TL 对 TL …）。两档检测看到的是同一块纸边时，
// 用它把角点往中间拉一点，抑制单档尺度 ±1~2px 的抖动。main 那档必须占大头。
function blendQuads(main, other, weight) {
  const a = orderQuad(main);
  const b = orderQuad(other);
  if (!a) return b;
  if (!b) return a;
  const raw = Number(weight);
  const w = isFinite(raw) ? clamp(raw, 0.5, 1) : CROSS_MERGE_WEIGHT;
  const out = [];
  for (let i = 0; i < 4; i++) {
    out.push([a[i][0] * w + b[i][0] * (1 - w), a[i][1] * w + b[i][1] * (1 - w)]);
  }
  return out;
}

// detectQuadCore 只读 maxSide / minEdge / minArea：双尺度时把这三个挑出来重传，
// 别把 prior 之类的字段带下去（它不需要，也免得以后误用）。
function coreOptions(opt, side) {
  return { maxSide: side, minEdge: opt.minEdge, minArea: opt.minArea };
}

// 双尺度检测：同一张图在 1600 / 800（长边）各跑一次 detectQuadCore，按 score 取最优。
// 800 那档只做交叉验证（不重跑增强链、不生成缩略图），代价约为主检测的 1/4。
// 两档 IoU > 0.85 说明看到的是同一块纸边，此时把高分那档的角点按 0.7 / 0.3 混一次，
// 单档的 ±1~2px 抖动被抹掉；IoU 低说明两档意见不一致，只信高分那档。
function detectQuadScales(img, options) {
  const opt = options || {};
  const hiSide = Math.max(64, Math.round(opt.maxSide == null ? MAX_SIDE : opt.maxSide));
  const wantCross = opt.crossSide == null ? Math.min(CROSS_SIDE, Math.round(hiSide / 2)) : Math.round(opt.crossSide);
  const loSide = Math.max(64, Math.min(hiSide, wantCross));
  const hi = detectQuadCore(img, coreOptions(opt, hiSide));
  // 图比副尺度还小的话，两档就是同一张图，跑两遍纯浪费
  const longSide = Math.max(img.width, img.height);
  if (loSide >= hiSide || longSide <= loSide * 1.1) {
    return { quad: hi.quad, score: hi.score, support: hi.support, coverage: hi.coverage, merged: false, scales: hi.quad ? 1 : 0, iou: 0 };
  }
  const lo = detectQuadCore(img, coreOptions(opt, loSide));
  if (!hi.quad) {
    return { quad: lo.quad, score: lo.score, support: lo.support, coverage: lo.coverage, merged: false, scales: lo.quad ? 1 : 0, iou: 0 };
  }
  if (!lo.quad) {
    return { quad: hi.quad, score: hi.score, support: hi.support, coverage: hi.coverage, merged: false, scales: 1, iou: 0 };
  }
  const iou = quadIoU(hi.quad, lo.quad);
  const main = hi.score >= lo.score ? hi : lo;
  const other = main === hi ? lo : hi;
  const need = opt.mergeIoU == null ? CROSS_MERGE_IOU : opt.mergeIoU;
  if (iou < need) {
    return { quad: main.quad, score: main.score, support: main.support, coverage: main.coverage, merged: false, scales: 2, iou: iou };
  }
  const blended = blendQuads(main.quad, other.quad, opt.mergeWeight);
  // 混合结果必须仍然是「像一张纸」的凸四边形：混到退化就退回高分那档
  const ok = !!blended && isConvexQuad(blended) && !quadIsDegenerate(blended) &&
    quadMinSide(blended) >= quadMinSide(main.quad) * 0.5;
  return {
    quad: ok ? blended : main.quad,
    score: main.score,
    support: main.support,
    coverage: main.coverage,
    merged: ok,
    scales: 2,
    iou: iou,
  };
}

// 找纸张四角。options.prior = 取景四角（归一化四边形；1.1.x 的归一化矩形也接受）：
// 先按这个四角的四条边各外推 6%，取外推后的外接矩形裁一块再检测——框已经把整张照片的
// 大部分排除了，正文 / 桌面 / 手指都不会再骗到连通域。检测结果与先验的**四边形 IoU**
// 太低（< 0.55）说明它跑偏了，直接采用先验四角。没有 prior 时退回全图检测。
// 两个分支都走双尺度（1600 + 800），四角定位比单尺度稳。
function detectQuad(img, options) {
  const opt = options || {};
  const prior = priorArg(opt.prior);
  if (prior) {
    const region = expandQuadRect(prior, opt.priorExpand == null ? PRIOR_EXPAND : opt.priorExpand);
    let quad = null;
    let score = 0;
    let support = 0;
    let iou = 0;
    let core = null;
    try {
      const crop = cropRect(img, region);
      core = detectQuadScales(crop, opt);
      if (core.quad) {
        const mapped = core.quad.map(function (p) {
          return [region.x + p[0] * region.w, region.y + p[1] * region.h];
        });
        iou = quadIoU(mapped, prior);
        if (iou >= (opt.priorIoU == null ? PRIOR_IOU : opt.priorIoU)) {
          quad = orderQuad(mapped);
          // 贴着先验的候选加分：先验是用户的意图，检测到的边缘应当尊重它
          score = core.score + iou * 0.15;
          support = core.support;
        }
      }
    } catch (_) {
      quad = null;
    }
    const scales = core ? core.scales : 0;
    if (!quad) {
      return {
        quad: prior.map(function (p) { return [p[0], p[1]]; }),
        detected: true,
        fromPrior: true,
        confidence: 0.35,
        score: 0.35,
        support: 0,
        iou: iou,
        merged: false,
        scales: scales,
      };
    }
    return {
      quad: quad,
      detected: true,
      fromPrior: false,
      confidence: clamp(score, 0, 1),
      score: score,
      support: support,
      iou: iou,
      merged: !!core.merged,
      scales: scales,
    };
  }
  const core = detectQuadScales(img, opt);
  if (!core.quad) {
    return { quad: fullFrameQuad(), detected: false, fromPrior: false, confidence: 0, score: 0, support: 0, iou: 0, merged: false, scales: core.scales };
  }
  return {
    quad: core.quad,
    detected: true,
    fromPrior: false,
    confidence: clamp(core.score, 0, 1),
    score: core.score,
    support: core.support,
    iou: 0,
    merged: !!core.merged,
    scales: core.scales,
  };
}
// ==================== 纯函数：去阴影 / 滤镜 ====================

// 分块高分位亮度：每块取 90 分位当「这一块的纸面亮度」。
// 为什么不用均值：纸上一行字能把整块均值拉低，除法之后字周围会出现亮晕；
// 90 分位基本只取纸面，手影 / 渐晕照样被完整估计。直方图按 8 级一桶，
// 精度对光照估计足够，省掉每块排序。
function blockPercentileGrid(gray, width, height, blockSize) {
  const bs = Math.max(2, Math.round(blockSize || 8));
  const gw = Math.max(1, Math.ceil(width / bs));
  const gh = Math.max(1, Math.ceil(height / bs));
  const values = new Float32Array(gw * gh);
  const bins = 32;
  const hist = new Int32Array(bins);
  for (let gy = 0; gy < gh; gy++) {
    const y0 = gy * bs;
    const y1 = Math.min(height, y0 + bs);
    for (let gx = 0; gx < gw; gx++) {
      const x0 = gx * bs;
      const x1 = Math.min(width, x0 + bs);
      hist.fill(0);
      let n = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * width;
        for (let x = x0; x < x1; x++) {
          hist[clamp(Math.round(gray[row + x]) >> 3, 0, bins - 1)] += 1;
          n += 1;
        }
      }
      const target = Math.max(1, Math.round(n * 0.9));
      let acc = 0;
      let bin = bins - 1;
      for (let i = 0; i < bins; i++) {
        acc += hist[i];
        if (acc >= target) { bin = i; break; }
      }
      values[gy * gw + gx] = (bin + 0.5) * 8;
    }
  }
  return { values: values, gw: gw, gh: gh };
}

// 去阴影 = 照明除法：分块 90 分位亮度 + 盒式模糊当照明图，逐像素乘 gain = target / illum。
// 渐晕 / 手影是低频的，被除掉了；文字是高频的，形状不动。
// 三通道同乘一个 gain → 色度比例不变；gain 夹在 0.45–3.2，防止把黑字放大成噪点。
function removeShadow(img, options) {
  const opt = options || {};
  const w = img.width;
  const h = img.height;
  const gray = grayImage(img);
  // 块边长按长边 1/200 取：1600px 时 8×8，一张 1600×1200 约 3 万块，
  // 直方图开销 10ms 量级；块再小收益已经看不出来。
  const bs = Math.max(4, Math.round(Math.max(w, h) / 200));
  const grid = blockPercentileGrid(gray, w, h, bs);
  const radius = Math.max(1, Math.round(Math.min(grid.gw, grid.gh) * 0.12));
  const illum = boxBlurIntegral(grid.values, grid.gw, grid.gh, radius);
  const target = Math.max(1, medianValue(illum));
  const loGain = opt.minGain == null ? 0.45 : opt.minGain;
  const hiGain = opt.maxGain == null ? 3.2 : opt.maxGain;
  const out = makeImage(w, h);
  const d = img.data;
  const o = out.data;
  const gx = grid.gw / w;
  const gy = grid.gh / h;
  for (let y = 0; y < h; y++) {
    const syf = (y + 0.5) * gy - 0.5;
    for (let x = 0; x < w; x++) {
      const sxf = (x + 0.5) * gx - 0.5;
      const light = bilinearGrid(illum, grid.gw, grid.gh, sxf, syf);
      const gain = clamp(target / Math.max(light, 1), loGain, hiGain);
      const p = (y * w + x) * 4;
      o[p] = d[p] * gain;
      o[p + 1] = d[p + 1] * gain;
      o[p + 2] = d[p + 2] * gain;
      o[p + 3] = 255;
    }
  }
  return out;
}
// 增强：按 2% / 98% 分位拉对比度（查表，避免逐像素乘除），再抬一点饱和度。
function enhanceImage(img, options) {
  const opt = options || {};
  const w = img.width;
  const h = img.height;
  const gray = grayImage(img);
  const lo = percentile(gray, 0.02);
  const hi = percentile(gray, 0.98);
  const span = Math.max(24, hi - lo);
  const gamma = opt.gamma == null ? 1 : opt.gamma;
  const sat = opt.saturation == null ? 1.1 : opt.saturation;
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    const t = clamp((v - lo) / span, 0, 1);
    lut[v] = Math.round(255 * Math.pow(t, gamma));
  }
  const out = makeImage(w, h);
  const d = img.data;
  const o = out.data;
  for (let p = 0; p < d.length; p += 4) {
    const r = d[p];
    const g = d[p + 1];
    const b = d[p + 2];
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    const k = lut[y | 0] / Math.max(y, 1);
    const nr = r * k;
    const ng = g * k;
    const nb = b * k;
    const l = 0.299 * nr + 0.587 * ng + 0.114 * nb;
    o[p] = l + (nr - l) * sat;
    o[p + 1] = l + (ng - l) * sat;
    o[p + 2] = l + (nb - l) * sat;
    o[p + 3] = 255;
  }
  return out;
}

// Sauvola 局部二值化：Int32 积分图拿窗口和（1600×1200×255 仍在 int32 内），
// 平方和用 Float64 防溢出。局部标准差 < flatStd 的平坦区直接判背景，白纸不会出噪点。
function sauvolaBinarize(img, options) {
  const opt = options || {};
  const w = img.width;
  const h = img.height;
  const gray = grayImage(img);
  const base = (opt.window || 25) * (Math.max(w, h) / 1400);
  let win = Math.max(5, Math.round(base));
  if (win % 2 === 0) win += 1;
  const k = opt.k == null ? 0.24 : opt.k;
  const R = opt.r == null ? 128 : opt.r;
  const flatStd = opt.flatStd == null ? 6 : opt.flatStd;
  const iw = w + 1;
  const sum = new Int32Array(iw * (h + 1));
  const sum2 = new Float64Array(iw * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    let rowSum2 = 0;
    for (let x = 0; x < w; x++) {
      const v = gray[y * w + x];
      rowSum += v;
      rowSum2 += v * v;
      const idx = (y + 1) * iw + (x + 1);
      sum[idx] = sum[idx - iw] + rowSum;
      sum2[idx] = sum2[idx - iw] + rowSum2;
    }
  }
  const out = makeImage(w, h);
  const o = out.data;
  const half = (win - 1) >> 1;
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - half);
    const y1 = Math.min(h - 1, y + half);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - half);
      const x1 = Math.min(w - 1, x + half);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const a = (y1 + 1) * iw + (x1 + 1);
      const b = y0 * iw + (x1 + 1);
      const c = (y1 + 1) * iw + x0;
      const e = y0 * iw + x0;
      const s = sum[a] - sum[b] - sum[c] + sum[e];
      const s2 = sum2[a] - sum2[b] - sum2[c] + sum2[e];
      const mean = s / area;
      const variance = Math.max(0, s2 / area - mean * mean);
      const std = Math.sqrt(variance);
      let v;
      if (std < flatStd) {
        v = 255;
      } else {
        const t = mean * (1 + k * (std / R - 1));
        v = gray[y * w + x] > t ? 255 : 0;
      }
      const p = (y * w + x) * 4;
      o[p] = v;
      o[p + 1] = v;
      o[p + 2] = v;
      o[p + 3] = 255;
    }
  }
  return out;
}

// 逐像素循环里别分配对象：hsvInto 写进调用方给的数组。
function hsvInto(r, g, b, out) {
  const rr = r / 255;
  const gg = g / 255;
  const bb = b / 255;
  const max = rr > gg ? (rr > bb ? rr : bb) : gg > bb ? gg : bb;
  const min = rr < gg ? (rr < bb ? rr : bb) : gg < bb ? gg : bb;
  const delta = max - min;
  let hh = 0;
  if (delta > 1e-6) {
    if (max === rr) hh = ((gg - bb) / delta) % 6;
    else if (max === gg) hh = (bb - rr) / delta + 2;
    else hh = (rr - gg) / delta + 4;
    hh *= 60;
    if (hh < 0) hh += 360;
  }
  out[0] = hh;
  out[1] = max <= 1e-6 ? 0 : delta / max;
  out[2] = max;
  return out;
}

// S8 = 饱和度 × 255（(V − min(R,G,B)) / V × 255）：比 HSV 的 s 好设阈值。
function sat8Of(r, g, b) {
  const max = r > g ? (r > b ? r : b) : g > b ? g : b;
  if (max <= 0) return 0;
  const min = r < g ? (r < b ? r : b) : g < b ? g : b;
  return ((max - min) * 255) / max;
}

function rgbToHsv(r, g, b) {
  const s = hsvInto(r, g, b, [0, 0, 0]);
  return { r: r, g: g, b: b, h: s[0], s: s[1], v: s[2] };
}

function hueDistance(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

// 取色：点周围 9x9 里够鲜艳的像素取色相中位数（单点容易被 JPEG 噪点带跑），
// 返回的 s / v 用这些像素的平均 RGB 复算。
function pickColorAt(img, x, y, radius) {
  const r = radius == null ? 4 : Math.max(0, Math.round(radius));
  const cx = clamp(Math.round(x), 0, img.width - 1);
  const cy = clamp(Math.round(y), 0, img.height - 1);
  const hues = [];
  let sr = 0;
  let sg = 0;
  let sb = 0;
  for (let yy = Math.max(0, cy - r); yy <= Math.min(img.height - 1, cy + r); yy++) {
    for (let xx = Math.max(0, cx - r); xx <= Math.min(img.width - 1, cx + r); xx++) {
      const p = (yy * img.width + xx) * 4;
      const pr = img.data[p];
      const pg = img.data[p + 1];
      const pb = img.data[p + 2];
      if (sat8Of(pr, pg, pb) < 48) continue;
      const hsv = hsvInto(pr, pg, pb, [0, 0, 0]);
      hues.push(hsv[0]);
      sr += pr;
      sg += pg;
      sb += pb;
    }
  }
  if (!hues.length) {
    const p = (cy * img.width + cx) * 4;
    const c = rgbToHsv(img.data[p], img.data[p + 1], img.data[p + 2]);
    c.x = cx;
    c.y = cy;
    c.picked = false;
    return c;
  }
  hues.sort(function (a, b) { return a - b; });
  const hue = hues[hues.length >> 1];
  const avg = rgbToHsv(sr / hues.length, sg / hues.length, sb / hues.length);
  return {
    r: Math.round(sr / hues.length),
    g: Math.round(sg / hues.length),
    b: Math.round(sb / hues.length),
    h: hue,
    s: avg.s,
    v: avg.v,
    x: cx,
    y: cy,
    picked: true,
  };
}

// 去彩色笔迹 / 去彩色水印（同一套算法，只有无 hue 参数在区分）：
// 1) 保护掩码：V < 80 且 S8 < 60 的近黑印刷体不动，再外扩 1px 吃掉 JPEG 色度晕；
// 2) 软 alpha = clamp((S8 − 48) / (96 − 48))，按 alpha 往白混，边缘不会出硬边；
// 3) 给了 hue 时只处理 ±hueTol 度以内的色相（点选取色去水印）。
function removeColorInk(img, options) {
  const opt = options || {};
  const w = img.width;
  const h = img.height;
  const hue = opt.hue == null ? null : opt.hue;
  const hueTol = opt.hueTol == null ? 18 : opt.hueTol;
  const satLow = opt.satLow == null ? 48 : opt.satLow;
  const satHigh = opt.satHigh == null ? 96 : opt.satHigh;
  const protectV = opt.protectV == null ? 80 : opt.protectV;
  const protectS = opt.protectS == null ? 60 : opt.protectS;
  const protect = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    const rr = img.data[p];
    const gg = img.data[p + 1];
    const bb = img.data[p + 2];
    const max = rr > gg ? (rr > bb ? rr : bb) : gg > bb ? gg : bb;
    if (max < protectV && sat8Of(rr, gg, bb) < protectS) protect[i] = 1;
  }
  const guard = dilateMask(protect, w, h, 1);
  const out = copyImage(img);
  const o = out.data;
  const scratch = [0, 0, 0];
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    if (guard[i]) continue;
    const s8 = sat8Of(o[p], o[p + 1], o[p + 2]);
    if (s8 <= satLow) continue;
    if (hue != null) {
      hsvInto(o[p], o[p + 1], o[p + 2], scratch);
      if (hueDistance(scratch[0], hue) > hueTol) continue;
    }
    const alpha = clamp((s8 - satLow) / Math.max(1, satHigh - satLow), 0, 1);
    o[p] += (255 - o[p]) * alpha;
    o[p + 1] += (255 - o[p + 1]) * alpha;
    o[p + 2] += (255 - o[p + 2]) * alpha;
  }
  return out;
}

// 提亮纸面：低饱和、中亮度的像素往白推。浅灰水印会一起变淡，浅灰文字也会变淡
// ——所以界面文案只承诺「提亮纸面」，不承诺去水印。
function brightenPaper(img, options) {
  const opt = options || {};
  const floor = opt.floor == null ? 132 : opt.floor;
  const ceil = opt.ceil == null ? 232 : opt.ceil;
  const satMax = opt.satMax == null ? 0.22 : opt.satMax;
  const amount = opt.amount == null ? 0.9 : opt.amount;
  const out = copyImage(img);
  const o = out.data;
  const scratch = [0, 0, 0];
  for (let p = 0; p < o.length; p += 4) {
    hsvInto(o[p], o[p + 1], o[p + 2], scratch);
    if (scratch[1] > satMax) continue;
    const v = scratch[2] * 255;
    if (v < floor || v > ceil) continue;
    const k = clamp((v - floor) / (ceil - floor), 0, 1) * amount;
    o[p] += (255 - o[p]) * k;
    o[p + 1] += (255 - o[p + 1]) * k;
    o[p + 2] += (255 - o[p + 2]) * k;
  }
  return out;
}

// 3×3 中值：Sauvola 会在纸纹 / JPEG 块上留下孤立的黑点（椒盐），中值一遍就干净。
// 白纸占绝大多数像素，先做「九点全等」快检；命中就直接抄中心值，跳过排序。
// 入参必须是灰度图（黑白档输出即灰度），只看 R 通道。
const MEDIAN9 = new Int32Array(9);
function median3x3(img) {
  const w = img.width;
  const h = img.height;
  const src = img.data;
  const out = makeImage(w, h);
  const o = out.data;
  const a = MEDIAN9;
  for (let y = 0; y < h; y++) {
    const up = y > 0 ? -w * 4 : 0;
    const down = y < h - 1 ? w * 4 : 0;
    for (let x = 0; x < w; x++) {
      const left = x > 0 ? -4 : 0;
      const right = x < w - 1 ? 4 : 0;
      const p = (y * w + x) * 4;
      a[0] = src[p + up + left];
      a[1] = src[p + up];
      a[2] = src[p + up + right];
      a[3] = src[p + left];
      a[4] = src[p];
      a[5] = src[p + right];
      a[6] = src[p + down + left];
      a[7] = src[p + down];
      a[8] = src[p + down + right];
      let v = a[4];
      let same = true;
      let zeros = 0;
      let whites = 0;
      for (let i = 0; i < 9; i++) {
        const q = a[i];
        if (q !== v) same = false;
        if (q === 0) zeros += 1;
        else if (q === 255) whites += 1;
      }
      if (!same) {
        if (zeros + whites === 9) {
          // 二值图（黑白档的输出）只要多数票：9 个 0/255 的中值就是过半的那个
          v = whites >= 5 ? 255 : 0;
        } else {
          // 9 个数的插入排序：常数比快排小，也不会分配
          for (let i = 1; i < 9; i++) {
            const cur = a[i];
            let j = i - 1;
            while (j >= 0 && a[j] > cur) { a[j + 1] = a[j]; j -= 1; }
            a[j + 1] = cur;
          }
          v = a[4];
        }
      }
      o[p] = v;
      o[p + 1] = v;
      o[p + 2] = v;
      o[p + 3] = 255;
    }
  }
  return out;
}

// 旋转（顺时针 90 的倍数）：裁剪完成后整页转方向。非 90 倍数的度数原样返回。
// 90 / 270 交换宽高；180 原地反转像素（不用寻址映射，最快）。
function rotateImage(img, deg) {
  const raw = Number(deg) || 0;
  if (raw % 90 !== 0) return img;
  const turns = (((raw / 90) % 4) + 4) % 4;
  if (!turns) return img;
  const w = img.width;
  const h = img.height;
  const src = img.data;
  if (turns === 2) {
    const out2 = makeImage(w, h);
    const o2 = out2.data;
    const n = w * h;
    for (let i = 0; i < n; i++) {
      const s = i * 4;
      const d = (n - 1 - i) * 4;
      o2[d] = src[s];
      o2[d + 1] = src[s + 1];
      o2[d + 2] = src[s + 2];
      o2[d + 3] = src[s + 3];
    }
    return out2;
  }
  const out = makeImage(h, w);
  const o = out.data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 4;
      // 顺时针 90：(x, y) → (h-1-y, x)；逆时针 90：(x, y) → (y, w-1-x)
      const tx = turns === 1 ? h - 1 - y : y;
      const ty = turns === 1 ? x : w - 1 - x;
      const d = (ty * out.width + tx) * 4;
      o[d] = src[s];
      o[d + 1] = src[s + 1];
      o[d + 2] = src[s + 2];
      o[d + 3] = src[s + 3];
    }
  }
  return out;
}

// 锐化：USM 的 3×3 近似 —— 每通道 原值 + amount × (原值 − 3×3 均值)。
// 只在高频边缘上生效，纸面会保持平；amount 取 0.4–0.6 足够，再大黑字边缘会出白晕。
function sharpenImage(img, amount) {
  const k = amount == null ? 0.5 : Math.max(0, amount);
  const w = img.width;
  const h = img.height;
  const src = img.data;
  const out = makeImage(w, h);
  const o = out.data;
  if (k <= 0) {
    o.set(src);
    return out;
  }
  for (let y = 0; y < h; y++) {
    const up = (y > 0 ? -w : 0) * 4;
    const down = (y < h - 1 ? w : 0) * 4;
    for (let x = 0; x < w; x++) {
      const left = x > 0 ? -4 : 0;
      const right = x < w - 1 ? 4 : 0;
      const p = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        const v = src[p + c];
        const sum =
          src[p + up + left + c] + src[p + up + c] + src[p + up + right + c] +
          src[p + left + c] + v + src[p + right + c] +
          src[p + down + left + c] + src[p + down + c] + src[p + down + right + c];
        const avg = sum / 9;
        o[p + c] = clamp(Math.round(v + k * (v - avg)), 0, 255);
      }
      o[p + 3] = 255;
    }
  }
  return out;
}

// 灰度：Rec.601 亮度写回三通道（导出 / 预览与彩色图同结构）。
function grayscaleImage(img) {
  const out = makeImage(img.width, img.height);
  const d = img.data;
  const o = out.data;
  for (let p = 0; p < d.length; p += 4) {
    const v = Math.round(0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2]);
    o[p] = v;
    o[p + 1] = v;
    o[p + 2] = v;
    o[p + 3] = 255;
  }
  return out;
}

// 滤镜链（名称与档位仿 CamScanner：原图 / 增强并锐化 / 智能高清 / 增亮 / 去阴影 /
// 黑白 / 省墨 / 灰度 / 去彩笔）。去彩色笔迹的取色在 renderPage 里排在这些之前：
// 黑白、省墨会丢掉颜色信息。
// 黑白档在 Sauvola 后补一次 3×3 中值：局部阈值在纸纹 / JPEG 块上会留孤立黑点。
// 省墨 = 把 Sauvola 的 k 调大（阈值下调 → 更多灰像素归白 → 笔画更细、打印更省墨）。
function applyFilter(img, filter) {
  if (filter === 'hd') {
    let out = removeShadow(img, {});
    out = brightenPaper(out, { floor: 120, ceil: 228, amount: 0.95 });
    out = enhanceImage(out, { saturation: 1.06 });
    return sharpenImage(out, 0.5);
  }
  if (filter === 'enhance') return sharpenImage(enhanceImage(img, {}), 0.5);
  if (filter === 'brighten') return brightenPaper(img, {});
  if (filter === 'shadow') return removeShadow(img, {});
  if (filter === 'bw') return median3x3(sauvolaBinarize(img, {}));
  if (filter === 'saveink') return median3x3(sauvolaBinarize(img, { k: 0.38, flatStd: 8 }));
  if (filter === 'gray') return grayscaleImage(enhanceImage(img, { saturation: 0 }));
  if (filter === 'ink') return removeColorInk(enhanceImage(img, {}), {});
  return img;
}
// ==================== 纯函数：base64 / PDF ====================

function decodeBase64ToBytes(text) {
  const clean = String(text || '').replace(/[^A-Za-z0-9+/]/g, '');
  const out = new Uint8Array((clean.length * 3) >> 2);
  let o = 0;
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const idx = B64.indexOf(clean[i]);
    if (idx < 0) continue;
    buffer = (buffer << 6) | idx;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (buffer >> bits) & 0xff;
    }
  }
  return o === out.length ? out : out.subarray(0, o);
}

// 手写 base64：不依赖 btoa，Node 与 WebView 行为一致。
function bytesToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    out += B64[b0 >> 2];
    out += B64[((b0 & 3) << 4) | (b1 >> 4)];
    out += has1 ? B64[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += has2 ? B64[b2 & 63] : '=';
  }
  return out;
}

function pad10(n) {
  let s = String(n);
  while (s.length < 10) s = '0' + s;
  return s;
}

function fmtPt(n) {
  return String(Math.round(n * 100) / 100);
}

function toByteArray(jpeg) {
  if (!jpeg) return new Uint8Array(0);
  if (jpeg instanceof Uint8Array) return jpeg;
  if (Array.isArray(jpeg)) return Uint8Array.from(jpeg);
  if (typeof jpeg === 'string') return decodeBase64ToBytes(jpeg);
  return new Uint8Array(0);
}

// 手写最小 PDF：每页一张 JPEG 直嵌（DCTDecode），不引第三方库。
// xref 每条固定 20 字节，偏移按 Uint8Array 的字节数累加（不是字符串 length）。
// pageSize:'a4'（默认）固定 A4、图按等比铺满；'fit' 让页面比例跟图走。
function buildPdf(pages, options) {
  const opt = options || {};
  const list = (Array.isArray(pages) ? pages : []).filter(function (p) {
    return p && p.jpeg && p.width > 0 && p.height > 0;
  });
  if (!list.length) throw new Error('PDF 至少需要一页');
  const ascii = function (s) {
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
  };
  const chunks = [];
  let length = 0;
  function push(bytes) {
    chunks.push(bytes);
    length += bytes.length;
  }
  function pushStr(s) {
    push(ascii(s));
  }
  const offsets = [];
  const objCount = 2 + list.length * 3;
  pushStr('%PDF-1.4\n');
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  function startObj(num) {
    offsets[num] = length;
    pushStr(num + ' 0 obj\n');
  }
  function endObj() {
    pushStr('endobj\n');
  }
  startObj(1);
  pushStr('<< /Type /Catalog /Pages 2 0 R >>\n');
  endObj();
  const layout = list.map(function (page) {
    const iw = Math.max(1, Math.round(page.width));
    const ih = Math.max(1, Math.round(page.height));
    let pw = A4_W;
    let ph = A4_H;
    if (opt.pageSize === 'fit') {
      const scale = (opt.maxPt || 842) / Math.max(iw, ih);
      pw = iw * scale;
      ph = ih * scale;
    }
    const fit = Math.min(pw / iw, ph / ih);
    const dw = iw * fit;
    const dh = ih * fit;
    return { pw: pw, ph: ph, dw: dw, dh: dh, dx: (pw - dw) / 2, dy: (ph - dh) / 2 };
  });
  const kids = [];
  for (let i = 0; i < list.length; i++) kids.push(3 + i * 3 + ' 0 R');
  startObj(2);
  pushStr('<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + list.length + ' >>\n');
  endObj();
  for (let i = 0; i < list.length; i++) {
    const page = list[i];
    const lay = layout[i];
    const pageNum = 3 + i * 3;
    const contentNum = pageNum + 1;
    const imageNum = pageNum + 2;
    startObj(pageNum);
    pushStr(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + fmtPt(lay.pw) + ' ' + fmtPt(lay.ph) + ']' +
        ' /Resources << /XObject << /Im0 ' + imageNum + ' 0 R >> /ProcSet [/PDF /ImageC] >>' +
        ' /Contents ' + contentNum + ' 0 R >>\n',
    );
    endObj();
    const content =
      'q\n' + fmtPt(lay.dw) + ' 0 0 ' + fmtPt(lay.dh) + ' ' + fmtPt(lay.dx) + ' ' + fmtPt(lay.dy) +
      ' cm\n/Im0 Do\nQ\n';
    startObj(contentNum);
    pushStr('<< /Length ' + content.length + ' >>\nstream\n');
    pushStr(content);
    pushStr('endstream\n');
    endObj();
    const jpeg = toByteArray(page.jpeg);
    startObj(imageNum);
    pushStr(
      '<< /Type /XObject /Subtype /Image /Width ' + Math.round(page.width) +
        ' /Height ' + Math.round(page.height) +
        ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + jpeg.length +
        ' >>\nstream\n',
    );
    push(jpeg);
    pushStr('\nendstream\n');
    endObj();
  }
  const xrefAt = length;
  pushStr('xref\n0 ' + (objCount + 1) + '\n');
  pushStr('0000000000 65535 f \n');
  for (let i = 1; i <= objCount; i++) pushStr(pad10(offsets[i]) + ' 00000 n \n');
  pushStr('trailer\n<< /Size ' + (objCount + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefAt + '\n%%EOF\n');
  const out = new Uint8Array(length);
  let at = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], at);
    at += chunks[i].length;
  }
  return out;
}

// ==================== 实时取景：时序稳定器 ====================

// 取景串流每 ~180ms 一帧：相邻帧 IoU 高时做指数平滑（alpha 0.55）压住 ±1px 抖动；
// 画面突变（IoU < 0.5）先挂起，连续两帧一致才切换；短暂丢失（<0.9s）保持上一帧。
function cloneQuad(q) {
  return q.map(function (p) { return [p[0], p[1]]; });
}

function createQuadStabilizer(options) {
  const o = options || {};
  const alpha = o.alpha == null ? 0.55 : o.alpha;
  const holdMs = o.holdMs == null ? 900 : o.holdMs;
  const resetIou = o.resetIou == null ? 0.5 : o.resetIou;
  let current = null;
  let lastSeen = 0;
  let pending = null;
  let pendingCount = 0;

  function update(raw, now) {
    if (!raw) {
      pending = null;
      pendingCount = 0;
      if (current && now - lastSeen > holdMs) {
        current = null;
        return null;
      }
      return current ? cloneQuad(current) : null;
    }
    if (!current) {
      current = cloneQuad(raw);
      lastSeen = now;
      pending = null;
      pendingCount = 0;
      return cloneQuad(current);
    }
    const iou = quadIoU(current, raw);
    if (iou >= resetIou) {
      const blended = [];
      for (let i = 0; i < 4; i++) {
        blended.push([
          current[i][0] * (1 - alpha) + raw[i][0] * alpha,
          current[i][1] * (1 - alpha) + raw[i][1] * alpha,
        ]);
      }
      const next = orderQuad(blended);
      if (next && isConvexQuad(next) && !quadIsDegenerate(next)) current = next;
      pending = null;
      pendingCount = 0;
    } else {
      if (pending && quadIoU(pending, raw) >= 0.6) pendingCount += 1;
      else {
        pending = cloneQuad(raw);
        pendingCount = 1;
      }
      if (pendingCount >= 2) {
        const next = orderQuad(raw);
        if (next && isConvexQuad(next) && !quadIsDegenerate(next)) current = next;
        pending = null;
        pendingCount = 0;
      }
    }
    lastSeen = now;
    return current ? cloneQuad(current) : null;
  }

  function reset() {
    current = null;
    lastSeen = 0;
    pending = null;
    pendingCount = 0;
  }

  return { update: update, reset: reset };
}

// ==================== 插件 ====================

// 预览与导出共用的渲染链：降采样 → 透视校正 → 去彩色笔迹（取色）→ 滤镜 → 旋转。
// page 是纯数据（四角 / 滤镜 / 旋转 / 取色），所以这条链也只在纯函数里跑。
function renderPage(page, src, maxSide) {
  const limit = Math.max(200, Math.round(maxSide || MAX_SIDE));
  let work = downscaleImage(src, limit);
  const px = quadToPixels(page.quad, work.width, work.height);
  const size = quadOutputSize(px);
  const scale = Math.min(1, limit / Math.max(size.width, size.height));
  const outW = Math.max(8, Math.round(size.width * scale));
  const outH = Math.max(8, Math.round(size.height * scale));
  work = warpPerspective(work, px, outW, outH);
  if (page.watermark && page.watermark.on && page.watermark.color) {
    work = removeColorInk(work, { hue: page.watermark.color.h, hueTol: 18 });
  }
  work = applyFilter(work, page.filter);
  if (page.rotate) work = rotateImage(work, page.rotate);
  return work;
}

const DocScanPlugin = {
  name: 'docscan',
  inject: ['ui', 'files', 'storage'],
  async apply(ctx) {
    const K = (ctx.ui && ctx.ui.kit) || (typeof window !== 'undefined' ? window.AntiUI : null);
    if (!K) {
      try { ctx.ui.toast('界面组件未加载'); } catch (_) {}
      return;
    }
    const ui = ctx.ui;
    const state = {
      pages: [],
      nextId: 1,
      busy: 0,
      activeId: 0,
      prefs: { filter: 'enhance', applyAll: false },
    };
    // 同一页可能被预览与导出反复解码：留最近几页的像素，别每次都重解 JPEG。
    const srcCache = new Map();
    // 当前还开着几个编辑页：改完别的页缩略图后，首页没被盖住才重画。
    let openEditors = 0;
    let thumbQueue = Promise.resolve();

    function toast(text) {
      try { ui.toast(String(text)); } catch (_) {}
    }

    function toastError(where, e) {
      const detail = e && (e.message || e.toString) ? e.message || String(e) : String(e || '未知错误');
      toast(where + '：' + detail);
      try { console.warn('[docscan]', where, e); } catch (_) {}
    }

    // 让出两帧：加载态要先画出来，重活才不会把界面冻住。
    function frame() {
      return new Promise(function (resolve) {
        try {
          requestAnimationFrame(function () { setTimeout(resolve, 0); });
        } catch (_) {
          setTimeout(resolve, 16);
        }
      });
    }

    // 相机服务：scan（实时取景 + 取景框）优先，老宿主只有 capture。
    // 两个方法都探一遍：某个版本可能只加了 scan 没留 capture（或反过来）。
    function camera() {
      function usable(cam) {
        if (!cam) return null;
        if (typeof cam.scan === 'function' || typeof cam.capture === 'function') return cam;
        return null;
      }
      try {
        const cam = usable(ctx.camera);
        if (cam) return cam;
      } catch (_) {}
      try {
        const reflect = ctx.reflect;
        if (reflect && typeof reflect.get === 'function') {
          const cam = usable(reflect.get('camera'));
          if (cam) return cam;
        }
      } catch (_) {}
      return null;
    }
    /** 引导文案按能力分岔：有取景框就引导「对准框」，老宿主只提示自动裁边。 */
    function scanHint() {
      const cam = camera();
      return cam && typeof cam.scan === 'function'
        ? '对准框内的纸张拍一张，自动校正后导出'
        : '拍一张或从相册选一张，会自动识别纸张边缘';
    }

    function canvasOf(width, height) {
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, width);
      canvas.height = Math.max(1, height);
      const c2d = canvas.getContext('2d', { willReadFrequently: true });
      if (!c2d) throw new Error('画布不可用');
      return { canvas: canvas, c2d: c2d };
    }

    function releaseCanvas(canvas) {
      try {
        canvas.width = 1;
        canvas.height = 1;
      } catch (_) {}
    }

    function fitSize(w, h, maxSide) {
      const scale = Math.min(1, maxSide / Math.max(w, h));
      return {
        width: Math.max(1, Math.round(w * scale)),
        height: Math.max(1, Math.round(h * scale)),
      };
    }

    function loadImage(url) {
      return new Promise(function (resolve, reject) {
        const img = new Image();
        img.onload = function () { resolve(img); };
        img.onerror = function () { reject(new Error('图片解码失败')); };
        img.src = url;
      });
    }

    function imageDataToUrl(img, quality) {
      const box = canvasOf(img.width, img.height);
      const id = box.c2d.createImageData(img.width, img.height);
      id.data.set(img.data);
      box.c2d.putImageData(id, 0, 0);
      const url = box.canvas.toDataURL('image/jpeg', quality == null ? 0.82 : quality);
      releaseCanvas(box.canvas);
      return url;
    }

    function encodeJpeg(img, quality) {
      const url = imageDataToUrl(img, quality);
      const comma = url.indexOf(',');
      const base64 = comma >= 0 ? url.slice(comma + 1) : '';
      return { base64: base64, bytes: decodeBase64ToBytes(base64) };
    }

    // ---------- 加载态 ----------
    const overlayLabel = K.el('div', { class: 'ds-overlay-label', text: '处理中' });
    const overlay = K.el('div', { class: 'ds-overlay' }, [K.spinner(), overlayLabel]);
    document.body.appendChild(overlay);
    function showBusy(text) {
      overlayLabel.textContent = text || '处理中';
      overlay.classList.add('show');
    }
    function hideBusy() {
      overlay.classList.remove('show');
    }
    async function withBusy(label, work) {
      state.busy += 1;
      showBusy(label);
      await frame();
      try {
        return await work();
      } finally {
        state.busy -= 1;
        if (!state.busy) hideBusy();
      }
    }

    // ---------- 首页 ----------
    const gridBox = K.el('div', { class: 'ds-grid' });
    const summary = K.el('div', { class: 'au-section-title', text: '页面' });
    const entryBox = K.el('div', { class: 'ds-entry' });
    const exportPdfBtn = K.button('导出 PDF', { variant: 'primary', block: true, onClick: exportPdf });
    const exportJpgBtn = K.button('导出图片', { variant: 'soft', block: true, onClick: exportImages });
    const exportBox = K.el('div', { class: 'ds-export' }, [exportPdfBtn, exportJpgBtn]);
    const homePage = K.page({
      title: '扫描件',
      subtitle: scanHint(),
      children: [entryBox, summary, gridBox, exportBox],
    });
    ctx.ui.root.replaceChildren(homePage);

    // 有没有可用的相机：宿主只在 Android 装了快门才 available()=true，
    // 探不到就只留「从相册选」，别让用户点下去才吃一句报错。
    let camReady = false;
    function renderEntry() {
      const kids = [];
      if (camReady) kids.push(K.button('拍照', { variant: 'primary', block: true, onClick: capture }));
      kids.push(K.button('从相册选', {
        variant: camReady ? 'soft' : 'primary',
        block: true,
        onClick: pickFromGallery,
      }));
      entryBox.replaceChildren.apply(entryBox, kids);
    }
    async function probeCamera() {
      const cam = camera();
      if (!cam) {
        camReady = false;
        renderEntry();
        return;
      }
      try {
        camReady = typeof cam.available === 'function' ? !!(await cam.available()) : true;
      } catch (_) {
        camReady = true;  // 探测失败按「有」处理：真拍不了时 capture 会给出人话错误
      }
      renderEntry();
    }
    renderEntry();
    probeCamera();
    // 相机服务可能比 ui 晚一步就绪：稍后再探一次。
    setTimeout(function () { probeCamera(); }, 1500);

    function filterLabel(value) {
      for (let i = 0; i < FILTERS.length; i++) if (FILTERS[i].value === value) return FILTERS[i].label;
      return '原图';
    }

    function pageDesc(page) {
      const bits = [page.width + '×' + page.height, filterLabel(page.filter)];
      if (page.rotate) bits.push('旋转 ' + page.rotate + '°');
      if (page.watermark && page.watermark.on) bits.push('去彩色笔迹');
      return bits.join(' · ');
    }

    // 网格里的一页：缩略图 + 页码角标 + 删除角标。点开编辑，长按出整页操作。
    function pageCell(page, index) {
      const img = K.el('img', { class: 'ds-cell-img', src: page.thumb, alt: '第 ' + (index + 1) + ' 页' });
      const badge = K.el('span', { class: 'ds-page-badge', text: String(index + 1) });
      const del = K.iconButton('close', {
        label: '删除第 ' + (index + 1) + ' 页',
        class: 'ds-cell-del',
        size: 15,
        onClick: function (e) {
          if (e && e.stopPropagation) e.stopPropagation();
          removePage(page);
        },
      });
      const cell = K.el('div', {
        class: 'ds-cell' + (state.activeId === page.id ? ' ds-cell--selected' : ''),
        role: 'button',
        tabindex: '0',
        'aria-label': '第 ' + (index + 1) + ' 页，' + pageDesc(page),
      }, [img, badge, del]);
      let holdTimer = 0;
      let holdFired = false;
      let moveHandler = null;
      function clearHold() {
        if (holdTimer) {
          clearTimeout(holdTimer);
          holdTimer = 0;
        }
        if (moveHandler) {
          cell.removeEventListener('pointermove', moveHandler);
          moveHandler = null;
        }
      }
      cell.addEventListener('pointerdown', function (e) {
        if (e.target && e.target.closest && e.target.closest('.ds-cell-del')) return;
        holdFired = false;
        const sx = e.clientX;
        const sy = e.clientY;
        clearHold();
        holdTimer = setTimeout(function () {
          holdTimer = 0;
          holdFired = true;
          openPageMenu(page);
        }, 480);
        // 手指一移动就取消长按：滚动列表时不该弹面板
        moveHandler = function (ev) {
          if (Math.abs(ev.clientX - sx) > 12 || Math.abs(ev.clientY - sy) > 12) clearHold();
        };
        cell.addEventListener('pointermove', moveHandler);
      });
      cell.addEventListener('pointerup', clearHold);
      cell.addEventListener('pointercancel', clearHold);
      cell.addEventListener('pointerleave', clearHold);
      cell.addEventListener('click', function () {
        if (holdFired) {
          holdFired = false;
          return;
        }
        openEditor(page);
      });
      cell.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openEditor(page);
        }
      });
      return cell;
    }

    // 末尾的「添加」格子：拍照 / 相册都从这里进
    function addCell() {
      const cell = K.el('div', { class: 'ds-cell ds-cell--add', role: 'button', tabindex: '0' }, [
        K.el('span', { class: 'ds-add-icon' }, K.icon('plus', 24)),
        K.el('span', { class: 'ds-add-text', text: '添加' }),
      ]);
      const go = function () { openAddMenu(); };
      cell.addEventListener('click', go);
      cell.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          go();
        }
      });
      return cell;
    }

    async function openAddMenu() {
      const items = [];
      const cam = camera();
      if (camReady) items.push({ label: '拍照取景', desc: cam && typeof cam.scan === 'function' ? '对准框内的纸张，拍完自动裁边' : '拍一张，拍完自动裁边', value: 'camera' });
      items.push({ label: '从相册选', desc: '已经拍好的照片也能导入', value: 'gallery' });
      const picked = await K.actions({ title: '添加页面', items: items });
      if (picked === 'camera') capture();
      else if (picked === 'gallery') pickFromGallery();
    }

    function renderHome() {
      gridBox.replaceChildren();
      const none = state.pages.length === 0;
      if (none) {
        gridBox.appendChild(K.empty({
          icon: 'file',
          title: '还没有页面',
          desc: scanHint(),
        }));
      } else {
        state.pages.forEach(function (page, index) {
          gridBox.appendChild(pageCell(page, index));
        });
        gridBox.appendChild(addCell());
      }
      summary.textContent = none ? '页面' : '共 ' + state.pages.length + ' 页';
      exportPdfBtn.disabled = none;
      exportJpgBtn.disabled = none;
      const sub = homePage.querySelector('.au-subtitle');
      if (sub) sub.textContent = none ? scanHint() : '共 ' + state.pages.length + ' 页';
    }
    renderHome();

    async function removePage(page) {
      const ok = await K.confirm({
        title: '删除这一页？',
        text: '只从这次的扫描里删掉，不影响相册里的原图',
        confirmText: '删除',
        danger: true,
      });
      if (!ok) return;
      const at = state.pages.indexOf(page);
      if (at < 0) return;
      srcCache.delete(page.id);
      state.pages.splice(at, 1);
      if (state.activeId === page.id) {
        const next = state.pages[Math.min(at, state.pages.length - 1)];
        state.activeId = next ? next.id : 0;
      }
      renderHome();
    }

    // 把某一页的缩略图按当前四角 / 滤镜 / 旋转重算（长边 320 渲染再缩到 200）。
    async function refreshPageThumb(page) {
      try {
        const src = await pageSource(page);
        const out = renderPage(page, src, 320);
        page.thumb = imageDataToUrl(downscaleImage(out, 200), 0.72);
      } catch (_) {}
      return page.thumb;
    }
    // 排队串行（一次只算一张，免得「应用到所有页」时同时开一堆 320px 渲染）；算完若首页可见就重画。
    function refreshThumbLater(page) {
      thumbQueue = thumbQueue
        .then(function () { return refreshPageThumb(page); })
        .then(function () { if (!openEditors) renderHome(); })
        .catch(function () {});
      return thumbQueue;
    }

    async function openPageMenu(page) {
      const index = state.pages.indexOf(page);
      if (index < 0) return;
      const picked = await K.actions({
        title: '第 ' + (index + 1) + ' 页',
        items: [
          { label: '编辑', value: 'edit' },
          { label: '上移', value: 'up', desc: index === 0 ? '已经在最前' : '' },
          { label: '下移', value: 'down', desc: index === state.pages.length - 1 ? '已经在最后' : '' },
          { label: '向右旋转 90°', value: 'rotate' },
          { label: '自动切边', value: 'redetect' },
          { label: '删除', value: 'delete', danger: true },
        ],
      });
      if (!picked) return;
      if (picked === 'edit') {
        openEditor(page);
        return;
      }
      if (picked === 'up') {
        if (index <= 0) return;
        state.pages[index] = state.pages[index - 1];
        state.pages[index - 1] = page;
        renderHome();
        return;
      }
      if (picked === 'down') {
        if (index >= state.pages.length - 1) return;
        state.pages[index] = state.pages[index + 1];
        state.pages[index + 1] = page;
        renderHome();
        return;
      }
      if (picked === 'rotate') {
        page.rotate = (((Number(page.rotate) || 0) + 90) % 360 + 360) % 360;
        await refreshPageThumb(page);
        renderHome();
        return;
      }
      if (picked === 'redetect') {
        try {
          await withBusy('正在自动切边', async function () {
            const src = await pageSource(page);
            // 有取景框就继续用它当先验：重识别沿用同一套裁边意图，不会越修越偏
            const found = detectQuad(src, { maxSide: MAX_SIDE, prior: page.prior });
            page.quad = found.quad;
            page.confidence = found.confidence == null ? 0 : found.confidence;
            page.fromPrior = !!found.fromPrior;
            toast(found.fromPrior ? '没找到纸边，先按取景框处理' : found.detected ? '已自动切边' : '没找到纸张边缘，先按整幅处理');
            await refreshPageThumb(page);
            renderHome();
          });
        } catch (e) {
          toastError('识别失败', e);
        }
        return;
      }
      if (picked === 'delete') removePage(page);
    }

    // ---------- 取像素 / 加页 ----------
    async function pageSource(page) {
      const hit = srcCache.get(page.id);
      if (hit) return hit;
      const img = await loadImage(page.url);
      const size = fitSize(img.naturalWidth || img.width, img.naturalHeight || img.height, MAX_SIDE);
      const box = canvasOf(size.width, size.height);
      box.c2d.drawImage(img, 0, 0, size.width, size.height);
      let pixels = null;
      try {
        pixels = box.c2d.getImageData(0, 0, size.width, size.height);
      } catch (e) {
        releaseCanvas(box.canvas);
        throw new Error('图片太大，无法处理');
      }
      releaseCanvas(box.canvas);
      const plain = { data: pixels.data, width: pixels.width, height: pixels.height };
      srcCache.set(page.id, plain);
      if (srcCache.size > 3) {
        const oldest = srcCache.keys().next().value;
        srcCache.delete(oldest);
      }
      return plain;
    }

    // 加一页：解码 → 降到 MAX_SIDE → 用取景框（若有）当先验找四角 → 生成缩略图。
    // prior 是归一化四角（TL,TR,BR,BL）：scan() 的新宿主直接给 quad，只有 frame 的旧宿主
    // 按轴对齐矩形换算，相册选图没有先验 → null。
    async function addFromBase64(base64, mime, prior) {
      if (!base64) {
        toast('这张图没有内容');
        return null;
      }
      try {
        const img = await loadImage('data:' + (mime || 'image/jpeg') + ';base64,' + base64);
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) {
          toast('这张图读不出尺寸');
          return null;
        }
        const size = fitSize(w, h, MAX_SIDE);
        const box = canvasOf(size.width, size.height);
        box.c2d.drawImage(img, 0, 0, size.width, size.height);
        let pixels = null;
        try {
          pixels = box.c2d.getImageData(0, 0, size.width, size.height);
        } catch (e) {
          releaseCanvas(box.canvas);
          toast('照片太大，这个机型的画布放不下');
          return null;
        }
        const url = box.canvas.toDataURL('image/jpeg', 0.92);
        releaseCanvas(box.canvas);
        const plain = { data: pixels.data, width: pixels.width, height: pixels.height };
        // 只有 scan / capture 会带先验；相册选图没有，为 null 时走全图检测
        const priorQuad = normalizeQuad(prior);
        const found = detectQuad(plain, { maxSide: MAX_SIDE, prior: priorQuad });
        const page = {
          id: state.nextId++,
          url: url,
          width: plain.width,
          height: plain.height,
          quad: found.quad,
          // 取景四角留着：之后「重新识别 / 用取景框」都回到这份人工意图，不会越修越偏
          prior: priorQuad,
          confidence: found.confidence == null ? (found.detected ? 0.7 : 0) : found.confidence,
          fromPrior: !!found.fromPrior,
          filter: state.prefs.filter,
          rotate: 0,
          watermark: { on: false, color: null },
          thumb: '',
        };
        // 首页缩略图也过一遍滤镜，和编辑页看到的保持一致（小图渲染很快）
        try {
          const small = downscaleImage(plain, 320);
          const th = renderPage(page, small, 320);
          page.thumb = imageDataToUrl(downscaleImage(th, 200), 0.72);
        } catch (_) {
          page.thumb = imageDataToUrl(downscaleImage(plain, 200), 0.72);
        }
        state.pages.push(page);
        state.activeId = page.id;
        srcCache.set(page.id, plain);
        renderHome();
        if (found.fromPrior) toast('按取景框定位，可进编辑页微调四角');
        else if (!found.detected) toast('没识别到纸张边缘，可以进编辑页手动拖四角');
        return page;
      } catch (e) {
        toastError('载入图片失败', e);
        return null;
      }
    }

    async function capture() {
      const cam = camera();
      if (!cam) {
        renderEntry();
        toast('这个版本没有相机接口，请用相册选图');
        return;
      }
      if (state.busy) return;
      // 有实时取景（scan）就用它：取景框既引导用户，也是拓展侧裁边的先验；
      // 老宿主没有 scan，退回 capture，行为与 1.0.x 一致。
      const canScan = typeof cam.scan === 'function';
      const canCapture = typeof cam.capture === 'function';
      try {
        // 宿主的 quality 是百分数（40–100），不是 0..1
        const args = { maxSide: MAX_SIDE, quality: 92 };
        let shot = null;
        let stopLive = null;
        if (canScan) {
          // 宿主支持串流（传 stream + 有 setGuide）时，由拓展自己分析预览帧、算纸边四边形，
          // 再经 camera.setGuide 画回取景页；老宿主（没有 setGuide）忽略 stream，走它自己的实现。
          const canGuide = typeof cam.setGuide === 'function';
          const canEvent = typeof window !== 'undefined' && window.antiSIT &&
            typeof window.antiSIT.on === 'function';
          let streamOptions = false;
          if (canGuide && canEvent) {
            let stopped = false;
            let busy = false;
            let missed = 0;
            let lastFrameAt = 0;
            const stabilizer = createQuadStabilizer();
            const guide = function (q) {
              if (stopped) return;
              try {
                const p = cam.setGuide({ quad: q });
                if (p && typeof p.catch === 'function') p.catch(function () {});
              } catch (_) {}
            };
            const handleFrame = function (ev) {
              if (stopped || busy || !ev || !ev.base64) return;
              const now = Date.now();
              if (now - lastFrameAt < 120) return;
              lastFrameAt = now;
              busy = true;
              loadImage('data:' + (ev.mime || 'image/jpeg') + ';base64,' + ev.base64)
                .then(function (img) {
                  if (stopped) return null;
                  const w = img.naturalWidth || img.width;
                  const h = img.naturalHeight || img.height;
                  if (!w || !h) return null;
                  let box = null;
                  try {
                    box = canvasOf(w, h);
                    box.c2d.drawImage(img, 0, 0, w, h);
                    const px = box.c2d.getImageData(0, 0, w, h);
                    const plain = { data: px.data, width: px.width, height: px.height };
                    releaseCanvas(box.canvas);
                    return detectQuadCore(plain, { maxSide: 320, minArea: 0.05 });
                  } catch (_) {
                    if (box) {
                      try { releaseCanvas(box.canvas); } catch (_) {}
                    }
                    return null;
                  }
                })
                .then(function (res) {
                  busy = false;
                  if (stopped) return;
                  const good = !!(res && res.quad && res.score >= 0.45 && res.support >= 0.35);
                  const smooth = stabilizer.update(good ? res.quad : null, Date.now());
                  if (smooth) {
                    missed = 0;
                    guide(smooth);
                  } else if (!good) {
                    missed += 1;
                    if (missed >= 2) guide(null);
                  }
                })
                .catch(function () { busy = false; });
            };
            let off = null;
            try {
              const ret = window.antiSIT.on('camera.frame', handleFrame);
              if (typeof ret === 'function') off = ret;
            } catch (_) {}
            stopLive = function () {
              if (stopped) return;
              // 先清空取景叠层上的检测框，再停掉订阅（guide 带 stopped 守卫，必须直接调）
              try {
                const p = cam.setGuide({ quad: null });
                if (p && typeof p.catch === 'function') p.catch(function () {});
              } catch (_) {}
              stopped = true;
              try { if (off) off(); } catch (_) {}
            };
            streamOptions = { maxSide: 320, intervalMs: 180 };
          }
          try {
            const scanArgs = { maxSide: MAX_SIDE, quality: 92, guide: 'a4' };
            if (streamOptions) scanArgs.stream = streamOptions;
            shot = await cam.scan(scanArgs);
          } catch (scanError) {
            // 原生内核没起来（宿主会回落到系统相机，甚至直接抛错）：
            // 有 capture 就再走一次老通路，别让用户点了拍照却卡在报错
            if (!canCapture) throw scanError;
            if (stopLive) { try { stopLive(); } catch (_) {} stopLive = null; }
            shot = await cam.capture(args);
          }
        } else {
          shot = await cam.capture(args);
        }
        if (stopLive) { try { stopLive(); } catch (_) {} stopLive = null; }
        if (!shot) {
          toast('已取消拍照');
          return;
        }
        // shot.quad（新宿主）优先，退到 shot.frame（旧宿主），都没有就当没有先验
        const page = await withBusy('正在处理照片', function () {
          return addFromBase64(shot.base64, shot.mime, priorFromScan(shot));
        });
        if (page) openEditor(page);
      } catch (e) {
        if (stopLive) { try { stopLive(); } catch (_) {} stopLive = null; }
        toastError('拍照失败', e);
      }
    }

    async function pickFromGallery() {
      if (state.busy) return;
      let picked = null;
      try {
        picked = await ctx.files.pick({ accept: ['image/*'], multiple: false, encoding: 'base64' });
      } catch (e) {
        toastError('选择图片失败', e);
        return;
      }
      const file = picked && picked.files && picked.files[0];
      if (!file) {
        toast('已取消选择');
        return;
      }
      if (!file.base64) {
        toast('这个文件读不出图片内容');
        return;
      }
      const page = await withBusy('正在处理照片', function () {
        return addFromBase64(file.base64, file.mime);
      });
      if (page) openEditor(page);
    }

    // ---------- 导出 ----------
    // 超 8MB 时按「先降质、再降分辨率」的顺序重试：降质不会糊字，降分辨率会。
    const ATTEMPTS = [
      { quality: 0.82, side: MAX_SIDE },
      { quality: 0.7, side: MAX_SIDE },
      { quality: 0.55, side: MAX_SIDE },
      { quality: 0.7, side: 1200 },
      { quality: 0.55, side: 1000 },
    ];

    function stamp() {
      const d = new Date();
      function two(n) { return n < 10 ? '0' + n : String(n); }
      return (
        d.getFullYear() + two(d.getMonth() + 1) + two(d.getDate()) + '-' +
        two(d.getHours()) + two(d.getMinutes())
      );
    }

    async function exportPdf() {
      if (!state.pages.length) {
        toast('还没有页面');
        return;
      }
      if (state.busy) return;
      const list = state.pages.slice();
      await withBusy('正在生成 PDF', async function () {
        try {
          let bytes = null;
          for (let attempt = 0; attempt < ATTEMPTS.length; attempt++) {
            const cfg = ATTEMPTS[attempt];
            const pages = [];
            for (let i = 0; i < list.length; i++) {
              overlayLabel.textContent = '正在处理第 ' + (i + 1) + ' / ' + list.length + ' 页';
              await frame();
              try {
                const src = await pageSource(list[i]);
                const out = renderPage(list[i], src, cfg.side);
                const enc = encodeJpeg(out, cfg.quality);
                pages.push({ jpeg: enc.bytes, width: out.width, height: out.height });
              } catch (e) {
                toastError('第 ' + (i + 1) + ' 页处理失败', e);
                return;
              }
            }
            const built = buildPdf(pages, { pageSize: 'a4' });
            if (built.length <= MAX_FILE_BYTES * 0.94) {
              bytes = built;
              break;
            }
            overlayLabel.textContent = '超过 8MB，正在降质重试';
            await frame();
          }
          if (!bytes) {
            toast('文件仍然超过 8MB，请先删掉几页再导出');
            return;
          }
          overlayLabel.textContent = '正在保存 PDF';
          await frame();
          const ok = await ctx.files.save({
            name: '扫描件-' + stamp() + '.pdf',
            mime: 'application/pdf',
            base64: bytesToBase64(bytes),
          });
          toast(ok ? '已保存 PDF' : '已取消保存');
        } catch (e) {
          toastError('导出 PDF 失败', e);
        } finally {
          srcCache.clear();
        }
      });
    }

    async function exportImages() {
      if (!state.pages.length) {
        toast('还没有页面');
        return;
      }
      if (state.busy) return;
      const list = state.pages.slice();
      await withBusy('正在生成图片', async function () {
        try {
          let saved = 0;
          for (let i = 0; i < list.length; i++) {
            const page = list[i];
            let done = false;
            for (let attempt = 0; attempt < ATTEMPTS.length && !done; attempt++) {
              const cfg = ATTEMPTS[attempt];
              overlayLabel.textContent = '正在处理第 ' + (i + 1) + ' / ' + list.length + ' 页';
              await frame();
              let enc;
              let out;
              try {
                const src = await pageSource(page);
                out = renderPage(page, src, cfg.side);
                enc = encodeJpeg(out, cfg.quality);
              } catch (e) {
                toastError('第 ' + (i + 1) + ' 页处理失败', e);
                return;
              }
              if (enc.bytes.length > MAX_FILE_BYTES * 0.94) continue;
              const seq = i + 1 < 10 ? '0' + (i + 1) : String(i + 1);
              overlayLabel.textContent = '正在保存第 ' + (i + 1) + ' / ' + list.length + ' 张';
              await frame();
              const ok = await ctx.files.save({
                name: '扫描件-' + seq + '.jpg',
                mime: 'image/jpeg',
                base64: enc.base64,
              });
              if (!ok) {
                toast('已取消保存');
                return;
              }
              saved += 1;
              done = true;
            }
            if (!done) toast('第 ' + (i + 1) + ' 页超过 8MB，已跳过');
          }
          if (saved) toast('已保存 ' + saved + ' 张图片');
        } catch (e) {
          toastError('导出图片失败', e);
        } finally {
          srcCache.clear();
        }
      });
    }

    // ---------- 偏好（上次用的滤镜 / 是否应用到所有页，存本机） ----------
    try {
      const saved = await ctx.storage.get('prefs');
      if (saved && typeof saved === 'object') {
        if (typeof saved.filter === 'string') {
          for (let i = 0; i < FILTERS.length; i++) {
            if (FILTERS[i].value === saved.filter) state.prefs.filter = saved.filter;
          }
        }
        if (typeof saved.applyAll === 'boolean') state.prefs.applyAll = saved.applyAll;
      }
    } catch (_) {}

    let prefsTimer = 0;
    function savePrefs() {
      if (prefsTimer) clearTimeout(prefsTimer);
      prefsTimer = setTimeout(function () {
        prefsTimer = 0;
        try {
          const p = ctx.storage.set('prefs', state.prefs);
          if (p && typeof p.catch === 'function') p.catch(function () {});
        } catch (_) {}
      }, 400);
    }

    // ---------- 编辑页（底部工具条：裁剪 / 滤镜 / 旋转 / 页面） ----------
    function openEditor(page) {
      state.activeId = page.id;
      renderHome();
      openEditors += 1;
      let disposed = false;
      let src = null;
      let preview = null;
      let picking = false;
      let dragIndex = -1;
      let rafId = 0;
      let previewTimer = 0;
      let thumbTimer = 0;
      let dispW = 0;
      let dispH = 0;
      let mode = 'filter';
      let applyAll = !!state.prefs.applyAll;
      if (typeof page.rotate !== 'number') page.rotate = 0;

      const canvas = document.createElement('canvas');
      canvas.className = 'ds-canvas';
      const c2d = canvas.getContext('2d', { willReadFrequently: true });

      const SVGNS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(SVGNS, 'svg');
      svg.setAttribute('class', 'ds-quad');
      const dim = document.createElementNS(SVGNS, 'path');
      dim.setAttribute('class', 'ds-quad-dim');
      svg.appendChild(dim);
      const poly = document.createElementNS(SVGNS, 'polygon');
      poly.setAttribute('class', 'ds-quad-line');
      svg.appendChild(poly);
      const handles = [];
      for (let i = 0; i < 4; i++) {
        const hit = document.createElementNS(SVGNS, 'circle');
        hit.setAttribute('class', 'ds-handle-hit');
        hit.setAttribute('r', '26');
        hit.setAttribute('data-i', String(i));
        const dot = document.createElementNS(SVGNS, 'circle');
        dot.setAttribute('class', 'ds-handle');
        dot.setAttribute('r', '9');
        svg.appendChild(hit);
        svg.appendChild(dot);
        handles.push({ hit: hit, dot: dot });
      }

      const canvasBox = K.el('div', { class: 'ds-canvas-box' }, [canvas, svg]);
      // 状态行：「怎么操作」+ 低干扰的补充后缀（如「· 自动识别 86%」「· 将应用到所有页」）
      const hintText = K.el('span', { class: 'ds-hint-text', text: '正在载入…' });
      const hintConf = K.el('span', { class: 'ds-hint-conf', text: '' });
      const hint = K.el('div', { class: 'ds-hint' }, [hintText, hintConf]);
      // 置信度不高时的一行提示：说清「可以自己拖」，不假装识别很准
      const tip = K.el('div', { class: 'ds-tip', text: '' });

      // 滤镜条：横向滚动，每个按钮带一张真实缩略预览
      const filterBar = K.el('div', { class: 'ds-filterbar' });
      const filterBtns = [];
      FILTERS.forEach(function (f) {
        const img = K.el('img', { class: 'ds-filter-thumb', alt: '', src: '' });
        const node = K.el('button', {
          type: 'button',
          class: 'ds-filter' + (page.filter === f.value ? ' active' : ''),
          onClick: function () { setFilter(f.value); },
        }, [img, K.el('span', { class: 'ds-filter-label', text: f.label })]);
        filterBtns.push({ value: f.value, node: node, img: img });
        filterBar.appendChild(node);
      });

      // 「应用到所有页」：仿 CamScanner 滤镜面板里的开关，默认只改当前页
      const applyAllInput = document.createElement('input');
      applyAllInput.type = 'checkbox';
      applyAllInput.checked = applyAll;
      applyAllInput.addEventListener('change', function () {
        applyAll = applyAllInput.checked;
        state.prefs.applyAll = applyAll;
        savePrefs();
        updateHint();
        toast(applyAll ? '之后选的滤镜会应用到所有页' : '之后只应用到当前页');
      });
      const applyAllRow = K.el('label', { class: 'ds-applyall' }, [
        K.el('span', { class: 'ds-applyall-text', text: '应用到所有页' }),
        K.el('span', { class: 'au-switch' }, [
          applyAllInput,
          K.el('span', { class: 'au-switch-track' }, K.el('span', { class: 'au-switch-thumb' })),
        ]),
      ]);

      // 去彩色笔迹 / 水印：保留取色那条路（黑、灰笔迹去不掉，文案据实写）
      const wmRow = K.switchRow({
        title: '去彩色笔迹 / 水印',
        desc: '只去掉取到色相附近的彩色像素；黑、灰笔迹请用「提亮 / 黑白 / 省墨」弱化',
        checked: !!(page.watermark && page.watermark.on && page.watermark.color),
        onChange: function (v) {
          if (!v) {
            page.watermark = { on: false, color: null };
            updateWatermark();
            schedulePreview(PREVIEW_DEBOUNCE);
            refreshThumbs();
            refreshThumbLater(page);
            return;
          }
          if (!page.watermark || !page.watermark.color) {
            togglePicking();
            return;
          }
          page.watermark.on = true;
          updateWatermark();
          schedulePreview(PREVIEW_DEBOUNCE);
          refreshThumbs();
          refreshThumbLater(page);
        },
      });
      const swatch = K.el('span', { class: 'ds-swatch' });
      const wmText = K.el('span', { class: 'ds-wm-text', text: '未取色' });
      const pickBtn = K.button('取色', { variant: 'ghost', class: 'au-btn--sm', onClick: togglePicking });
      const clearBtn = K.iconButton('trash', {
        label: '清除水印色',
        class: 'ds-wm-clear',
        onClick: clearWatermark,
      });
      const wmLine = K.el('div', { class: 'ds-wm-line' }, [swatch, wmText, pickBtn, clearBtn]);

      const filterPanel = K.el('div', { class: 'ds-panel ds-panel--filter' }, [
        filterBar,
        applyAllRow,
        K.card({ tight: true, children: [K.el('div', { class: 'ds-switch-box' }, [wmRow, wmLine])] }),
      ]);

      // 裁剪面板：自动切边 / 全图 / 用取景框（拍照时拖的框）
      const autoBtn = K.button('自动切边', { variant: 'soft', icon: 'refresh', onClick: redetect });
      const fullBtn = K.button('全图', { variant: 'soft', onClick: useFull });
      const priorBtn = K.button('用取景框', {
        variant: 'ghost',
        class: 'ds-prior-btn' + (page.prior ? ' ds-prior-btn--on' : ''),
        onClick: usePrior,
      });
      const cropPanel = K.el('div', { class: 'ds-panel ds-panel--crop' }, [
        K.el('div', { class: 'ds-crop-actions' }, [autoBtn, fullBtn, priorBtn]),
      ]);

      // 旋转面板：左 / 右 90°，显示当前方向
      const rotLabel = K.el('div', { class: 'ds-rot-label', text: '' });
      const rotLeft = K.button('左旋转 90°', { variant: 'soft', onClick: function () { rotatePage(page, -90); } });
      const rotRight = K.button('右旋转 90°', { variant: 'soft', onClick: function () { rotatePage(page, 90); } });
      const rotatePanel = K.el('div', { class: 'ds-panel ds-panel--rotate' }, [
        K.el('div', { class: 'ds-rot-actions' }, [rotLeft, rotRight]),
        rotLabel,
      ]);

      // 页面面板：切页 / 上移下移 / 旋转 / 删除
      const pagesPanel = K.el('div', { class: 'ds-panel ds-panel--pages' });

      // 底部工具条：裁剪 / 滤镜 / 旋转 / 页面
      function toolIcon(name) {
        const NS = 'http://www.w3.org/2000/svg';
        const svgEl = document.createElementNS(NS, 'svg');
        svgEl.setAttribute('viewBox', '0 0 24 24');
        svgEl.setAttribute('width', '21');
        svgEl.setAttribute('height', '21');
        svgEl.setAttribute('fill', 'none');
        svgEl.setAttribute('stroke', 'currentColor');
        svgEl.setAttribute('stroke-width', '1.8');
        svgEl.setAttribute('stroke-linecap', 'round');
        svgEl.setAttribute('stroke-linejoin', 'round');
        svgEl.setAttribute('aria-hidden', 'true');
        const paths = {
          crop: ['M6 3v15h15', 'M3 6h15v15'],
          filter: ['M4 5h16', 'M4 12h16', 'M4 19h16', 'M9 3v4', 'M15 10v4', 'M7 17v4'],
          rotate: ['M20 11a8 8 0 1 0-2.3 6.3', 'M20 5v6h-6'],
          pages: ['M8 3h8l4 4v14H8z', 'M16 3v4h4', 'M4 7v14h10'],
        };
        const list = paths[name] || paths.filter;
        for (let i = 0; i < list.length; i++) {
          const p = document.createElementNS(NS, 'path');
          p.setAttribute('d', list[i]);
          svgEl.appendChild(p);
        }
        return svgEl;
      }
      const TOOLS = [
        { mode: 'crop', label: '裁剪', icon: 'crop' },
        { mode: 'filter', label: '滤镜', icon: 'filter' },
        { mode: 'rotate', label: '旋转', icon: 'rotate' },
        { mode: 'pages', label: '页面', icon: 'pages' },
      ];
      const toolBtns = [];
      const toolbar = K.el('div', { class: 'ds-toolbar' });
      TOOLS.forEach(function (t) {
        const btn = K.el('button', { type: 'button', class: 'ds-tool', onClick: function () { setMode(t.mode); } }, [
          K.el('span', { class: 'ds-tool-icon' }, toolIcon(t.icon)),
          K.el('span', { class: 'ds-tool-label', text: t.label }),
        ]);
        toolBtns.push({ mode: t.mode, node: btn });
        toolbar.appendChild(btn);
      });

      const panelBox = K.el('div', { class: 'ds-panel-box' });
      const body = K.el('div', { class: 'ds-editor' }, [canvasBox, hint, tip, panelBox, toolbar]);

      const index = Math.max(0, state.pages.indexOf(page));
      const topBar = K.topbar({
        title: '第 ' + (index + 1) + ' 页',
        subtitle: page.width + '×' + page.height,
        onBack: function () { try { stack.close(); } catch (_) {} },
        actions: K.button('完成', { class: 'au-btn--sm', onClick: function () { try { stack.close(); } catch (_) {} } }),
      });

      const stack = ctx.ui.push({
        onPop: function () {
          disposed = true;
          openEditors -= 1;
          if (rafId) {
            try { cancelAnimationFrame(rafId); } catch (_) {}
            rafId = 0;
          }
          if (previewTimer) { clearTimeout(previewTimer); previewTimer = 0; }
          if (thumbTimer) { clearTimeout(thumbTimer); thumbTimer = 0; }
          try { window.removeEventListener('resize', onResize); } catch (_) {}
          try {
            // 缩略图统一交给渲染链按最新的四角 / 滤镜 / 旋转重算，避免存到裁剪页的旧预览
            refreshThumbLater(page);
          } catch (_) {}
          src = null;
          preview = null;
          renderHome();
        },
      });

      const editorPage = K.page({
        topbar: topBar,
        children: [body],
      });
      stack.root.appendChild(editorPage);

      function updateTopbar() {
        const t = topBar.querySelector('.au-topbar-title');
        const sub = topBar.querySelector('.au-topbar-sub');
        const at = Math.max(0, state.pages.indexOf(page));
        if (t) t.textContent = '第 ' + (at + 1) + ' 页';
        if (sub) sub.textContent = page.width + '×' + page.height;
      }

      function onResize() {
        layoutOverlay();
      }
      window.addEventListener('resize', onResize);

      async function getSrc() {
        if (!src) src = await pageSource(page);
        return src;
      }

      async function deleteThis() {
        const ok = await K.confirm({
          title: '删除这一页？',
          text: '只从这次的扫描里删掉，不影响相册里的原图',
          confirmText: '删除',
          danger: true,
        });
        if (!ok) return;
        const at = state.pages.indexOf(page);
        if (at >= 0) {
          srcCache.delete(page.id);
          state.pages.splice(at, 1);
          if (state.activeId === page.id) {
            const next = state.pages[Math.min(at, state.pages.length - 1)];
            state.activeId = next ? next.id : 0;
          }
        }
        try { stack.close(); } catch (_) {}
      }

      async function removeOther(p) {
        const ok = await K.confirm({
          title: '删除这一页？',
          text: '只从这次的扫描里删掉，不影响相册里的原图',
          confirmText: '删除',
          danger: true,
        });
        if (!ok || disposed) return;
        const at = state.pages.indexOf(p);
        if (at < 0) return;
        srcCache.delete(p.id);
        state.pages.splice(at, 1);
        renderHome();
        renderPagesPanel();
        updateTopbar();
      }

      function switchTo(p) {
        if (!p || p.id === page.id) return;
        try { stack.close(); } catch (_) {}
        openEditor(p);
      }

      async function redetect() {
        try {
          await withBusy('正在自动切边', async function () {
            const source = await getSrc();
            const found = detectQuad(source, { maxSide: MAX_SIDE, prior: page.prior });
            page.quad = found.quad;
            page.confidence = found.confidence == null ? 0 : found.confidence;
            page.fromPrior = !!found.fromPrior;
            if (mode === 'crop') drawCropView();
            else schedulePreview(0);
            paintOverlay();
            updateTip();
            updateHint();
            refreshThumbs();
            refreshThumbLater(page);
            toast(found.fromPrior ? '没找到纸边，先按取景框处理' : found.detected ? '已自动切边' : '没找到纸张边缘，先按整幅处理');
          });
        } catch (e) {
          toastError('识别失败', e);
        }
      }

      function useFull() {
        page.quad = fullFrameQuad();
        page.confidence = 0;
        page.fromPrior = false;
        if (mode === 'crop') drawCropView();
        else schedulePreview(0);
        paintOverlay();
        updateTip();
        updateHint();
        refreshThumbs();
        refreshThumbLater(page);
        toast('已框选全图');
      }

      function usePrior() {
        if (!page.prior) {
          toast('这一页没有取景框');
          return;
        }
        page.quad = page.prior.map(function (p) { return [p[0], p[1]]; });
        page.confidence = 0.35;
        page.fromPrior = true;
        if (mode === 'crop') drawCropView();
        else schedulePreview(0);
        paintOverlay();
        updateTip();
        updateHint();
        refreshThumbs();
        refreshThumbLater(page);
        toast('已恢复拍照时的取景框');
      }

      function updateRotateUI() {
        rotLabel.textContent = '当前方向：' + (page.rotate || 0) + '°';
      }

      function rotatePage(p, delta) {
        p.rotate = (((Number(p.rotate) || 0) + delta) % 360 + 360) % 360;
        if (p === page) {
          if (mode === 'crop') drawCropView();
          else schedulePreview(0);
          refreshThumbs();
        }
        updateRotateUI();
        refreshThumbLater(p);
        if (mode === 'pages') renderPagesPanel();
      }

      function setFilter(value) {
        if (page.filter === value) return;
        page.filter = value;
        state.prefs.filter = value;
        savePrefs();
        for (let i = 0; i < filterBtns.length; i++) {
          filterBtns[i].node.classList.toggle('active', filterBtns[i].value === value);
        }
        if (applyAll) {
          for (let i = 0; i < state.pages.length; i++) {
            const p = state.pages[i];
            if (p.id === page.id) continue;
            p.filter = value;
            refreshThumbLater(p);
          }
          toast('已应用到所有页：' + filterLabel(value));
        }
        if (mode === 'filter') schedulePreview(PREVIEW_DEBOUNCE);
        refreshThumbs();
        if (mode === 'pages') renderPagesPanel();
      }

      // 置信度后缀：给具体百分比，不做「很准 / 一般」这种没有依据的分级。
      function confidenceSuffix() {
        const c = clamp(page.confidence, 0, 1);
        if (page.fromPrior) return '取景框 ' + Math.round(c * 100) + '%';
        if (!(c > 0)) return '未识别到纸边';
        return '自动识别 ' + Math.round(c * 100) + '%';
      }

      function updateHint() {
        let text = '';
        let suffix = '';
        if (mode === 'crop') {
          text = '拖动四角对准纸张边缘';
          suffix = confidenceSuffix();
        } else if (mode === 'filter') {
          text = picking ? '点按预览里的水印颜色' : '选择一个滤镜，缩略图实时预览';
          if (applyAll) suffix = '将应用到所有页';
        } else if (mode === 'rotate') {
          text = '旋转整页方向，裁剪结果一起转';
        } else {
          text = '调整页面顺序，或旋转、删除、切换页面';
        }
        hintText.textContent = text;
        hintConf.textContent = suffix ? '· ' + suffix : '';
      }

      function updateTip() {
        // <55% 时压一行提示：承认不准，并告诉用户下一步该干什么
        let text = '';
        if (mode === 'crop') {
          const low = !(page.confidence >= 0.55);
          if (page.fromPrior) text = '没找到纸边，先按取景框裁剪；可拖动四角微调';
          else if (low) text = '自动识别不太准，可拖动四角微调';
        }
        tip.textContent = text;
        tip.classList.toggle('show', !!text);
      }

      function drawPreview() {
        if (disposed || !src) return;
        // 拖动时降到 460px 跟手，松手后回到 880px 看细节
        const limit = dragIndex >= 0 ? PREVIEW_FAST : PREVIEW_SIDE;
        if (picking) {
          // 取色时必须看原色：滤镜会把水印颜色提前抹掉
          let work = downscaleImage(src, limit);
          const px = quadToPixels(page.quad, work.width, work.height);
          const size = quadOutputSize(px);
          const scale = Math.min(1, limit / Math.max(size.width, size.height));
          const outW = Math.max(8, Math.round(size.width * scale));
          const outH = Math.max(8, Math.round(size.height * scale));
          preview = warpPerspective(work, px, outW, outH);
          if (page.rotate) preview = rotateImage(preview, page.rotate);
        } else {
          preview = renderPage(page, src, limit);
        }
        paint(preview);
      }

      // 裁剪模式看原图 + 四角手柄（框外压暗由 CSS / 遮罩负责），跟 CamScanner 的裁剪页一致
      function drawCropView() {
        if (disposed || !src) return;
        paint(downscaleImage(src, 1200));
      }

      function paint(img) {
        if (!c2d) {
          toast('画布不可用');
          return;
        }
        try {
          canvas.width = img.width;
          canvas.height = img.height;
          const id = c2d.createImageData(img.width, img.height);
          id.data.set(img.data);
          c2d.putImageData(id, 0, 0);
        } catch (e) {
          toastError('预览画布内存不足', e);
          return;
        }
        layoutOverlay();
      }

      function layoutOverlay() {
        const rect = canvas.getBoundingClientRect();
        dispW = rect.width;
        dispH = rect.height;
        if (!dispW || !dispH) return;
        svg.setAttribute('viewBox', '0 0 ' + dispW + ' ' + dispH);
        svg.style.width = dispW + 'px';
        svg.style.height = dispH + 'px';
        paintOverlay();
      }

      function paintOverlay() {
        if (!dispW || !dispH) return;
        const pts = page.quad.map(function (p) {
          return [clamp(p[0], 0, 1) * dispW, clamp(p[1], 0, 1) * dispH];
        });
        poly.setAttribute('points', pts.map(function (p) {
          return p[0].toFixed(1) + ',' + p[1].toFixed(1);
        }).join(' '));
        // 框外压暗：外框整幅 + 内框四角多边形（evenodd 挖空）
        if (dim) {
          const ring = 'M0 0H' + dispW + 'V' + dispH + 'H0Z M' + pts.map(function (p) {
            return p[0].toFixed(1) + ' ' + p[1].toFixed(1);
          }).join(' L') + 'Z';
          dim.setAttribute('d', ring);
        }
        handles.forEach(function (h, i) {
          h.hit.setAttribute('cx', pts[i][0].toFixed(1));
          h.hit.setAttribute('cy', pts[i][1].toFixed(1));
          h.dot.setAttribute('cx', pts[i][0].toFixed(1));
          h.dot.setAttribute('cy', pts[i][1].toFixed(1));
        });
      }

      // 连续改参数（拖四角 / 连点滤镜）合并成一次重算：>=120ms 的 debounce，
      // 拖动传 0 走下一帧，跟手优先。
      function schedulePreview(delay) {
        if (disposed) return;
        const wait = delay == null ? PREVIEW_DEBOUNCE : delay;
        if (previewTimer) {
          clearTimeout(previewTimer);
          previewTimer = 0;
        }
        if (!wait) {
          rafDraw();
          return;
        }
        previewTimer = setTimeout(function () {
          previewTimer = 0;
          rafDraw();
        }, wait);
      }

      function rafDraw() {
        if (disposed || rafId) return;
        rafId = requestAnimationFrame(function () {
          rafId = 0;
          if (disposed) return;
          try {
            if (mode === 'crop') drawCropView();
            else drawPreview();
          } catch (e) {
            toastError('预览失败', e);
          }
        });
      }

      // 滤镜缩略图：在 260px 小图上各跑一遍整条链；比纯文字直观，
      // 也能提前看到「黑白 / 省墨会不会把字吃糊」。
      function buildThumbs() {
        if (disposed || !src) return;
        try {
          const small = downscaleImage(src, 260);
          for (let i = 0; i < filterBtns.length; i++) {
            const btn = filterBtns[i];
            const out = renderPage(
              {
                quad: page.quad,
                filter: btn.value,
                rotate: page.rotate,
                watermark: page.watermark,
              },
              small,
              220,
            );
            btn.img.src = imageDataToUrl(downscaleImage(out, 96), 0.7);
          }
        } catch (_) {
          // 缩略图失败不影响主流程：留着上一版
        }
      }

      function refreshThumbs(delay) {
        if (disposed) return;
        if (thumbTimer) {
          clearTimeout(thumbTimer);
          thumbTimer = 0;
        }
        thumbTimer = setTimeout(function () {
          thumbTimer = 0;
          buildThumbs();
        }, delay == null ? PREVIEW_DEBOUNCE : delay);
      }

      function updateWatermark() {
        const color = page.watermark && page.watermark.color;
        const on = !!(page.watermark && page.watermark.on && color);
        const wmInput = wmRow.querySelector('input');
        if (wmInput) wmInput.checked = on;
        if (color) {
          swatch.classList.add('ds-swatch--on');
          swatch.style.background = 'rgb(' + color.r + ', ' + color.g + ', ' + color.b + ')';
          wmText.textContent = 'rgb(' + color.r + ', ' + color.g + ', ' + color.b + ')';
        } else {
          swatch.classList.remove('ds-swatch--on');
          swatch.style.background = '';
          wmText.textContent = '未取色';
        }
        clearBtn.disabled = !color;
        const label = pickBtn.querySelector('span');
        const text = picking ? '取消取色' : (color ? '重取' : '取色');
        if (label) label.textContent = text;
        else pickBtn.textContent = text;
        updateHint();
      }

      function clearWatermark() {
        page.watermark = { on: false, color: null };
        picking = false;
        updateWatermark();
        schedulePreview(PREVIEW_DEBOUNCE);
        refreshThumbs();
        refreshThumbLater(page);
      }

      function togglePicking() {
        picking = !picking;
        // 取色必须在滤镜预览上看原色：从别的工具页点「取色」先切回滤镜
        if (picking && mode !== 'filter') setMode('filter');
        updateWatermark();
        schedulePreview(0);
      }

      function renderPagesPanel() {
        pagesPanel.replaceChildren();
        const list = K.el('div', { class: 'ds-page-list' });
        state.pages.forEach(function (p, i) {
          const thumbImg = K.el('img', { class: 'ds-page-thumb', alt: '', src: p.thumb || '' });
          const title = K.el('div', { class: 'ds-page-title', text: '第 ' + (i + 1) + ' 页' + (p.id === page.id ? ' · 当前' : '') });
          const desc = K.el('div', {
            class: 'ds-page-desc',
            text: filterLabel(p.filter) + ((p.rotate || 0) ? ' · ' + p.rotate + '°' : '') + ' · ' + p.width + '×' + p.height,
          });
          const main = K.el('div', { class: 'ds-page-main', role: p.id === page.id ? null : 'button', tabindex: p.id === page.id ? null : '0' }, [
            thumbImg,
            K.el('div', { class: 'ds-page-info' }, [title, desc]),
          ]);
          if (p.id !== page.id) {
            main.addEventListener('click', function () { switchTo(p); });
          }
          const upBtn = K.el('button', {
            type: 'button',
            class: 'ds-page-act',
            'aria-label': '上移第 ' + (i + 1) + ' 页',
            text: '↑',
            disabled: i === 0,
            onClick: function () {
              if (i <= 0) return;
              state.pages[i] = state.pages[i - 1];
              state.pages[i - 1] = p;
              renderHome();
              renderPagesPanel();
              updateTopbar();
            },
          });
          const downBtn = K.el('button', {
            type: 'button',
            class: 'ds-page-act',
            'aria-label': '下移第 ' + (i + 1) + ' 页',
            text: '↓',
            disabled: i === state.pages.length - 1,
            onClick: function () {
              if (i >= state.pages.length - 1) return;
              state.pages[i] = state.pages[i + 1];
              state.pages[i + 1] = p;
              renderHome();
              renderPagesPanel();
              updateTopbar();
            },
          });
          const rotBtn = K.el('button', {
            type: 'button',
            class: 'ds-page-act',
            'aria-label': '旋转第 ' + (i + 1) + ' 页',
            onClick: function () { rotatePage(p, 90); },
          }, K.icon('refresh', 15));
          const delBtn = K.el('button', {
            type: 'button',
            class: 'ds-page-act ds-page-act--danger',
            'aria-label': '删除第 ' + (i + 1) + ' 页',
            onClick: function () {
              if (p.id === page.id) deleteThis();
              else removeOther(p);
            },
          }, K.icon('trash', 15));
          list.appendChild(K.el('div', { class: 'ds-page-row' + (p.id === page.id ? ' ds-page-row--active' : '') }, [
            main,
            K.el('div', { class: 'ds-page-acts' }, [upBtn, downBtn, rotBtn, delBtn]),
          ]));
        });
        pagesPanel.appendChild(list);
      }

      function setMode(next) {
        if (next) mode = next;
        for (let i = 0; i < toolBtns.length; i++) {
          toolBtns[i].node.classList.toggle('active', toolBtns[i].mode === mode);
        }
        canvasBox.classList.toggle('ds-crop-mode', mode === 'crop');
        const panels = { crop: cropPanel, filter: filterPanel, rotate: rotatePanel, pages: pagesPanel };
        panelBox.replaceChildren(panels[mode] || filterPanel);
        if (mode === 'pages') renderPagesPanel();
        updateHint();
        updateTip();
        if (src) {
          if (mode === 'crop') drawCropView();
          else schedulePreview(0);
        }
      }

      svg.addEventListener('pointerdown', function (e) {
        if (mode !== 'crop') return;
        const target = e.target;
        const raw = target && target.getAttribute ? target.getAttribute('data-i') : null;
        const i = raw == null ? -1 : Number(raw);
        if (!(i >= 0 && i < 4)) return;
        dragIndex = i;
        try { svg.setPointerCapture(e.pointerId); } catch (_) {}
        if (e.preventDefault) e.preventDefault();
      });

      svg.addEventListener('pointermove', function (e) {
        if (mode !== 'crop' || dragIndex < 0) return;
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const nx = clamp((e.clientX - rect.left) / rect.width, 0, 1);
        const ny = clamp((e.clientY - rect.top) / rect.height, 0, 1);
        page.quad[dragIndex] = [nx, ny];
        paintOverlay();
        if (e.preventDefault) e.preventDefault();
      });

      function endDrag() {
        if (dragIndex < 0) return;
        dragIndex = -1;
        // 松手后刷新缩略图与提示；切回滤镜时再按新四角重算预览
        updateTip();
        updateHint();
        refreshThumbs();
        refreshThumbLater(page);
      }
      svg.addEventListener('pointerup', endDrag);
      svg.addEventListener('pointercancel', endDrag);

      canvas.addEventListener('click', function (e) {
        if (!picking || !preview || mode !== 'filter') return;
        try {
          const rect = canvas.getBoundingClientRect();
          if (!rect.width || !rect.height) return;
          const x = ((e.clientX - rect.left) / rect.width) * preview.width;
          const y = ((e.clientY - rect.top) / rect.height) * preview.height;
          const color = pickColorAt(preview, x, y, 4);
          if (!color.picked || color.v < 0.22 || color.s < 0.2) {
            toast('这个点没有可去掉的彩色');
            return;
          }
          page.watermark = { on: true, color: color };
          picking = false;
          updateWatermark();
          schedulePreview(PREVIEW_DEBOUNCE);
          refreshThumbs();
          refreshThumbLater(page);
          toast('已取色 rgb(' + color.r + ', ' + color.g + ', ' + color.b + ')');
        } catch (err) {
          toastError('取色失败', err);
        }
      });

      updateRotateUI();
      updateWatermark();
      setMode('filter');
      (async function start() {
        try {
          await getSrc();
          if (disposed) return;
          if (mode === 'crop') drawCropView();
          else drawPreview();
          buildThumbs();
          updateWatermark();
        } catch (e) {
          hintText.textContent = '这一页载入失败';
          hintConf.textContent = '';
          toastError('打开这一页失败', e);
        }
      })();
    }
    ctx.effect(function () {
      return function () {
        try {
          if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        } catch (_) {}
        srcCache.clear();
      };
    }, 'docscan.cleanup');
  },
};

export default DocScanPlugin;

export {
  MAX_SIDE,
  A4_W,
  A4_H,
  clamp,
  makeImage,
  copyImage,
  grayImage,
  sobelMagnitude,
  otsuThreshold,
  percentile,
  percentileFloat,
  medianValue,
  boxBlurIntegral,
  bilinearGrid,
  downscaleImage,
  orderQuad,
  quadArea,
  quadMinSide,
  isConvexQuad,
  quadIsDegenerate,
  fullFrameQuad,
  quadToPixels,
  quadOutputSize,
  solveHomography,
  warpPerspective,
  dilateMask,
  labelComponents,
  componentBoundary,
  convexHull,
  refineQuad,
  pointSegmentDistance,
  fitLineNormal,
  intersectLines,
  fitQuadFromLines,
  detectQuad,
  detectQuadCore,
  detectQuadScales,
  blendQuads,
  normalizeQuad,
  normalizeRect,
  priorFromScan,
  priorArg,
  expandRect,
  expandQuadRect,
  quadBounds,
  rectToQuad,
  cropRect,
  polygonSignedArea,
  clipConvexPolygon,
  quadIoU,
  hullQuadAxis,
  hullQuadDiamond,
  hullQuads,
  edgeSupport,
  erodeMask,
  largestComponentKeep,
  sampleMag,
  snapQuadToEdges,
  candidatesFromBoundary,
  brightRegionCandidates,
  blockPercentileGrid,
  median3x3,
  removeShadow,
  enhanceImage,
  sauvolaBinarize,
  hsvInto,
  sat8Of,
  rgbToHsv,
  hueDistance,
  pickColorAt,
  removeColorInk,
  brightenPaper,
  rotateImage,
  sharpenImage,
  grayscaleImage,
  applyFilter,
  decodeBase64ToBytes,
  bytesToBase64,
  buildPdf,
  createQuadStabilizer,
  renderPage,
};
