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

const state = {
  mode: 'ai',
  level: 1,
  myColor: RED,
  hostColor: RED,
  role: '',
  paired: false,
  started: false,
  gameId: '',
  seq: 0,
  thinking: false,
  animating: false,
  resultShown: false,
  mateType: '',
  resultReason: '',
  joinId: '',
  lastJoinId: '',
  lastJoinSent: 0,
  hint: '',
  qrText: '',
};

let canvas = null;
let page = null;
let setupHost = null;
let modeHost = null;
let statusNode = null;
let moveNode = null;
let hintNode = null;
let qrBox = null;
let undoBtn = null;
let resignBtn = null;
let anim = null;
let rafId = 0;
let timer = null;
let observer = null;
let pluginCtx = null;
let thinkToken = 0;

function isRedColor(color) {
  return color === RED;
}

function colorName(color) {
  return color === RED ? '红方' : '黑方';
}

function squareName(sq) {
  return String.fromCharCode(97 + (sq % 9)) + (Math.floor(sq / 9) + 1);
}

// ── 绝杀分类 ─────────────────────────────────────────

function kingSquare(color) {
  return board.indexOf(color === RED ? 1 : 9);
}

function squaresOf(color, type) {
  const out = [];
  for (let sq = 0; sq < 90; sq++) {
    const piece = board[sq];
    if (piece !== EMPTY && pieceColor(piece) === color && pieceType(piece) === type) {
      out.push(sq);
    }
  }
  return out;
}

function attackersOf(color, target) {
  const out = [];
  for (let from = 0; from < 90; from++) {
    const piece = board[from];
    if (piece === EMPTY || pieceColor(piece) !== color) continue;
    if (attacks(board, from, target)) out.push(from);
  }
  return out;
}

function betweenSquares(from, to) {
  const out = [];
  if (from === to) return out;
  const fromRow = Math.floor(from / 9);
  const fromCol = from % 9;
  const toRow = Math.floor(to / 9);
  const toCol = to % 9;
  if (fromRow !== toRow && fromCol !== toCol) return out;
  const stepRow = Math.sign(toRow - fromRow);
  const stepCol = Math.sign(toCol - fromCol);
  let r = fromRow + stepRow;
  let c = fromCol + stepCol;
  while (r !== toRow || c !== toCol) {
    out.push(r * 9 + c);
    r += stepRow;
    c += stepCol;
  }
  return out;
}

function palaceNeighbors(color, sq) {
  const row = Math.floor(sq / 9);
  const col = sq % 9;
  const out = [];
  for (const [dr, dc] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const r = row + dr;
    const c = col + dc;
    if (inPalace(color, r, c)) out.push(r * 9 + c);
  }
  return out;
}

