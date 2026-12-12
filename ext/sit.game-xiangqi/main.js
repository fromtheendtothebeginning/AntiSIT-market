/*! 中国象棋 for AntiSIT — Cordis extension.
 * 单文件入口：完整走子规则 + 本地 AI + 复用 ctx.couple 的局域网直连。
 * 不依赖任何外部资源；联机时只交换棋步，不经过服务器。
 */

const RED = 0;
const BLACK = 1;
const EMPTY = 0;

const KING = 1;
const ADVISOR = 2;
const ELEPHANT = 3;
const HORSE = 4;
const ROOK = 5;
const CANNON = 6;
const PAWN = 7;

const INIT_FEN = 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR';

const GLYPHS = {
  [1]: '帅', [2]: '仕', [3]: '相', [4]: '马', [5]: '车', [6]: '炮', [7]: '兵',
  [9]: '将', [10]: '士', [11]: '象', [12]: '马', [13]: '车', [14]: '炮', [15]: '卒',
};

const FEN_CHARS = {
  K: 1, A: 2, B: 3, N: 4, R: 5, C: 6, P: 7,
  k: 9, a: 10, b: 11, n: 12, r: 13, c: 14, p: 15,
};

const pieceColor = (p) => (p >= 9 ? BLACK : RED);
const pieceType = (p) => (p >= 9 ? p - 8 : p);
const isRed = (p) => p >= 1 && p <= 7;
const isBlack = (p) => p >= 9 && p <= 15;

function initialBoard() {
  const board = new Array(90).fill(EMPTY);
  const rows = INIT_FEN.split('/');
  for (let r = 0; r < 10; r++) {
    let c = 0;
    for (const ch of rows[r]) {
      const digit = Number(ch);
      if (!Number.isNaN(digit) && ch !== ' ') {
        c += digit;
      } else {
        board[r * 9 + c] = FEN_CHARS[ch];
        c++;
      }
    }
  }
  return board;
}

function inPalace(color, row, col) {
  if (col < 3 || col > 5) return false;
  return color === RED ? row >= 7 && row <= 9 : row >= 0 && row <= 2;
}

function onOwnSide(color, row) {
  return color === RED ? row >= 5 : row <= 4;
}

function crossedRiver(color, row) {
  return color === RED ? row <= 4 : row >= 5;
}

function pseudoTargets(board, from) {
  const piece = board[from];
  const color = pieceColor(piece);
  const type = pieceType(piece);
  const row = Math.floor(from / 9);
  const col = from % 9;
  const out = [];

  const add = (r, c) => {
    if (r < 0 || r > 9 || c < 0 || c > 8) return;
    const index = r * 9 + c;
    const target = board[index];
    if (target !== EMPTY && pieceColor(target) === color) return;
    out.push(index);
  };

  if (type === KING) {
    for (const [dr, dc] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const r = row + dr;
      const c = col + dc;
      if (inPalace(color, r, c)) add(r, c);
    }
    // 飞将
    for (let r = row + (color === RED ? -1 : 1); r >= 0 && r <= 9; r += color === RED ? -1 : 1) {
      const index = r * 9 + col;
      const target = board[index];
      if (target === EMPTY) continue;
      if (target === (color === RED ? 9 : 1)) out.push(index);
      break;
    }
  } else if (type === ADVISOR) {
    for (const [dr, dc] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const r = row + dr;
      const c = col + dc;
      if (inPalace(color, r, c)) add(r, c);
    }
  } else if (type === ELEPHANT) {
    for (const [dr, dc] of [[2, 2], [2, -2], [-2, 2], [-2, -2]]) {
      const r = row + dr;
      const c = col + dc;
      if (r < 0 || r > 9 || c < 0 || c > 8) continue;
      if (!onOwnSide(color, r)) continue;
      if (board[(row + dr / 2) * 9 + (col + dc / 2)] !== EMPTY) continue;
      add(r, c);
    }
  } else if (type === HORSE) {
    for (const [dr, dc] of [[-2, -1], [-2, 1], [2, -1], [2, 1], [-1, -2], [1, -2], [-1, 2], [1, 2]]) {
      const r = row + dr;
      const c = col + dc;
      if (r < 0 || r > 9 || c < 0 || c > 8) continue;
      const legRow = row + (Math.abs(dr) === 2 ? dr / 2 : 0);
      const legCol = col + (Math.abs(dc) === 2 ? dc / 2 : 0);
      if (board[legRow * 9 + legCol] !== EMPTY) continue;
      add(r, c);
    }
  } else if (type === ROOK) {
    for (const [dr, dc] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      let r = row + dr;
      let c = col + dc;
      while (r >= 0 && r <= 9 && c >= 0 && c <= 8) {
        const index = r * 9 + c;
        const target = board[index];
        if (target === EMPTY) {
          out.push(index);
        } else {
          if (pieceColor(target) !== color) out.push(index);
          break;
        }
        r += dr;
        c += dc;
      }
    }
  } else if (type === CANNON) {
    for (const [dr, dc] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      let r = row + dr;
      let c = col + dc;
      let screen = false;
      while (r >= 0 && r <= 9 && c >= 0 && c <= 8) {
        const index = r * 9 + c;
        const target = board[index];
        if (!screen) {
          if (target === EMPTY) out.push(index);
          else screen = true;
        } else if (target !== EMPTY) {
          if (pieceColor(target) !== color) out.push(index);
          break;
        }
        r += dr;
        c += dc;
      }
    }
  } else if (type === PAWN) {
    const forward = color === RED ? -1 : 1;
    add(row + forward, col);
    if (crossedRiver(color, row)) {
      add(row, col - 1);
      add(row, col + 1);
    }
  }
  return out;
}

