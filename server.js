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
const rooms = new Map();
const HP = 130; // 体力
const BRW = 8000, BRH = 1600, BRGROUND = 1500; // バトロワの広さ
// 足場は11段。段ごとに左右へ半分ずらす
const LEDGES = [[180,320,150],[630,320,150]]; // タイマン用
const BRLEDGES = [];
for (let t = 1; t <= 11; t++) for (let x = 100 + (t % 2) * 260; x < BRW - 300; x += 520) BRLEDGES.push([x, BRGROUND - 120 * t, 260]);
const SPOTS = BRLEDGES.map(([x, y, w]) => [x + w / 2, y - 24]).concat(Array.from({ length: 20 }, (_, i) => [200 + i * 400, BRGROUND - 24]));
const rnd = a => a[Math.random() * a.length | 0];
const drop = (G, r, x, y) => G.items.push({ id: ++G.seq, r, x: Math.max(30, Math.min(G.W - 30, x)), y });
const spawn = G => { const [x, y] = rnd(SPOTS.filter(([x]) => x > G.L && x < G.R).concat([[G.W / 2, BRGROUND - 24]])); drop(G, Math.random() < 0.12 ? -1 : Math.random() * 10 | 0, x + Math.random() * 120 - 60, y); };
const mine = ws => send(ws, { t: 'own', r: ws.p.rings });
const now = () => performance.now() / 1000;