function classifyMate(winner, move) {
  const loser = 1 - winner;
  const king = kingSquare(loser);
  if (king < 0) return '绝杀';
  const checkers = attackersOf(winner, king);
  if (checkers.length === 0) return '绝杀';

  // 白脸将 / 对面笑
  if (checkers.some((sq) => pieceType(board[sq]) === KING)) return '白脸将';

  // 双车错
  const rooks = squaresOf(winner, ROOK);
  if (rooks.length >= 2 && checkers.some((sq) => pieceType(board[sq]) === ROOK)) {
    const zone = [king, ...palaceNeighbors(loser, king)];
    const involved = rooks.filter((sq) => zone.some((target) => attacks(board, sq, target)));
    if (involved.length >= 2) return '双车错';
  }

  // 重炮 / 马后炮
  const cannon = checkers.find((sq) => pieceType(board[sq]) === CANNON);
  if (cannon !== undefined) {
    const between = betweenSquares(cannon, king).filter((sq) => board[sq] !== EMPTY);
    if (between.length === 1) {
      const screen = between[0];
      const screenPiece = board[screen];
      if (screenPiece !== EMPTY && pieceColor(screenPiece) === winner) {
        if (pieceType(screenPiece) === CANNON) return '重炮';
        if (pieceType(screenPiece) === HORSE) {
          const escape = palaceNeighbors(loser, king);
          const covered = escape.some((target) => attacks(board, screen, target));
          if (covered) return '马后炮';
        }
      }
    }
  }

  // 卧槽马 / 挂角马
  const horse = checkers.find((sq) => pieceType(board[sq]) === HORSE);
  if (horse !== undefined) {
    const row = Math.floor(horse / 9);
    const col = horse % 9;
    if (loser === BLACK) {
      if (row === 2 && (col === 3 || col === 5)) return '卧槽马';
      if (row === 0 && (col === 3 || col === 5)) return '挂角马';
    } else {
      if (row === 7 && (col === 3 || col === 5)) return '卧槽马';
      if (row === 9 && (col === 3 || col === 5)) return '挂角马';
    }
  }

  // 大刀剜心：最后一手车吃子落到九宫中心
  if (move && move.cap && pieceType(board[move.to]) === ROOK) {
    const center = loser === BLACK ? 13 : 76;
    if (move.to === center) return '大刀剜心';
  }

  // 天地炮：一只炮在将的纵线，一只炮在败方底线
  const cannons = squaresOf(winner, CANNON);
  if (cannons.length >= 2) {
    const file = king % 9;
    const baseline = loser === BLACK ? 0 : 9;
    const onFile = cannons.some((sq) => sq % 9 === file);
    const onBaseline = cannons.some((sq) => Math.floor(sq / 9) === baseline);
    if (onFile && onBaseline) return '天地炮';
  }

  // 闷杀：九宫相邻格至少两个被败方自己的子占住
  const blockers = palaceNeighbors(loser, king).filter((sq) => {
    const piece = board[sq];
    return piece !== EMPTY && pieceColor(piece) === loser;
  });
  if (blockers.length >= 2) return '闷杀';

  return '绝杀';
}

// ── 动画 ─────────────────────────────────────────────

function cancelAnimation() {
  if (rafId) cancelAnimationFrame(rafId);
  rafId = 0;
  anim = null;
  state.animating = false;
}

function startAnimation(from, to, piece, captured, onDone) {
  cancelAnimation();
  anim = {
    from,
    to,
    piece,
    captured,
    start: performance.now(),
    duration: 200,
    onDone,
  };
  state.animating = true;
  const tick = (now) => {
    if (!anim) return;
    draw(canvas, now);
    if (now - anim.start < anim.duration) {
      rafId = requestAnimationFrame(tick);
      return;
    }
    const done = anim.onDone;
    anim = null;
    rafId = 0;
    state.animating = false;
    draw(canvas);
    refreshStatus();
    if (done) done();
  };
  rafId = requestAnimationFrame(tick);
}

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3);
}

// ── 文案与状态 ───────────────────────────────────────

function winnerColor() {
  if (result === 'red') return RED;
  if (result === 'black') return BLACK;
  return null;
}

function statusText() {
  if (result) {
    const winner = winnerColor();
    const who = winner === state.myColor ? '你赢了' : '你输了';
    const type = state.mateType ? ' · ' + state.mateType : '';
    return colorName(winner) + '胜' + type + '（' + who + '）';
  }
  if (state.thinking) return 'AI 思考中…';
  if (state.mode === 'lan' && !state.paired) return '等待配对';
  if (state.mode === 'lan' && state.started && side !== state.myColor) return '等待对方走棋';
  if (inCheck(board, side)) return '将军！';
  if (side === state.myColor) return '轮到你走';
  return '等待对方走棋';
}

function refreshStatus() {
  if (statusNode) {
    statusNode.textContent = statusText();
    statusNode.classList.toggle('is-check', !result && inCheck(board, side));
  }
  if (moveNode) {
    const round = Math.ceil((history.length + 1) / 2);
    const extra = state.mateType ? ' · ' + state.mateType : '';
    moveNode.textContent = history.length ? '第 ' + round + ' 回合' + extra : '';
  }
  if (undoBtn) undoBtn.disabled = !(state.mode === 'ai' && history.length > 0 && !state.animating && !result);
  if (resignBtn) resignBtn.disabled = !!result;
}

function showHint(text) {
  state.hint = text || '';
  if (hintNode) hintNode.textContent = state.hint;
}

function canPlayLocal() {
  if (result || state.thinking || state.animating) return false;
  if (state.mode === 'ai') return side === state.myColor;
  return state.paired && state.started && side === state.myColor;
}