function clearPath(board, fromRow, fromCol, toRow, toCol) {
  if (fromRow !== toRow && fromCol !== toCol) return false;
  const stepRow = Math.sign(toRow - fromRow);
  const stepCol = Math.sign(toCol - fromCol);
  let r = fromRow + stepRow;
  let c = fromCol + stepCol;
  while (r !== toRow || c !== toCol) {
    if (board[r * 9 + c] !== EMPTY) return false;
    r += stepRow;
    c += stepCol;
  }
  return true;
}

function piecesBetween(board, fromRow, fromCol, toRow, toCol) {
  if (fromRow !== toRow && fromCol !== toCol) return -1;
  const stepRow = Math.sign(toRow - fromRow);
  const stepCol = Math.sign(toCol - fromCol);
  let count = 0;
  let r = fromRow + stepRow;
  let c = fromCol + stepCol;
  while (r !== toRow || c !== toCol) {
    if (board[r * 9 + c] !== EMPTY) count++;
    r += stepRow;
    c += stepCol;
  }
  return count;
}

function attacks(board, from, to) {
  const piece = board[from];
  const color = pieceColor(piece);
  const type = pieceType(piece);
  const fromRow = Math.floor(from / 9);
  const fromCol = from % 9;
  const toRow = Math.floor(to / 9);
  const toCol = to % 9;
  const dr = toRow - fromRow;
  const dc = toCol - fromCol;

  if (type === KING) {
    if (Math.abs(dr) + Math.abs(dc) === 1) return true;
    if (dc === 0) {
      const target = board[to];
      if (target !== (color === RED ? 9 : 1)) return false;
      const step = dr > 0 ? 1 : -1;
      for (let r = fromRow + step; r !== toRow; r += step) {
        if (board[r * 9 + fromCol] !== EMPTY) return false;
      }
      return true;
    }
    return false;
  }
  if (type === ADVISOR) return Math.abs(dr) === 1 && Math.abs(dc) === 1;
  if (type === ELEPHANT) {
    if (Math.abs(dr) !== 2 || Math.abs(dc) !== 2) return false;
    if (!onOwnSide(color, toRow)) return false;
    return board[(fromRow + dr / 2) * 9 + (fromCol + dc / 2)] === EMPTY;
  }
  if (type === HORSE) {
    if (!((Math.abs(dr) === 2 && Math.abs(dc) === 1) || (Math.abs(dr) === 1 && Math.abs(dc) === 2))) return false;
    const legRow = fromRow + (Math.abs(dr) === 2 ? dr / 2 : 0);
    const legCol = fromCol + (Math.abs(dc) === 2 ? dc / 2 : 0);
    return board[legRow * 9 + legCol] === EMPTY;
  }
  if (type === ROOK) {
    if (dr !== 0 && dc !== 0) return false;
    return clearPath(board, fromRow, fromCol, toRow, toCol);
  }
  if (type === CANNON) {
    if (dr !== 0 && dc !== 0) return false;
    return piecesBetween(board, fromRow, fromCol, toRow, toCol) === 1;
  }
  if (type === PAWN) {
    const forward = color === RED ? -1 : 1;
    if (dr === forward && dc === 0) return true;
    return crossedRiver(color, fromRow) && dr === 0 && Math.abs(dc) === 1;
  }
  return false;
}

