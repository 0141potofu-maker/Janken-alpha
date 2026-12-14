const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

// ===== 調整用の数値(グー, チョキ, パー) =====
const ATK = [
  { dmg: 25, wind: 0.40, act: 0.12, rec: 0.45, cd: 3.0, kb: 650, off: 40, r: 30 },
  { dmg: 15, wind: 0.15, act: 0.20, rec: 0.25, cd: 2.0, kb: 350, off: 32, r: 24 },
  { dmg: 8,  wind: 0.25, act: 0.15, rec: 0.15, cd: 1.2, kb: 220, off: 55, r: 55 },
];
const JUST = 0.2; // ジャスト受付(秒)
const MAX = 2, rooms = new Map();
const now = () => performance.now() / 1000;

const server = http.createServer((req, res) => {
  fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
    if (err) { res.writeHead(500); return res.end('index.html not found'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});
const wss = new WebSocketServer({ server, maxPayload: 1024 });
const send = (ws, m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
const all = (room, m) => room.forEach(ws => send(ws, m));
const fresh = () => ({ hp: 100, gg: 100, atk: null, guard: false, gStart: 0, dStart: -9, stun: 0, dead: false, slow: 0, pois: 0, poisD: 0, boltAt: 0 });
// 指輪: 0疾風 1爆発 2落雷 3氷 4毒 5吸収 6突風 7巨大化 8ブレイカー 9飛燕
const count = (p, k) => { const n = Array(10).fill(0); p.rings[k].forEach(r => n[r]++); return n; };
const clean = v => [0, 1, 2].map(k => (Array.isArray(v?.[k]) ? v[k] : []).filter(r => Number.isInteger(r) && r >= 0 && r < 10).slice(0, 3));
const START = [[250, 416], [710, 416]];

function setPhase(G, phase, sec = 0) {
  G.phase = phase; G.end = now() + sec; G.shots = []; G.bolts = []; G.L = 0; G.R = 960;
  G.set.forEach(ws => {
    Object.assign(ws.p, fresh(), { cd: [0, 0, 0], ready: false, x: START[ws.id][0], y: START[ws.id][1] });
    if (phase !== 'result') send(ws, { t: 'round', x: ws.p.x, y: ws.p.y });
  });
}
const fx = (G, x, y, s) => all(G.set, { t: 'fx', x, y, s });

wss.on('connection', (ws, req) => {
  const code = (new URL(req.url, 'http://x').searchParams.get('room') || '').toUpperCase();
  if (!/^[A-Z0-9]{4}$/.test(code)) return ws.close();
  const G = rooms.get(code) || { set: new Set(), phase: 'wait', score: [0, 0], shots: [], bolts: [], L: 0, R: 960, msg: '' };
  if (G.set.size >= MAX) { send(ws, { t: 'full' }); return ws.close(); }
  ws.id = [...G.set].some(o => o.id === 0) ? 1 : 0;
  const p = (ws.p = { x: START[ws.id][0], y: 200, a: 0, cd: [0, 0, 0], rings: [[], [], []], ...fresh() });
  ws.alive = true;
  G.set.add(ws); rooms.set(code, G);
  send(ws, { t: 'welcome', id: ws.id });
  if (G.set.size === 2) { G.score = [0, 0]; G.msg = ''; setPhase(G, 'pick', 60); }

  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m) return;
    const t = now(), busy = p.dead || p.stun > t || G.phase === 'pick' || G.phase === 'result';
    if (m.t === 's' && [m.x, m.y, m.a].every(Number.isFinite)) Object.assign(p, { x: m.x, y: m.y, a: m.a });
    if (m.t === 'rings') { p.rings = clean(m.r); p.ready = !!m.ready; }
    if (m.t === 'atk' && ATK[m.k] && Number.isFinite(m.a) && !busy && !p.atk && p.cd[m.k] <= t + 0.1) {
      const n = count(p, m.k), s = ATK[m.k];
      const big = n[7] === 3 ? 2.5 : 1 + 0.25 * n[7];
      p.atk = { k: m.k, a: m.a, start: t, hit: new Set(), n, off: s.off * (1 + 0.2 * n[0]), r: s.r * big, fired: false };
      p.cd[m.k] = t + s.cd; p.guard = false;
    }
    if (m.t === 'g') {
      if (m.on && !busy && !p.atk) { p.guard = true; p.gStart = t; } else p.guard = false;
    }
    if (m.t === 'dodge' && !busy && t - p.dStart > 0.7) { p.dStart = t; p.guard = false; p.atk = null; }
  });
  ws.on('pong', () => (ws.alive = true));
  ws.on('close', () => {
    G.set.delete(ws);
    if (!G.set.size) return rooms.delete(code);
    G.score = [0, 0]; G.msg = ''; setPhase(G, 'wait');
  });
});