function newGame() {
  cancelAnimation();
  thinkToken++;
  state.thinking = false;
  state.resultShown = false;
  state.mateType = '';
  state.resultReason = '';
  resetGame();
  draw(canvas);
  refreshStatus();
  if (state.mode === 'ai' && state.myColor === BLACK) {
    scheduleAi();
    return;
  }
  if (state.mode === 'lan' && state.paired) {
    state.gameId = randomId();
    state.seq = 0;
    state.started = true;
    try {
      ctxSync({ gameId: state.gameId, seq: 0, reset: true, hostColor: state.hostColor });
    } catch (_) {}
  }
}

function ctxSync(payload) {
  try {
    const resultPromise = pluginCtx && pluginCtx.couple ? pluginCtx.couple.sync(payload) : null;
    if (resultPromise && resultPromise.catch) resultPromise.catch(() => {});
  } catch (_) {}
}

function scheduleAi() {
  if (state.mode !== 'ai' || result || side === state.myColor) return;
  const token = ++thinkToken;
  state.thinking = true;
  refreshStatus();
  setTimeout(() => {
    if (token !== thinkToken || state.mode !== 'ai' || result || side === state.myColor) {
      return;
    }
    const depth = [2, 3, 4, 4][state.level] || 3;
    const move = chooseAiMove(board, side, depth, state.level === 0);
    state.thinking = false;
    if (!move) {
      refreshStatus();
      return;
    }
    const piece = board[move.f];
    const captured = board[move.to];
    if (!applyMove(move.f, move.to)) {
      refreshStatus();
      return;
    }
    if (result) state.resultReason = 'checkmate';
    startAnimation(move.f, move.to, piece, captured, afterAnimation);
  }, 40);
}

function afterAnimation() {
  if (result) {
    showResult();
  } else if (state.mode === 'ai' && side !== state.myColor) {
    scheduleAi();
  }
}

function showResult() {
  if (!result || state.resultShown) return;
  state.resultShown = true;
  const winner = winnerColor();
  if (winner === null) return;
  if (state.resultReason === 'checkmate') {
    state.mateType = classifyMate(winner, lastMove);
  }
  const title = colorName(winner) + '胜 · ' + (state.mateType || '绝杀');
  const text = state.resultReason === 'checkmate'
    ? '第 ' + Math.ceil(history.length / 2) + ' 回合绝杀'
    : '对局结束';
  let dialog;
  dialog = AntiUI.dialog({
    title,
    text,
    actions: [
      AntiUI.button('再来一局', {
        variant: 'primary',
        onClick: () => {
          dialog.close();
          newGame();
        },
      }),
      AntiUI.button('关闭', {
        class: 'au-btn--ghost',
        onClick: () => dialog.close(),
      }),
    ],
  });
  refreshStatus();
  draw(canvas);
}


// ── 棋盘绘制 ─────────────────────────────────────────

let metrics = { cell: 40, left: 0, top: 0, w: 0, h: 0 };