function inCheck(board, color) {
  const king = board.indexOf(color === RED ? 1 : 9);
  if (king < 0) return true;
  for (let from = 0; from < 90; from++) {
    const piece = board[from];
    if (piece === EMPTY || pieceColor(piece) === color) continue;
    if (attacks(board, from, king)) return true;
  }
  return false;
}

function applyRaw(board, from, to) {
  const captured = board[to];
  board[to] = board[from];
  board[from] = EMPTY;
  return captured;
}

function undoRaw(board, from, to, captured) {
  board[from] = board[to];
  board[to] = captured;
}

function isLegalMove(board, side, from, to) {
  const piece = board[from];
  if (piece === EMPTY || pieceColor(piece) !== side) return false;
  if (!pseudoTargets(board, from).includes(to)) return false;
  const captured = applyRaw(board, from, to);
  const ok = !inCheck(board, side);
  undoRaw(board, from, to, captured);
  return ok;
}

function legalTargets(board, side, from) {
  const piece = board[from];
  if (piece === EMPTY || pieceColor(piece) !== side) return [];
  return pseudoTargets(board, from).filter((to) => isLegalMove(board, side, from, to));
}

function legalMoves(board, side) {
  const out = [];
  for (let from = 0; from < 90; from++) {
    const piece = board[from];
    if (piece === EMPTY || pieceColor(piece) !== side) continue;
    for (const to of pseudoTargets(board, from)) {
      if (isLegalMove(board, side, from, to)) out.push({ f: from, to, cap: board[to], piece });
    }
  }
  return out;
}

// ── 搜索 ─────────────────────────────────────────────

const VALUES = { 1: 10000, 2: 200, 3: 200, 4: 400, 5: 900, 6: 450, 7: 100 };

function evaluate(board, side) {
  let score = 0;
  for (let sq = 0; sq < 90; sq++) {
    const piece = board[sq];
    if (piece === EMPTY) continue;
    const color = pieceColor(piece);
    const type = pieceType(piece);
    let value = VALUES[type] || 0;
    let row = Math.floor(sq / 9);
    let col = sq % 9;
    if (color === BLACK) {
      row = 9 - row;
      col = 8 - col;
    }
    if (type === PAWN) {
      if (row < 5) value += (5 - row) * 12 + (col === 4 ? 8 : 0);
    } else if (type === HORSE) {
      value += (4 - Math.abs(col - 4)) * 6 + (row <= 4 ? 8 : 0);
    } else if (type === CANNON) {
      value += (4 - Math.abs(col - 4)) * 4 + (row <= 4 ? 6 : 0);
    }
    score += color === RED ? value : -value;
  }
  score += side === RED ? 4 : -4;
  return side === RED ? score : -score;
}

function search(board, side, depth, alpha, beta, ply) {
  if (depth <= 0) return evaluate(board, side);
  const moves = legalMoves(board, side);
  if (moves.length === 0) return -30000 + ply;
  moves.sort((a, b) => (b.cap ? VALUES[pieceType(b.cap)] : 0) - (a.cap ? VALUES[pieceType(a.cap)] : 0));
  let best = -Infinity;
  for (const move of moves) {
    const captured = applyRaw(board, move.f, move.to);
    const score = -search(board, 1 - side, depth - 1, -beta, -alpha, ply + 1);
    undoRaw(board, move.f, move.to, captured);
    if (score > best) best = score;
    if (score > alpha) alpha = score;
    if (alpha >= beta) break;
  }
  return best;
}

function chooseAiMove(board, side, depth, randomize) {
  const moves = legalMoves(board, side);
  if (moves.length === 0) return null;
  if (randomize && Math.random() < 0.25) {
    return moves[Math.floor(Math.random() * moves.length)];
  }
  moves.sort((a, b) => (b.cap ? VALUES[pieceType(b.cap)] : 0) - (a.cap ? VALUES[pieceType(a.cap)] : 0));
  let best = moves[0];
  let bestScore = -Infinity;
  let alpha = -Infinity;
  for (const move of moves) {
    const captured = applyRaw(board, move.f, move.to);
    const score = -search(board, 1 - side, depth - 1, -Infinity, -alpha, 1);
    undoRaw(board, move.f, move.to, captured);
    if (score > bestScore) {
      bestScore = score;
      best = move;
    }
    if (score > alpha) alpha = score;
  }
  return best;
}