const server = http.createServer((req, res) => {
  fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
    if (err) { res.writeHead(500); return res.end('index.html not found'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});
const wss = new WebSocketServer({ server, maxPayload: 1024 });
const send = (ws, m) => ws.bot ? ws.bot(m) : ws.readyState === 1 && ws.send(JSON.stringify(m));
const all = (room, m) => room.forEach(ws => send(ws, m));
const fresh = () => ({ hp: HP, gg: 100, atk: null, guard: false, gStart: 0, dStart: -9, stun: 0, dead: false, slow: 0, pois: 0, poisD: 0, boltAt: 0, pa: 0, paEnd: 0 });
// 指輪: 0疾風 1爆発 2落雷 3氷 4毒 5吸収 6突風 7巨大化 8ブレイカー 9飛燕
const count = (p, k) => { const n = Array(10).fill(0); p.rings[k].forEach(r => n[r]++); return p.paEnd > now() ? n.map(v => v && 3) : n; };
function startAtk(p, k, a, t) {
  if (p.atk || p.cd[k] > t + 0.1) return;
  const n = count(p, k), s = ATK[k];
  p.atk = { k, a, start: t, hit: new Set(), n, off: s.off * (1 + 0.2 * n[0]), r: s.r * (n[7] === 3 ? 2.5 : 1 + 0.25 * n[7]), fired: false };
  p.cd[k] = t + (p.paEnd > t ? s.cd / 2 : s.cd); p.guard = false;
}
// ===== コンピューター =====
function addBot(G, id) {
  const w = { id, alive: true, p: { x: G.br ? 300 + id * 1480 : START[id][0], y: G.br ? BRGROUND - 24 : 416, a: 0, cd: [0, 0, 0], rings: [[], [], []], ...fresh() }, vy: 0, kx: 0, wait: 0 };
  w.bot = m => {
    if (m.t === 'hit') { w.kx = m.vx; w.vy = m.vy; }
    if (m.t === 'full3') { drop(G, m.r, w.p.x + 90, w.p.y); w.p.pend = null; }
    if (m.t === 'round' && !G.br) { w.p.rings = [0, 1, 2].map(() => [Math.random() * 10 | 0, Math.random() * 10 | 0]); w.p.ready = true; }
  };
  G.set.add(w);
}
function think(G, w, t, dt) {
  const p = w.p;
  if (p.dead) return;
  const dist = o => Math.abs(o.x - p.x) + Math.abs(o.y - p.y) * 2;
  const near = list => list.sort((a, b) => dist(a) - dist(b))[0];
  const foe = near([...G.set].filter(o => o !== w && !o.p.dead).map(o => o.p));
  const close = foe && dist(foe) < 350;
  const heal = near(G.items.filter(it => it.r < 0 && it.x > G.L && it.x < G.R));
  const space = [0, 1, 2].filter(k => p.rings[k].length < 3); // 指輪の空きがある手
  const ring = space.length ? near(G.items.filter(it => it.r >= 0 && !w.skip?.has(it.id))) : undefined;
  // 体力が減ったら逃げる(少し回復するまで)
  if (p.hp < HP * 0.35) w.flee = true; else if (p.hp > HP * 0.55) w.flee = false;
  const flee = w.flee && heal; // 回復がなければ逃げずに戦う
  const escape = flee && close;
  const goal = flee ? heal : ring && (!foe || dist(foe) > 280) ? ring : foe;
  if (goal?.r >= 0 && goal.id !== undefined) {
    if (w.goalId !== goal.id) { w.goalId = goal.id; w.since = t; }
    else if (t - w.since > 6) (w.skip ||= new Set()).add(goal.id);
  }
  let vx = 0;
  if (w.ground) w.airDodged = false;
  if (p.stun <= t) {
    if (escape) {
      let dir = Math.sign(p.x - foe.x) || 1;
      if (p.x < G.L + 250) dir = 1; if (p.x > G.R - 250) dir = -1; // 端では敵を飛び越えて逃げる
      vx = dir * 300; p.a = dir > 0 ? -0.4 : Math.PI + 0.4; p.guard = false;
      if (w.ground && Math.random() < 0.15) w.vy = -700;
      // 空中回避
      if (!w.ground && !w.airDodged && dist(foe) < 250 && t - p.dStart > 0.7 && Math.random() < 0.15) {
        w.airDodged = true; p.dStart = t; p.atk = null; w.dodge = { until: t + 0.28, vx: dir * 550, vy: -250 };
      } else if (p.cd[1] <= t && !p.atk && Math.random() < 0.15) startAtk(p, 1, p.a, t); // チョキの突進で離れる
    } else if (goal) {
      const dx = goal.x - p.x, dy = goal.y - p.y, d = Math.hypot(dx, dy), isItem = goal.id !== undefined && goal.r !== undefined;
      p.a = Math.atan2(dy, dx);
      if (Math.abs(dx) > (isItem ? 30 : 55)) vx = Math.sign(dx) * 260;
      if (p.x < G.L + 80) vx = 260; if (p.x > G.R - 80) vx = -260;
      if (w.ground && dy < -70 && Math.random() < 0.12) w.vy = -700;
      if (w.ground && dy > 80 && Math.random() < 0.1) w.drop = t + 0.25; // 下の足場へ降りる
      // ジャンプで届かない高さは、頂点で上向きの空中回避
      if (!w.ground && !w.airDodged && dy < -30 && w.vy > -150 && Math.abs(dx) < 220 && t - p.dStart > 0.7) {
        w.airDodged = true; p.dStart = t; p.atk = null;
        w.dodge = { until: t + 0.28, vx: Math.max(-300, Math.min(300, dx * 3)), vy: -550 };
      }
      if (isItem && goal.r >= 0 && d < 60 && t > w.wait) { w.wait = t + 0.4; startAtk(p, space[Math.random() * space.length | 0], p.a, t); }
      else if (goal === foe && d < 170 && t > w.wait && !p.guard) {
        w.wait = t + 0.2 + Math.random() * 0.25;
        if (foe.atk && Math.random() < 0.15) { p.guard = true; p.gStart = t; w.wait = t + 0.5; }
        else {
          // 相手の技に勝つ手を狙う。遠いときはチョキで突っ込む
          let k = d > 90 ? 1 : Math.random() * 3 | 0;
          if (foe.atk && Math.random() < 0.7) k = (foe.atk.k + 2) % 3;
          if (p.cd[k] > t) k = [0, 1, 2].find(i => p.cd[i] <= t) ?? k;
          startAtk(p, k, p.a, t);
        }
      }
    }
    if (t > w.wait) p.guard = false;
    if (t >= p.pa && G.phase === 'fight') { p.paEnd = t + 10; p.pa = t + 55; fx(G, p.x, p.y - 60, 'プラスアルファ!'); }
  }
  if (p.atk?.k === 1 && phaseOf(p, t)) { vx = Math.cos(p.atk.a) * 700; w.vy = Math.min(w.vy, Math.sin(p.atk.a) * 500); }
  if (p.guard) vx = 0;
  const before = p.y + 24;
  w.vy = Math.min(w.vy + 1800 * dt, 900);
  if (w.dodge && t < w.dodge.until) { vx = w.dodge.vx; w.vy = w.dodge.vy; }
  p.x = Math.max(24, Math.min(G.W - 24, p.x + (vx * (p.slow > t ? 0.6 : 1) + w.kx) * dt));
  w.kx *= Math.pow(0.02, dt);
  p.y += w.vy * dt;
  w.ground = false;
  for (const [x, y, width] of [[0, G.br ? BRGROUND : 440, G.W], ...(w.drop > t ? [] : G.br ? BRLEDGES : LEDGES)])
    if (w.vy >= 0 && before <= y + 1 && p.y + 24 >= y && p.x > x - 10 && p.x < x + width + 10) { p.y = y - 24; w.vy = 0; w.ground = true; }
}
const clean = v => [0, 1, 2].map(k => (Array.isArray(v?.[k]) ? v[k] : []).filter(r => Number.isInteger(r) && r >= 0 && r < 10).slice(0, 3));
const START = [[250, 416], [710, 416]];

function setPhase(G, phase, sec = 0) {
  G.phase = phase; G.end = now() + sec; G.shots = []; G.bolts = []; G.L = 0; G.R = G.W; G.items = [];
  G.set.forEach(ws => {
    Object.assign(ws.p, fresh(), { cd: [0, 0, 0], ready: false, x: G.br ? 300 + ws.id * 1480 : START[ws.id][0], y: G.br ? BRGROUND - 24 : 416, pend: null });
    if (G.br) { ws.p.rings = [[], [], []]; mine(ws); }
    if (phase !== 'result') send(ws, { t: 'round', x: ws.p.x, y: ws.p.y });
  });
}
const fx = (G, x, y, s) => all(G.set, { t: 'fx', x, y, s });

wss.on('connection', (ws, req) => {
  const code = (new URL(req.url, 'http://x').searchParams.get('room') || '').toUpperCase();
  if (!/^[A-Z0-9]{4}$/.test(code)) return ws.close();
  const br = req.url.includes('mode=br'), key = code + br, MAX = br ? 6 : 2;
  const G = rooms.get(key) || { br, W: br ? BRW : 960, items: [], seq: 0, set: new Set(), phase: br ? 'lobby' : 'wait', score: [0, 0], shots: [], bolts: [], L: 0, R: 960, msg: '' };
  if (G.set.size >= MAX) { send(ws, { t: 'full' }); return ws.close(); }
  ws.id = [0, 1, 2, 3, 4, 5].find(i => ![...G.set].some(o => o.id === i));
  const p = (ws.p = { x: 200 + ws.id * 100, y: 200, a: 0, cd: [0, 0, 0], rings: [[], [], []], ...fresh() });
  ws.alive = true;
  G.set.add(ws); rooms.set(key, G);
  if (br && G.phase !== 'lobby') p.dead = true; // 途中参加は観戦
  send(ws, { t: 'welcome', id: ws.id, plats: br ? BRLEDGES : null, W: G.W, H: br ? BRH : 540, ground: br ? BRGROUND : 440 });
  if (!br && req.url.includes('cpu=1') && G.set.size === 1) addBot(G, 1);
  if (!br && G.set.size === 2) { G.score = [0, 0]; G.msg = ''; setPhase(G, 'pick', 60); }

  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m) return;
    const t = now(), busy = p.dead || p.stun > t || G.phase === 'pick' || G.phase === 'result';
    if (m.t === 's' && [m.x, m.y, m.a].every(Number.isFinite)) Object.assign(p, { x: m.x, y: m.y, a: m.a });
    if (m.t === 'start' && G.br && G.phase === 'lobby') {
      for (let i = 0; i < 6; i++) if (![...G.set].some(o => o.id === i)) addBot(G, i);
      setPhase(G, 'fight'); G.set.forEach(o => (o.p.pa = now() + 45)); G.began = G.spawned = now();
      for (let i = 0; i < 15; i++) spawn(G);
    }
    if (m.t === 'swap' && p.pend) {
      const { k, r } = p.pend; p.pend = null;
      if ([0, 1, 2].includes(m.i)) { drop(G, p.rings[k][m.i], p.x, p.y); p.rings[k][m.i] = r; mine(ws); }
      else drop(G, r, p.x, p.y);
    }
    if (m.t === 'rings' && !G.br) { p.rings = clean(m.r); p.ready = !!m.ready; }
    if (m.t === 'atk' && ATK[m.k] && Number.isFinite(m.a) && !busy) startAtk(p, m.k, m.a, t);
    if (m.t === 'alpha' && !busy && G.phase === 'fight' && t >= p.pa) { p.paEnd = t + 10; p.pa = t + 55; fx(G, p.x, p.y - 60, 'プラスアルファ!'); }
    if (m.t === 'g') {
      if (m.on && !busy && !p.atk) { p.guard = true; p.gStart = t; } else p.guard = false;
    }
    if (m.t === 'dodge' && !busy && t - p.dStart > 0.7) { p.dStart = t; p.guard = false; p.atk = null; }
  });
  ws.on('pong', () => (ws.alive = true));
  ws.on('close', () => {
    G.set.delete(ws);
    if (![...G.set].some(o => !o.bot)) return rooms.delete(key);
    if (G.br) return;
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
  if (n[5]) a.hp = Math.min(HP, a.hp + dmg * (n[5] === 3 ? 1 : 0.2 * n[5]));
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
  // 指輪を攻撃して装着
  for (const ws of list) {
    const p = ws.p;
    if (!G.br || p.dead) continue;
    G.items = G.items.filter(it => {
      if (it.r < 0) { if (Math.hypot(it.x - p.x, it.y - p.y) > 40) return true; p.hp = Math.min(HP, p.hp + 30); fx(G, it.x, it.y - 30, '+30'); return false; }
      if (!phaseOf(p, t) || p.atk.took || p.pend || !touch(circleOf(p), it, 18)) return true;
      const k = p.atk.k; p.atk.took = true;
      if (p.rings[k].length < 3) { p.rings[k].push(it.r); mine(ws); }
      else { p.pend = { k, r: it.r }; send(ws, { t: 'full3', k, r: it.r }); }
      return false;
    });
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
  const over = G.phase === 'fight' && t - G.began > (G.br ? 30 : 50);
  if (G.br && G.phase === 'fight' && t - G.spawned > 10) { G.spawned = t; if (G.items.length < 20) spawn(G); }
  const total = list.reduce((v, ws) => v + ws.p.hp, 0);
  G.speed = !G.br && over && G.R - G.L > 300 ? (total >= 195 ? 3 : total >= 105 ? 2 : 1) : 0;
  const v = G.br ? (over && G.R - G.L > 600 ? 25 : 0) : [0, 4, 8, 14][G.speed];
  G.L += v * dt; G.R -= v * dt;
  for (const { p } of list) {
    const alive = !p.dead;
    if (p.atk && t - p.atk.start > ATK[p.atk.k].wind + ATK[p.atk.k].act + ATK[p.atk.k].rec) p.atk = null;
    p.gg = Math.max(0, Math.min(100, p.gg + (p.guard ? -15 : 25) * dt));
    if (p.guard && !p.gg) { p.guard = false; p.stun = t + 2; }
    if (p.pois > t) p.hp -= p.poisD * dt;
    if (p.x < G.L || p.x > G.R) p.hp -= 6 * dt;
    p.hp = Math.max(0, p.hp);
    if (G.phase === 'fight' && !p.hp) p.dead = true;
    if (G.br && alive && p.dead) { p.rings.flat().forEach(r => drop(G, r, p.x + Math.random() * 160 - 80, p.y)); p.atk = null; }
    if (G.phase === 'lobby') p.hp = HP;
    if (G.phase === 'wait') p.hp = HP;
  }
}

function flow(G, t) {
  const list = [...G.set];
  if (G.br) {
    const live = list.filter(ws => !ws.p.dead);
    if (G.phase === 'fight' && (live.length <= 1 || !live.some(o => !o.bot))) { G.winner = live[0]?.id ?? -1; setPhase(G, 'result', 5); }
    else if (G.phase === 'result' && t > G.end) { list.forEach(o => o.bot && G.set.delete(o)); setPhase(G, 'lobby'); }
    return;
  }
  if (G.phase === 'pick' && (t > G.end || list.every(ws => ws.p.ready))) { G.msg = ''; setPhase(G, 'fight'); G.began = now(); list.forEach(o => (o.p.pa = now() + 45)); }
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
    G.set.forEach(w => w.bot && ['fight', 'lobby'].includes(G.phase) && think(G, w, t, dt));
    if (['fight', 'wait', 'lobby'].includes(G.phase)) step(G, t, dt);
    flow(G, t);
    all(G.set, {
      t: 'w', phase: G.phase, left: Math.ceil(G.end - t), score: G.score, winner: G.winner, L: G.L, R: G.R, speed: G.speed || 0, items: G.items,
      shots: G.shots.map(q => ({ x: q.x, y: q.y, k: q.k, r: q.r })),
      bolts: G.bolts.map(q => ({ x: q.x, y: q.y, r: q.r })),
      p: [...G.set].map(({ id, p }) => ({
        id, x: p.x, y: p.y, a: p.a, hp: p.hp, gg: p.gg, g: p.guard, inv: t - p.dStart < 0.3, ready: p.ready,
        stun: p.stun > t, dead: p.dead, pa: p.paEnd > t, paLeft: Math.max(0, Math.ceil(p.pa - t)), slow: p.slow > t, pois: p.pois > t,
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