// 命中処理。h = { dmg, ang, kb, k, n(指輪の数。追撃は空) }
function damage(G, A, B, h) {
  const a = A.p, b = B.p, t = now(), n = h.n || Array(10).fill(0);
  if (b.dead || (b.atk && b.atk.n[0] === 3)) return; // 疾風の覚醒中は無敵
  const dodging = t - b.dStart < 0.3, justG = b.guard && t - b.gStart < JUST;
  if (dodging || justG) {
    if (justG || t - b.dStart < JUST) { send(B, { t: 'just' }); fx(G, b.x, b.y - 40, dodging ? 'ジャスト回避!' : 'ジャスト防御!'); }
    return;
  }
  if (b.guard && n[8] < 3) {
    b.gg -= h.dmg * (h.k === 0 ? 2.4 : 1.6) * (1 + n[8]);
    if (b.gg <= 0) { b.gg = 0; b.guard = false; b.stun = t + 2; fx(G, b.x, b.y - 40, 'ガード崩し!'); }
    return;
  }
  const dmg = h.dmg + 3 * n[1], kb = h.kb * (1 + 0.35 * n[6] + 0.15 * n[1]);
  b.hp = Math.max(0, b.hp - dmg);
  b.atk = null; b.stun = Math.max(b.stun, t + 0.25);
  if (n[1]) fx(G, b.x, b.y, '💥');
  if (n[2]) G.bolts.push({ x: b.x, y: b.y, at: t + 0.5, r: 40, dmg: 4 * n[2], A });
  if (n[3]) b.slow = t + 1 + 0.5 * n[3];
  if (n[3] === 3) { b.stun = t + 1; fx(G, b.x, b.y - 55, '凍結!'); }
  if (n[4]) { b.pois = t + (n[4] === 3 ? 6 : 3); b.poisD = 2 * n[4]; }
  if (n[5]) a.hp = Math.min(100, a.hp + dmg * (n[5] === 3 ? 1 : 0.2 * n[5]));
  send(B, { t: 'hit', vx: Math.cos(h.ang) * kb, vy: Math.sin(h.ang) * kb - kb * 0.5 });
  fx(G, b.x, b.y - 30, '-' + Math.round(dmg));
}
const beats = (i, j) => (i - j + 3) % 3 === 2;
const touch = (c, b, br) => Math.hypot(c.x - b.x, c.y - b.y) < c.r + br;
const circleOf = p => ({ x: p.x + Math.cos(p.atk.a) * p.atk.off, y: p.y + Math.sin(p.atk.a) * p.atk.off, r: p.atk.r });
const phaseOf = (p, t, early = 0) => {
  if (!p.atk) return false;
  const s = ATK[p.atk.k], e = t - p.atk.start;
  return e >= s.wind - early && e <= s.wind + s.act;
};
function shoot(G, A, k, ang, speed, r, dmg, n) {
  const p = A.p;
  G.shots.push({ x: p.x + Math.cos(ang) * 30, y: p.y + Math.sin(ang) * 30, a: ang, speed, r, dmg, k, n, A, life: 0.7 + 0.2 * n[9] });
}