// ── 对局状态 ─────────────────────────────────────────

let board = initialBoard();
let side = RED;
let selected = null;
let targets = [];
let lastMove = null;
let result = null;
let history = [];

function resetGame() {
  board = initialBoard();
  side = RED;
  selected = null;
  targets = [];
  lastMove = null;
  result = null;
  history = [];
}

function cloneState() {
  return { board: board.slice(), side, lastMove };
}

function restoreState(snapshot) {
  board = snapshot.board.slice();
  side = snapshot.side;
  lastMove = snapshot.lastMove;
  selected = null;
  targets = [];
}

function applyMove(from, to) {
  if (result) return false;
  if (!isLegalMove(board, side, from, to)) return false;
  history.push(cloneState());
  const captured = applyRaw(board, from, to);
  side = 1 - side;
  lastMove = { f: from, to, cap: captured };
  if (legalMoves(board, side).length === 0) {
    result = side === RED ? 'black' : 'red';
  }
  selected = null;
  targets = [];
  return true;
}

// ── 界面 ─────────────────────────────────────────────

const ROOT_HTML = `<div class="xq">
  <div class="xq-head">
    <div>
      <div class="xq-title">中国象棋</div>
      <div class="xq-sub" id="xq-sub">人机对弈 · 离线</div>
    </div>
    <div class="xq-status" id="xq-status">红方走棋</div>
  </div>

  <div class="xq-seg" id="xq-modes">
    <button type="button" data-mode="ai" class="on">人机</button>
    <button type="button" data-mode="lan">联机</button>
  </div>

  <div class="xq-panel" id="xq-ai-panel">
    <label class="xq-field">难度
      <select id="xq-level">
        <option value="0">入门</option>
        <option value="1" selected>进阶</option>
        <option value="2">高手</option>
        <option value="3">大师</option>
      </select>
    </label>
    <button type="button" class="xq-btn primary" id="xq-new">新局</button>
  </div>

  <div class="xq-panel" id="xq-lan-panel" hidden>
    <button type="button" class="xq-btn primary" id="xq-host">创建房间</button>
    <button type="button" class="xq-btn" id="xq-join">扫码加入</button>
    <button type="button" class="xq-btn" id="xq-leave" hidden>解除配对</button>
  </div>

  <div class="xq-qr" id="xq-qr" hidden></div>
  <div class="xq-hint" id="xq-hint"></div>

  <canvas id="xq-board" aria-label="中国象棋棋盘"></canvas>

  <div class="xq-actions">
    <button type="button" class="xq-btn" id="xq-undo">悔棋</button>
    <button type="button" class="xq-btn" id="xq-resign">认输</button>
    <span class="xq-moves" id="xq-moves"></span>
  </div>

  <p class="xq-tips">点自己的棋子选中，再点落点走子。联机需两台设备在同一 Wi-Fi / 热点下，由房主出示二维码、对方扫码加入。</p>
</div>`;

const state = {
  mode: 'ai',
  level: 1,
  myColor: RED,
  role: '',            // host / guest
  paired: false,
  gameId: '',
  seq: 0,
  started: false,
  thinking: false,
  waitingReset: false,
  joinSent: false,
  joinId: '',
  lastJoinId: '',
  lastJoinSent: 0,
};

let timer = null;
let qrText = '';

function el(id) {
  return document.getElementById(id);
}

function setStatus(text) {
  const node = el('xq-status');
  if (node) node.textContent = text;
}

function setSub(text) {
  const node = el('xq-sub');
  if (node) node.textContent = text;
}

function setHint(text) {
  const node = el('xq-hint');
  if (node) node.textContent = text || '';
}

function statusText() {
  if (result === 'red') return state.myColor === RED ? '红方胜，你赢了' : '红方胜，你输了';
  if (result === 'black') return state.myColor === BLACK ? '黑方胜，你赢了' : '黑方胜，你输了';
  if (state.thinking) return 'AI 思考中…';
  if (state.mode === 'lan' && !state.paired) return '等待配对';
  if (state.mode === 'lan' && side !== state.myColor) return '等待对方走棋';
  if (inCheck(board, side)) return '将军！';
  return side === RED ? '红方走棋' : '黑方走棋';
}