function resizeCanvas(target) {
  const rect = target.getBoundingClientRect();
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  target.width = Math.max(1, Math.round(rect.width * dpr));
  target.height = Math.max(1, Math.round(rect.height * dpr));
  const g = target.getContext('2d');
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

function drawPiece(g, center, piece, alpha) {
  const radius = metrics.cell * 0.42;
  const ink = isRed(piece) ? '#b3261e' : '#2f2a24';
  g.save();
  g.globalAlpha = alpha == null ? 1 : alpha;
  g.fillStyle = '#fff8e8';
  g.beginPath();
  g.arc(center.x, center.y, radius, 0, Math.PI * 2);
  g.fill();
  g.strokeStyle = ink;
  g.lineWidth = Math.max(1.2, radius * 0.09);
  g.stroke();
  g.fillStyle = ink;
  g.font = '700 ' + radius * 1.05 + 'px system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(GLYPHS[piece] || '', center.x, center.y + radius * 0.04);
  g.restore();
}

function draw(target, now) {
  if (!target) return;
  const g = target.getContext('2d');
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

  const animating = anim != null;
  const progress = animating
    ? Math.min(1, ((now == null ? performance.now() : now) - anim.start) / anim.duration)
    : 0;
  const eased = easeOutCubic(progress);

  for (let sq = 0; sq < 90; sq++) {
    const piece = board[sq];
    if (piece === EMPTY) continue;
    if (animating && sq === anim.to) continue;
    drawPiece(g, point(Math.floor(sq / 9), sq % 9), piece, 1);
  }

  if (animating) {
    if (anim.captured) {
      drawPiece(g, point(Math.floor(anim.to / 9), anim.to % 9), anim.captured, 0.35 * (1 - eased));
    }
    const start = point(Math.floor(anim.from / 9), anim.from % 9);
    const end = point(Math.floor(anim.to / 9), anim.to % 9);
    const current = {
      x: start.x + (end.x - start.x) * eased,
      y: start.y + (end.y - start.y) * eased,
    };
    drawPiece(g, current, anim.piece, 1);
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

function hitTest(target, clientX, clientY) {
  const rect = target.getBoundingClientRect();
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

// ── 界面搭建 ─────────────────────────────────────────

function buildUi(ctx) {
  const canvasEl = document.createElement('canvas');
  canvasEl.id = 'xq-board';
  canvasEl.setAttribute('aria-label', '中国象棋棋盘');
  canvas = canvasEl;

  const boardWrap = AntiUI.el('div', { class: 'xq-board-wrap' }, canvasEl);
  setupHost = AntiUI.el('div', { class: 'xq-setup' });
  modeHost = AntiUI.el('div', { class: 'xq-mode' });
  statusNode = AntiUI.el('div', { class: 'xq-status-line', text: '红方走棋' });
  moveNode = AntiUI.el('div', { class: 'xq-moves', text: '' });
  const statusCard = AntiUI.card({
    flat: true,
    tight: true,
    children: [statusNode, moveNode],
  });
  undoBtn = AntiUI.button('悔棋', { class: 'au-btn--ghost', onClick: undoMove });
  resignBtn = AntiUI.button('认输', { class: 'au-btn--ghost', onClick: resignGame });
  const actions = AntiUI.el('div', { class: 'xq-actions' }, [undoBtn, resignBtn]);

  page = AntiUI.page({
    title: '中国象棋',
    subtitle: '人机对弈 · 离线',
    children: [modeHost, setupHost, statusCard, boardWrap, actions],
  });
  ctx.ui.root.replaceChildren(page);

  renderModes();
  renderSetup(ctx);
  bindCanvas(ctx);
  resizeCanvas(canvas);
  draw(canvas);
  refreshStatus();

  observer = new ResizeObserver(() => {
    resizeCanvas(canvas);
    draw(canvas);
  });
  observer.observe(canvas);
}

function renderModes() {
  const seg = AntiUI.segmented({
    items: ['人机', '联机'],
    index: state.mode === 'ai' ? 0 : 1,
    onChange: (index) => setMode(index === 0 ? 'ai' : 'lan'),
  });
  modeHost.replaceChildren(seg);
}

function renderSetup(ctx) {
  if (!setupHost) return;
  setupHost.replaceChildren();
  if (state.mode === 'ai') {
    renderAiSetup();
  } else {
    renderLanSetup(ctx);
  }
  refreshStatus();
}

function renderAiSetup() {
  const colorChips = AntiUI.chips(
    [
      { label: '执红', value: RED },
      { label: '执黑', value: BLACK },
    ],
    {
      value: state.myColor,
      onChange: (value) => {
        if (state.myColor === value) return;
        state.myColor = value;
        state.hostColor = value;
        newGame();
      },
    },
  );
  const levelSeg = AntiUI.segmented({
    items: ['入门', '进阶', '高手', '大师'],
    index: state.level,
    onChange: (index) => {
      state.level = index;
    },
  });
  setupHost.appendChild(
    AntiUI.card({
      title: '对局设置',
      desc: '离线人机，无需联网',
      children: [
        AntiUI.field({ label: '执子', control: colorChips }),
        AntiUI.field({ label: '难度', control: levelSeg }),
        AntiUI.button('开始新局', {
          variant: 'primary',
          block: true,
          onClick: newGame,
        }),
      ],
    }),
  );
}

function renderLanSetup(ctx) {
  const paired = state.paired;
  const isGuest = state.role === 'guest';
  const isHost = state.role === 'host';
  const children = [];

  if (!isGuest) {
    if (paired || (isHost && state.qrText)) {
      children.push(
        AntiUI.row({
          title: '你执' + (state.hostColor === RED ? '红' : '黑'),
          desc: '房主执色在创建房间后固定',
          icon: 'info',
        }),
      );
    } else {
      const hostChips = AntiUI.chips(
        [
          { label: '执红', value: RED },
          { label: '执黑', value: BLACK },
        ],
        {
          value: state.hostColor,
          onChange: (value) => {
            state.hostColor = value;
            state.myColor = value;
            draw(canvas);
            refreshStatus();
          },
        },
      );
      children.push(AntiUI.field({ label: '房主执子', control: hostChips }));
    }
  } else {
    children.push(
      AntiUI.row({
        title: '你执' + (state.myColor === RED ? '红' : '黑'),
        desc: '执色由房主决定',
        icon: 'info',
      }),
    );
  }

  const buttons = [];
  if (!isGuest && !paired && !state.qrText) {
    buttons.push(
      AntiUI.button('创建房间', {
        variant: 'primary',
        block: true,
        icon: 'send',
        onClick: () => hostRoom(ctx),
      }),
    );
  }
  if (!isHost && !paired) {
    buttons.push(
      AntiUI.button('扫码加入', {
        block: true,
        icon: 'search',
        onClick: () => joinRoom(ctx),
      }),
    );
  }
  if (state.role) {
    buttons.push(
      AntiUI.button('解除配对', {
        class: 'au-btn--ghost',
        block: true,
        onClick: () => leaveRoom(ctx),
      }),
    );
  }
  children.push(AntiUI.el('div', { class: 'xq-btn-col' }, buttons));

  qrBox = AntiUI.el('div', { class: 'xq-qr' });
  if (state.qrText) {
    qrBox.hidden = false;
    try {
      const qr = ctx.ui.qr(state.qrText, { margin: 2 });
      if (qr && qr.dataUrl) {
        qrBox.appendChild(AntiUI.el('img', { alt: '房间二维码', src: qr.dataUrl }));
      } else if (qr && qr.svg) {
        qrBox.innerHTML = qr.svg;
      } else {
        qrBox.textContent = '二维码生成失败';
      }
    } catch (_) {
      qrBox.textContent = '二维码生成失败';
    }
  } else {
    qrBox.hidden = true;
  }
  children.push(qrBox);
  hintNode = AntiUI.el('div', { class: 'xq-hint', text: state.hint });
  children.push(hintNode);
  children.push(
    AntiUI.el('div', {
      class: 'xq-fineprint',
      text: '两台设备需在同一 Wi-Fi / 热点下；联机复用情侣课表的直连通道，页面关闭会自动解除。',
    }),
  );

  setupHost.appendChild(
    AntiUI.card({
      title: '局域网联机',
      desc: paired ? '已配对' : '扫码配对，不经过服务器',
      children,
    }),
  );
}

function setMode(mode) {
  if (state.mode === mode) return;
  state.mode = mode;
  cancelAnimation();
  thinkToken++;
  state.thinking = false;
  state.resultShown = false;
  state.mateType = '';
  state.resultReason = '';
  resetGame();
  renderModes();
  renderSetup(pluginCtx);
  draw(canvas);
  refreshStatus();
  if (mode === 'lan') {
    startPolling();
  } else {
    stopPolling();
    if (state.myColor === BLACK) scheduleAi();
  }
}

function bindCanvas(ctx) {
  let down = null;
  canvas.addEventListener('pointerdown', (event) => {
    down = { x: event.clientX, y: event.clientY };
  });
  canvas.addEventListener('pointerup', (event) => {
    if (!down) return;
    const moved = Math.hypot(event.clientX - down.x, event.clientY - down.y);
    down = null;
    if (moved > 8) return;
    onTap(event.clientX, event.clientY);
  });
  canvas.addEventListener('pointercancel', () => {
    down = null;
  });
  canvas.addEventListener('click', (event) => {
    // 桌面端没有 pointer 序列时兜底；触屏由 pointerup 处理，避免双触发。
    if (event.pointerType) return;
  });
}

function onTap(clientX, clientY) {
  if (!canPlayLocal()) return;
  const sq = hitTest(canvas, clientX, clientY);
  if (sq === null) {
    selected = null;
    targets = [];
    draw(canvas);
    return;
  }
  if (selected !== null && targets.includes(sq)) {
    const from = selected;
    const piece = board[from];
    const captured = board[sq];
    if (!applyMove(from, sq)) return;
    if (result) state.resultReason = 'checkmate';
    if (state.mode === 'lan') {
      sendMove(from, sq);
      draw(canvas);
      refreshStatus();
      if (result) showResult();
      return;
    }
    startAnimation(from, sq, piece, captured, afterAnimation);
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
}

function undoMove() {
  if (state.mode !== 'ai' || history.length === 0) return;
  cancelAnimation();
  thinkToken++;
  state.thinking = false;
  restoreState(history.pop());
  while (history.length > 0 && side !== state.myColor) {
    restoreState(history.pop());
  }
  result = null;
  state.resultShown = false;
  state.mateType = '';
  state.resultReason = '';
  draw(canvas);
  refreshStatus();
}

function resignGame() {
  if (result) return;
  cancelAnimation();
  thinkToken++;
  state.thinking = false;
  result = state.myColor === RED ? 'black' : 'red';
  state.resultReason = 'resign';
  draw(canvas);
  refreshStatus();
  if (state.mode === 'lan' && state.paired) {
    ctxSync({ gameId: state.gameId, seq: state.seq, resign: true });
  }
  showResult();
}

// ── 联机 ─────────────────────────────────────────────

function randomId() {
  return Math.random().toString(36).slice(2, 10);
}

function startPolling() {
  stopPolling();
  timer = setInterval(() => poll(pluginCtx), 300);
}

function stopPolling() {
  if (timer) clearInterval(timer);
  timer = null;
}

async function hostRoom(ctx) {
  try {
    const status = await ctx.couple.status();
    if (status && status.paired) {
      showHint('当前已与「情侣课表」配对，先解除配对再建房');
      ctx.ui.toast('已经配对，先解除配对');
      return;
    }
    const invite = await ctx.couple.invite();
    if (!invite || !invite.deep_link) {
      showHint('没有可用的局域网地址，请先连接 Wi-Fi');
      ctx.ui.toast('没有可用的局域网地址');
      return;
    }
    state.role = 'host';
    state.hostColor = state.myColor;
    state.paired = false;
    state.started = false;
    state.qrText = invite.deep_link;
    state.gameId = '';
    state.seq = 0;
    resetGame();
    state.resultShown = false;
    state.mateType = '';
    showHint('等待对方扫码…两台设备需在同一 Wi-Fi / 热点下');
    renderSetup(ctx);
    draw(canvas);
    refreshStatus();
    startPolling();
  } catch (error) {
    showHint('创建房间失败：' + (error && error.message ? error.message : '请检查 Wi-Fi'));
    ctx.ui.toast('创建房间失败');
  }
}

async function joinRoom(ctx) {
  try {
    const before = await ctx.couple.status();
    if (before && before.paired) {
      showHint('当前已与「情侣课表」配对，先解除配对再加入');
      ctx.ui.toast('已经配对，先解除配对');
      return;
    }
    const scanned = await ctx.scan.open();
    if (!scanned) return;
    const text = String(scanned.text || scanned.raw || '');
    if (!text) return;
    await ctx.couple.join(text);
    state.role = 'guest';
    state.myColor = BLACK;
    state.paired = true;
    state.started = false;
    state.qrText = '';
    state.joinId = randomId();
    state.lastJoinSent = Date.now();
    showHint('已连接，等待房主开局…');
    resetGame();
    state.resultShown = false;
    state.mateType = '';
    renderSetup(ctx);
    draw(canvas);
    refreshStatus();
    try {
      await ctx.couple.sync({ join: true, joinId: state.joinId, guest: true });
    } catch (_) {}
    startPolling();
  } catch (error) {
    showHint('加入失败：' + (error && error.message ? error.message : '请确认二维码'));
    ctx.ui.toast('加入失败');
  }
}

async function leaveRoom(ctx) {
  try {
    await ctx.couple.leave();
  } catch (_) {}
  state.role = '';
  state.paired = false;
  state.started = false;
  state.gameId = '';
  state.qrText = '';
  state.seq = 0;
  state.myColor = RED;
  state.hostColor = RED;
  showHint('已解除配对');
  resetGame();
  state.resultShown = false;
  state.mateType = '';
  renderSetup(ctx);
  draw(canvas);
  refreshStatus();
}

async function poll(ctx) {
  if (!ctx || state.mode !== 'lan' || !state.role) return;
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
    if (ctx) renderSetup(ctx);
    if (state.role === 'host') {
      state.myColor = state.hostColor;
      state.gameId = randomId();
      state.seq = 0;
      state.started = true;
      resetGame();
      state.resultShown = false;
      showHint('已连接，开始对弈');
      try {
        await ctx.couple.sync({
          gameId: state.gameId,
          seq: 0,
          reset: true,
          hostColor: state.hostColor,
        });
      } catch (_) {}
      draw(canvas);
      refreshStatus();
    }
  }

  const partner = status.partner_timetable;
  const data = partner && partner.data;
  if (!data || typeof data !== 'object') return;

  if (data.join && state.role === 'host') {
    if (data.joinId && data.joinId === state.lastJoinId) return;
    state.lastJoinId = data.joinId || '';
    state.myColor = state.hostColor;
    state.gameId = randomId();
    state.seq = 0;
    state.started = true;
    resetGame();
    state.resultShown = false;
    showHint('已连接，开始对弈');
    try {
      await ctx.couple.sync({
        gameId: state.gameId,
        seq: 0,
        reset: true,
        hostColor: state.hostColor,
      });
    } catch (_) {}
    draw(canvas);
    refreshStatus();
    return;
  }

  if (data.resign && data.gameId === state.gameId) {
    result = state.myColor === RED ? 'red' : 'black';
    state.resultReason = 'resign';
    draw(canvas);
    refreshStatus();
    showResult();
    return;
  }

  if (state.role === 'guest' && !state.started) {
    const now = Date.now();
    if (!state.lastJoinSent || now - state.lastJoinSent > 1200) {
      state.lastJoinSent = now;
      try {
        await ctx.couple.sync({ join: true, joinId: state.joinId, guest: true });
      } catch (_) {}
    }
  }

  if (typeof data.seq !== 'number') return;
  if (data.reset && data.gameId !== state.gameId) {
    applyReset(data);
    return;
  }
  if (data.gameId === state.gameId && data.seq > state.seq) {
    applyRemote(data);
  }
}

function applyReset(data) {
  state.gameId = data.gameId || randomId();
  state.seq = typeof data.seq === 'number' ? data.seq : 0;
  const hostColor = data.hostColor === BLACK ? BLACK : RED;
  state.hostColor = hostColor;
  state.myColor = state.role === 'host' ? hostColor : 1 - hostColor;
  state.started = true;
  state.resultShown = false;
  state.mateType = '';
  state.resultReason = '';
  resetGame();
  showHint('开始对弈');
  if (pluginCtx) renderSetup(pluginCtx);
  draw(canvas);
  refreshStatus();
}

function applyRemote(data) {
  if (!data || data.gameId !== state.gameId) return;
  if (side === state.myColor) return;
  if (typeof data.f !== 'number' || typeof data.to !== 'number') return;
  if (!applyMove(data.f, data.to)) return;
  state.seq = data.seq;
  if (result) state.resultReason = 'checkmate';
  draw(canvas);
  refreshStatus();
  if (result) showResult();
}

function sendMove(from, to) {
  if (!state.paired) return;
  state.seq++;
  ctxSync({ gameId: state.gameId, seq: state.seq, f: from, to });
}

// ── 插件入口 ─────────────────────────────────────────

export default {
  name: 'game-xiangqi',
  inject: ['ui', 'couple', 'scan'],
  apply(ctx) {
    pluginCtx = ctx;
    state.mode = 'ai';
    state.myColor = RED;
    state.hostColor = RED;
    resetGame();
    buildUi(ctx);
    ctx.effect(() => () => {
      stopPolling();
      cancelAnimation();
      if (observer) observer.disconnect();
      observer = null;
      if (state.role) {
        try {
          ctx.couple.leave();
        } catch (_) {}
      }
    });
  },
};