function step(G, t, dt) {
  const list = [...G.set];
  // 技の発動(飛び道具・爆発の覚醒)
  for (const A of list) {
    const p = A.p;
    if (!phaseOf(p, t) || p.atk.fired) continue;
    p.atk.fired = true;
    const { k, a, n, r } = p.atk;
    if (n[9]) for (const d of n[9] === 3 ? [-0.35, 0, 0.35] : [0])
      shoot(G, A, k, a + d, [300, 520, 380][k] * (n[9] > 1 ? 1.25 : 1), [18, 13, 28][k], ATK[k].dmg * 0.5, n);
    if (n[6] === 3) shoot(G, A, k, a, 330, 34, 10, n);
    if (n[1] === 3) { const c = circleOf(p); G.bolts.push({ x: c.x, y: c.y, at: t, r: r + 45, dmg: 10, A }); fx(G, c.x, c.y, '💥'); }
  }
  // じゃんけん打ち消し
  const cancel = (X, say, c) => { X.p.atk = null; send(X, { t: 'cancel' }); if (say) fx(G, c.x, c.y, say); };
  for (const A of list) for (const B of list) {
    const a = A.p, b = B.p;
    if (A === B || !phaseOf(a, t) || !phaseOf(b, t, 0.1) || !touch(circleOf(a), circleOf(b), b.atk.r)) continue;
    const c = circleOf(b);
    if (a.atk.k === b.atk.k) { cancel(A, 'あいこ!', c); cancel(B); }
    else if (beats(a.atk.k, b.atk.k)) cancel(B, '打ち消し!', c);
  }
  // 飛び道具
  G.shots = G.shots.filter(q => {
    q.x += Math.cos(q.a) * q.speed * dt; q.y += Math.sin(q.a) * q.speed * dt;
    if ((q.life -= dt) <= 0) return false;
    for (const o of G.shots) if (o !== q && o.A !== q.A && o.life > 0 && touch(q, o, o.r) && !beats(q.k, o.k)) {
      if (q.k === o.k) o.life = 0;
      return false;
    }
    for (const B of list) {
      if (B === q.A) continue;
      if (phaseOf(B.p, t) && touch(q, circleOf(B.p), B.p.atk.r)) {
        if (beats(B.p.atk.k, q.k)) return false;
        if (B.p.atk.k === q.k) { cancel(B, '相殺!', q); return false; }
      }
      if (touch(q, B.p, 24)) { damage(G, q.A, B, { dmg: q.dmg, ang: q.a, kb: 200, k: q.k, n: q.n }); return false; }
    }
    return true;
  });
  // 打撃
  for (const A of list) {
    const a = A.p;
    if (!phaseOf(a, t)) continue;
    const s = ATK[a.atk.k], c = circleOf(a);
    for (const B of list) {
      if (A === B || a.atk.hit.has(B.id) || !touch(c, B.p, 24)) continue;
      a.atk.hit.add(B.id);
      damage(G, A, B, { dmg: s.dmg, ang: a.atk.a, kb: s.kb, k: a.atk.k, n: a.atk.n });
    }
  }
  // 落雷
  for (const A of list) {
    const p = A.p;
    if (G.phase === 'fight' && p.rings.some((_, k) => count(p, k)[2] === 3) && t > p.boltAt) {
      p.boltAt = t + 1.8;
      G.bolts.push({ x: p.x + (Math.random() - 0.5) * 260, y: p.y, at: t + 0.6, r: 40, dmg: 8, A });
    }
  }
  G.bolts = G.bolts.filter(q => {
    if (t < q.at) return true;
    fx(G, q.x, q.y - 10, '⚡');
    for (const B of list) if (B !== q.A && touch(q, B.p, 24)) damage(G, q.A, B, { dmg: q.dmg, ang: -Math.PI / 2, kb: 150, k: 2 });
    return false;
  });
  // 毒・ガード・エリア縮小
  const over = G.phase === 'fight' && t - G.began > 50;
  const total = list.reduce((v, ws) => v + ws.p.hp, 0);
  G.speed = over && G.R - G.L > 300 ? (total >= 150 ? 3 : total >= 80 ? 2 : 1) : 0;
  G.L += [0, 4, 8, 14][G.speed] * dt; G.R -= [0, 4, 8, 14][G.speed] * dt;
  for (const { p } of list) {
    if (p.atk && t - p.atk.start > ATK[p.atk.k].wind + ATK[p.atk.k].act + ATK[p.atk.k].rec) p.atk = null;
    p.gg = Math.max(0, Math.min(100, p.gg + (p.guard ? -15 : 25) * dt));
    if (p.guard && !p.gg) { p.guard = false; p.stun = t + 2; }
    if (p.pois > t) p.hp -= p.poisD * dt;
    if (p.x < G.L || p.x > G.R) p.hp -= 6 * dt;
    p.hp = Math.max(0, p.hp);
    if (G.phase === 'fight' && !p.hp) p.dead = true;
    if (G.phase === 'wait') p.hp = 100;
  }
}

function flow(G, t) {
  const list = [...G.set];
  if (G.phase === 'pick' && (t > G.end || list.every(ws => ws.p.ready))) { G.msg = ''; setPhase(G, 'fight'); G.began = now(); }
  else if (G.phase === 'fight' && list.some(ws => ws.p.dead)) {
    const win = list.find(ws => !ws.p.dead);
    if (win) G.score[win.id]++;
    G.winner = win ? win.id : -1;
    setPhase(G, 'result', 3);
  } else if (G.phase === 'result' && t > G.end) {
    if (Math.max(...G.score) >= 2) G.score = [0, 0];
    setPhase(G, 'pick', 60);
  }
}

let last = now();
setInterval(() => {
  const t = now(), dt = t - last; last = t;
  rooms.forEach(G => {
    if (G.phase === 'fight' || G.phase === 'wait') step(G, t, dt);
    flow(G, t);
    all(G.set, {
      t: 'w', phase: G.phase, left: Math.ceil(G.end - t), score: G.score, winner: G.winner, L: G.L, R: G.R, speed: G.speed || 0,
      shots: G.shots.map(q => ({ x: q.x, y: q.y, k: q.k, r: q.r })),
      bolts: G.bolts.map(q => ({ x: q.x, y: q.y, r: q.r })),
      p: [...G.set].map(({ id, p }) => ({
        id, x: p.x, y: p.y, a: p.a, hp: p.hp, gg: p.gg, g: p.guard, inv: t - p.dStart < 0.3, ready: p.ready,
        stun: p.stun > t, dead: p.dead, slow: p.slow > t, pois: p.pois > t,
        atk: p.atk && { k: p.atk.k, a: p.atk.a, e: t - p.atk.start, off: p.atk.off, r: p.atk.r },
      })),
    });
  });
}, 33);

// 切れた接続を掃除する
setInterval(() => wss.clients.forEach(ws => {
  if (!ws.alive) return ws.terminate();
  ws.alive = false; ws.ping();
}), 30000);

server.listen(process.env.PORT || 3000);