function refreshStatus() {
  setStatus(statusText());
  const movesNode = el('xq-moves');
  if (movesNode) {
    movesNode.textContent = history.length ? '第 ' + (history.length + 1) + ' 步' : '';
  }
}

function canPlayLocal() {
  if (result) return false;
  if (state.thinking) return false;
  if (state.mode === 'ai') return side === state.myColor;
  return state.paired && state.started && side === state.myColor;
}

function afterLocalMove() {
  if (state.mode !== 'lan' || !state.paired) return;
  state.seq++;
  ctxSafeSync({ gameId: state.gameId, seq: state.seq, f: lastMove.f, to: lastMove.to });
}

function ctxSafeSync(payload) {
  try {
    const p = pluginCtx && pluginCtx.couple ? pluginCtx.couple.sync(payload) : null;
    if (p && p.catch) p.catch(() => {});
  } catch (_) {}
}

let pluginCtx = null;

// ── 棋盘绘制 ─────────────────────────────────────────

let metrics = { cell: 40, left: 0, top: 0, w: 0, h: 0 };

function resizeCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = rect.width;
  const h = rect.height;
  const cell = Math.min(w / 9.2, h / 10.2);
  metrics = { cell, left: (w - cell * 8) / 2, top: (h - cell * 9) / 2, w, h };
}

function displayRow(row) {
  return state.myColor === BLACK ? 9 - row : row;
}

function displayCol(col) {
  return state.myColor === BLACK ? 8 - col : col;
}

function point(row, col) {
  return {
    x: metrics.left + displayCol(col) * metrics.cell,
    y: metrics.top + displayRow(row) * metrics.cell,
  };
}

function draw(canvas) {
  const g = canvas.getContext('2d');
  const { cell, left, top } = metrics;
  g.clearRect(0, 0, metrics.w, metrics.h);

  const boardW = cell * 8;
  const boardH = cell * 9;
  g.fillStyle = '#f1dfba';
  const pad = cell * 0.28;
  g.beginPath();
  g.roundRect(left - pad, top - pad, boardW + pad * 2, boardH + pad * 2, cell * 0.22);
  g.fill();

  g.strokeStyle = '#8a6a46';
  g.lineWidth = Math.max(1, cell * 0.028);
  g.beginPath();
  for (let r = 0; r < 10; r++) {
    g.moveTo(left, top + r * cell);
    g.lineTo(left + boardW, top + r * cell);
  }
  for (let c = 0; c < 9; c++) {
    if (c === 0 || c === 8) {
      g.moveTo(left + c * cell, top);
      g.lineTo(left + c * cell, top + boardH);
    } else {
      g.moveTo(left + c * cell, top);
      g.lineTo(left + c * cell, top + cell * 4);
      g.moveTo(left + c * cell, top + cell * 5);
      g.lineTo(left + c * cell, top + boardH);
    }
  }
  g.stroke();

  g.beginPath();
  g.moveTo(left + 3 * cell, top);
  g.lineTo(left + 5 * cell, top + 2 * cell);
  g.moveTo(left + 5 * cell, top);
  g.lineTo(left + 3 * cell, top + 2 * cell);
  g.moveTo(left + 3 * cell, top + 7 * cell);
  g.lineTo(left + 5 * cell, top + 9 * cell);
  g.moveTo(left + 5 * cell, top + 7 * cell);
  g.lineTo(left + 3 * cell, top + 9 * cell);
  g.stroke();

  g.fillStyle = 'rgba(138,106,70,0.85)';
  g.font = cell * 0.5 + 'px system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText('楚  河', left + cell * 2.1, top + cell * 4.5);
  g.fillText('汉  界', left + cell * 6.1, top + cell * 4.5);

  if (lastMove) {
    g.fillStyle = 'rgba(47,111,235,0.18)';
    for (const sq of [lastMove.f, lastMove.to]) {
      const p = point(Math.floor(sq / 9), sq % 9);
      g.beginPath();
      g.arc(p.x, p.y, cell * 0.45, 0, Math.PI * 2);
      g.fill();
    }
  }

  for (let sq = 0; sq < 90; sq++) {
    const piece = board[sq];
    if (piece === EMPTY) continue;
    const p = point(Math.floor(sq / 9), sq % 9);
    const radius = cell * 0.42;
    const ink = isRed(piece) ? '#b3261e' : '#2f2a24';
    g.fillStyle = '#fff8e8';
    g.beginPath();
    g.arc(p.x, p.y, radius, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = ink;
    g.lineWidth = Math.max(1.2, radius * 0.09);
    g.stroke();
    g.fillStyle = ink;
    g.font = '700 ' + radius * 1.05 + 'px system-ui, sans-serif';
    g.fillText(GLYPHS[piece] || '', p.x, p.y + radius * 0.04);
  }

  if (selected !== null) {
    const p = point(Math.floor(selected / 9), selected % 9);
    g.strokeStyle = '#2f6feb';
    g.lineWidth = Math.max(2, cell * 0.05);
    g.beginPath();
    g.arc(p.x, p.y, cell * 0.46, 0, Math.PI * 2);
    g.stroke();
  }

  for (const target of targets) {
    const p = point(Math.floor(target / 9), target % 9);
    if (board[target] === EMPTY) {
      g.fillStyle = 'rgba(47,111,235,0.75)';
      g.beginPath();
      g.arc(p.x, p.y, cell * 0.12, 0, Math.PI * 2);
      g.fill();
    } else {
      g.strokeStyle = 'rgba(47,111,235,0.9)';
      g.lineWidth = Math.max(2, cell * 0.05);
      g.beginPath();
      g.arc(p.x, p.y, cell * 0.44, 0, Math.PI * 2);
      g.stroke();
    }
  }
}

function hitTest(canvas, clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const x = clientX - rect.left;
  const y = clientY - rect.top;
  const col = Math.round((x - metrics.left) / metrics.cell);
  const row = Math.round((y - metrics.top) / metrics.cell);
  if (col < 0 || col > 8 || row < 0 || row > 9) return null;
  const px = metrics.left + col * metrics.cell;
  const py = metrics.top + row * metrics.cell;
  if (Math.hypot(x - px, y - py) > metrics.cell * 0.48) return null;
  const realRow = state.myColor === BLACK ? 9 - row : row;
  const realCol = state.myColor === BLACK ? 8 - col : col;
  return realRow * 9 + realCol;
}

function bindBoard(canvas) {
  canvas.addEventListener('click', (event) => {
    if (!canPlayLocal()) return;
    const sq = hitTest(canvas, event.clientX, event.clientY);
    if (sq === null) {
      selected = null;
      targets = [];
      draw(canvas);
      return;
    }
    if (selected !== null && targets.includes(sq)) {
      const from = selected;
      selected = null;
      targets = [];
      if (applyMove(from, sq)) {
        afterLocalMove();
        draw(canvas);
        refreshStatus();
        scheduleAi(canvas);
      }
      return;
    }
    const piece = board[sq];
    if (piece !== EMPTY && pieceColor(piece) === state.myColor) {
      selected = sq;
      targets = legalTargets(board, side, sq);
    } else {
      selected = null;
      targets = [];
    }
    draw(canvas);
  });
}

function scheduleAi(canvas) {
  if (state.mode !== 'ai' || result) return;
  if (side === state.myColor) return;
  state.thinking = true;
  refreshStatus();
  setTimeout(() => {
    if (state.mode !== 'ai') {
      state.thinking = false;
      refreshStatus();
      return;
    }
    const depth = [2, 3, 4, 4][state.level] || 3;
    const move = chooseAiMove(board, side, depth, state.level === 0);
    if (move && applyMove(move.f, move.to)) {
      draw(canvas);
    }
    state.thinking = false;
    refreshStatus();
  }, 40);
}


function randomId() {
  return Math.random().toString(36).slice(2, 10);
}

function applyReset(data) {
  state.gameId = data.gameId || randomId();
  state.seq = typeof data.seq === 'number' ? data.seq : 0;
  state.started = true;
  resetGame();
  refreshStatus();
  if (canvasNode) draw(canvasNode);
}

function applyRemote(data) {
  if (!data || data.gameId !== state.gameId) return;
  if (side === state.myColor) return; // 还没轮到对方
  if (data.reset) {
    applyReset(data);
    return;
  }
  if (typeof data.f !== 'number' || typeof data.to !== 'number') return;
  if (!applyMove(data.f, data.to)) return;
  state.seq = data.seq;
  if (canvasNode) draw(canvasNode);
  refreshStatus();
}

let canvasNode = null;
let observer = null;

export default {
  name: 'game-xiangqi',
  inject: ['ui', 'couple', 'scan'],
  apply(ctx) {
    pluginCtx = ctx;
    ctx.ui.root.innerHTML = ROOT_HTML;

    canvasNode = el('xq-board');
    const canvas = canvasNode;
    resizeCanvas(canvas);
    bindBoard(canvas);
    draw(canvas);
    refreshStatus();

    observer = new ResizeObserver(() => {
      resizeCanvas(canvas);
      draw(canvas);
    });
    observer.observe(canvas);

    const modes = el('xq-modes');
    const aiPanel = el('xq-ai-panel');
    const lanPanel = el('xq-lan-panel');
    const qrBox = el('xq-qr');

    const setMode = (mode) => {
      state.mode = mode;
      for (const button of modes.querySelectorAll('button')) {
        button.classList.toggle('on', button.dataset.mode === mode);
      }
      aiPanel.hidden = mode !== 'ai';
      lanPanel.hidden = mode !== 'lan';
      el('xq-undo').hidden = mode !== 'ai';
      qrBox.hidden = true;
      el('xq-leave').hidden = true;
      setSub(mode === 'ai' ? '人机对弈 · 离线' : '局域网直连 · 扫码配对');
      resetGame();
      draw(canvas);
      refreshStatus();
      if (mode === 'ai') {
        if (timer) clearInterval(timer);
        timer = null;
      } else {
        startPolling(ctx);
      }
    };

    modes.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-mode]');
      if (button) setMode(button.dataset.mode);
    });

    el('xq-level').addEventListener('change', (event) => {
      state.level = Number(event.target.value) || 1;
    });

    el('xq-new').addEventListener('click', () => {
      resetGame();
      draw(canvas);
      refreshStatus();
      if (state.mode === 'lan' && state.paired) {
        state.gameId = randomId();
        state.seq = 0;
        state.started = true;
        try { ctx.couple.sync({ gameId: state.gameId, seq: 0, reset: true }); } catch (_) {}
      }
    });

    el('xq-undo').addEventListener('click', () => {
      if (state.mode !== 'ai' || history.length === 0) return;
      restoreState(history.pop());
      if (history.length > 0 && side !== state.myColor) {
        restoreState(history.pop());
      }
      result = null;
      state.thinking = false;
      draw(canvas);
      refreshStatus();
    });

    el('xq-resign').addEventListener('click', () => {
      if (result) return;
      result = state.myColor === RED ? 'black' : 'red';
      state.thinking = false;
      draw(canvas);
      refreshStatus();
      if (state.mode === 'lan' && state.paired) {
        try { ctx.couple.sync({ gameId: state.gameId, seq: state.seq, resign: true }); } catch (_) {}
      }
      ctx.ui.toast('已认输');
    });

    el('xq-host').addEventListener('click', async () => {
      try {
        const invite = await ctx.couple.invite();
        if (!invite || !invite.deep_link) {
          if (invite && invite.paired) {
            el('xq-leave').hidden = false;
            setHint('当前已与「情侣课表」配对，先解除配对再建房');
            ctx.ui.toast('已经配对，先解除配对');
          } else {
            ctx.ui.toast('没有可用的局域网地址');
          }
          return;
        }
        state.role = 'host';
        state.myColor = RED;
        state.paired = false;
        state.started = false;
        state.joinSent = false;
        state.gameId = '';
        state.seq = 0;
        resetGame();
        draw(canvas);
        refreshStatus();
        showQr(ctx, qrBox, invite.deep_link);
        el('xq-leave').hidden = false;
        setHint('等待对方扫码…两台设备需在同一 Wi-Fi / 热点下');
        startPolling(ctx);
      } catch (error) {
        ctx.ui.toast('创建房间失败：' + (error && error.message ? error.message : '请检查 Wi-Fi'));
      }
    });

    el('xq-join').addEventListener('click', async () => {
      try {
        const scanned = await ctx.scan.open();
        if (!scanned) return;
        const text = String(scanned.text || scanned.raw || '');
        if (!text) return;
        const before = await ctx.couple.status();
        if (before && before.paired) {
          el('xq-leave').hidden = false;
          setHint('当前已与「情侣课表」配对，先解除配对再加入');
          ctx.ui.toast('已经配对，先解除配对');
          return;
        }
        await ctx.couple.join(text);
        state.role = 'guest';
        state.myColor = BLACK;
        state.paired = true;
        state.started = false;
        state.joinSent = true;
        state.joinId = randomId();
        state.lastJoinSent = Date.now();
        el('xq-leave').hidden = false;
        qrBox.hidden = true;
        setHint('已连接，等待房主开局…');
        resetGame();
        draw(canvas);
        refreshStatus();
        try {
          await ctx.couple.sync({ join: true, joinId: state.joinId, guest: true });
        } catch (_) {}
        startPolling(ctx);
      } catch (error) {
        ctx.ui.toast('加入失败：' + (error && error.message ? error.message : '请确认二维码'));
      }
    });

    el('xq-leave').addEventListener('click', async () => {
      try {
        await ctx.couple.leave();
      } catch (_) {}
      state.paired = false;
      state.started = false;
      state.role = '';
      state.gameId = '';
      qrBox.hidden = true;
      el('xq-leave').hidden = true;
      setHint('已解除配对');
      resetGame();
      draw(canvas);
      refreshStatus();
    });

    ctx.effect(() => () => {
      if (timer) clearInterval(timer);
      timer = null;
      if (observer) observer.disconnect();
      observer = null;
      // 页面关闭时把象棋用的配对解除，避免污染「情侣课表」的配对状态。
      if (state.role) {
        try { ctx.couple.leave(); } catch (_) {}
      }
    });
  },
};

function showQr(ctx, box, text) {
  box.hidden = false;
  try {
    const qr = ctx.ui.qr(text, { margin: 2 });
    if (qr && qr.dataUrl) {
      box.innerHTML = '<img alt="房间二维码" src="' + qr.dataUrl + '">';
    } else if (qr && qr.svg) {
      box.innerHTML = qr.svg;
    } else {
      box.textContent = '二维码生成失败，请让客方手动输入连接码';
    }
  } catch (_) {
    box.textContent = '二维码生成失败';
  }
}

function startPolling(ctx) {
  if (timer) clearInterval(timer);
  timer = setInterval(() => poll(ctx), 300);
}

async function poll(ctx) {
  if (state.mode !== 'lan' || !state.role) return;
  let status;
  try {
    status = await ctx.couple.status();
  } catch (_) {
    return;
  }
  if (!status) return;

  if (!status.paired) {
    state.paired = false;
    state.started = false;
    return;
  }

  if (!state.paired) {
    state.paired = true;
    if (state.role === 'host') {
      state.gameId = randomId();
      state.seq = 0;
      state.started = true;
      resetGame();
      if (canvasNode) draw(canvasNode);
      refreshStatus();
      try {
        await ctx.couple.sync({ gameId: state.gameId, seq: 0, reset: true });
      } catch (_) {}
      setHint('已连接，开始对弈');
    }
  }

  const partner = status.partner_timetable;
  const data = partner && partner.data;
  if (!data || typeof data !== 'object') return;

  if (data.join && state.role === 'host') {
    if (data.joinId && data.joinId === state.lastJoinId) return;
    state.lastJoinId = data.joinId || '';
    state.gameId = randomId();
    state.seq = 0;
    state.started = true;
    resetGame();
    if (canvasNode) draw(canvasNode);
    refreshStatus();
    try { await ctx.couple.sync({ gameId: state.gameId, seq: 0, reset: true }); } catch (_) {}
    setHint('已连接，开始对弈');
    return;
  }

  if (data.resign && data.gameId === state.gameId) {
    result = state.myColor === RED ? 'red' : 'black';
    if (canvasNode) draw(canvasNode);
    refreshStatus();
    return;
  }

  if (state.role === 'guest' && !state.started) {
    const now = Date.now();
    if (!state.lastJoinSent || now - state.lastJoinSent > 1200) {
      state.lastJoinSent = now;
      try { await ctx.couple.sync({ join: true, joinId: state.joinId, guest: true }); } catch (_) {}
    }
  }

  if (typeof data.seq !== 'number') return;
  if (data.reset && data.gameId !== state.gameId) {
    applyReset(data);
    setHint('对方开始了新一局');
    return;
  }
  if (data.gameId === state.gameId && data.seq > state.seq) {
    applyRemote(data);
  }
}

