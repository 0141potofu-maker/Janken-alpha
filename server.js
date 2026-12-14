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
const MAX = 6, rooms = new Map();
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
const fresh = () => ({ hp: 100, gg: 100, atk: null, guard: false, gStart: 0, dStart: -9, stun: 0, dead: 0 });

wss.on('connection', (ws, req) => {
  const code = (new URL(req.url, 'http://x').searchParams.get('room') || '').toUpperCase();
  if (!/^[A-Z0-9]{4}$/.test(code)) return ws.close();
  const room = rooms.get(code) || new Set();
  if (room.size >= MAX) { send(ws, { t: 'full' }); return ws.close(); }
  const used = new Set([...room].map(o => o.id));
  ws.id = [0, 1, 2, 3, 4, 5].find(i => !used.has(i));
  const p = (ws.p = { x: 150 + ws.id * 130, y: 200, a: 0, cd: [0, 0, 0], ...fresh() });
  ws.alive = true;
  room.add(ws); rooms.set(code, room);
  send(ws, { t: 'welcome', id: ws.id });

  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const t = now(), busy = p.dead || p.stun > t;
    if (m?.t === 's' && [m.x, m.y, m.a].every(Number.isFinite)) Object.assign(p, { x: m.x, y: m.y, a: m.a });
    if (m?.t === 'atk' && ATK[m.k] && Number.isFinite(m.a) && !busy && !p.atk && p.cd[m.k] <= t + 0.1) {
      p.atk = { k: m.k, a: m.a, start: t, hit: new Set() };
      p.cd[m.k] = t + ATK[m.k].cd;
      p.guard = false;
    }
    if (m?.t === 'g') {
      if (m.on && !busy && !p.atk) { p.guard = true; p.gStart = t; }
      else p.guard = false;
    }
    if (m?.t === 'dodge' && !busy && t - p.dStart > 0.7) { p.dStart = t; p.guard = false; p.atk = null; }
  });
  ws.on('pong', () => (ws.alive = true));
  ws.on('close', () => { room.delete(ws); if (!room.size) rooms.delete(code); });
});

const circleOf = p => {
  const s = ATK[p.atk.k];
  return { x: p.x + Math.cos(p.atk.a) * s.off, y: p.y + Math.sin(p.atk.a) * s.off, r: s.r };
};
const touch = (a, b, br) => Math.hypot(a.x - b.x, a.y - b.y) < a.r + br;
const phase = (p, t, early = 0) => {
  if (!p.atk) return false;
  const s = ATK[p.atk.k], e = t - p.atk.start;
  return e >= s.wind - early && e <= s.wind + s.act;
};

let last = now();
setInterval(() => {
  const t = now(), dt = t - last; last = t;
  rooms.forEach(room => {
    const list = [...room];
    // 1. じゃんけん打ち消し
    for (const A of list) for (const B of list) {
      const a = A.p, b = B.p;
      if (A === B || !phase(a, t) || !phase(b, t, 0.1) || !touch(circleOf(a), circleOf(b), circleOf(b).r)) continue;
      const diff = (a.atk.k - b.atk.k + 3) % 3, c = circleOf(b);
      if (diff === 0) { a.atk = b.atk = null; send(A, { t: 'cancel' }); send(B, { t: 'cancel' }); all(room, { t: 'fx', x: c.x, y: c.y, s: 'あいこ!' }); }
      else if (diff === 2) { b.atk = null; send(B, { t: 'cancel' }); all(room, { t: 'fx', x: c.x, y: c.y, s: '打ち消し!' }); }
    }
    // 2. 命中
    for (const A of list) {
      const a = A.p;
      if (!phase(a, t)) continue;
      const s = ATK[a.atk.k], c = circleOf(a);
      for (const B of list) {
        const b = B.p;
        if (A === B || b.dead || a.atk.hit.has(B.id) || !touch(c, b, 24)) continue;
        a.atk.hit.add(B.id);
        const dodging = t - b.dStart < 0.3;
        const justG = b.guard && t - b.gStart < JUST;
        if (dodging || justG) {
          if (justG || t - b.dStart < JUST) {
            send(B, { t: 'just' });
            all(room, { t: 'fx', x: b.x, y: b.y - 40, s: dodging ? 'ジャスト回避!' : 'ジャスト防御!' });
          }
          continue;
        }
        if (b.guard) {
          b.gg -= s.dmg * (a.atk.k === 0 ? 2.4 : 1.6);
          if (b.gg <= 0) { b.gg = 0; b.guard = false; b.stun = t + 2; all(room, { t: 'fx', x: b.x, y: b.y - 40, s: 'ガード崩し!' }); }
          continue;
        }
        b.hp = Math.max(0, b.hp - s.dmg);
        b.atk = null;
        b.stun = t + 0.25;
        send(B, { t: 'hit', vx: Math.cos(a.atk.a) * s.kb, vy: Math.sin(a.atk.a) * s.kb - s.kb * 0.5 });
        all(room, { t: 'fx', x: b.x, y: b.y - 30, s: '-' + s.dmg });
        if (!b.hp) b.dead = t + 3;
      }
    }
    // 3. 時間経過
    for (const { p } of list) {
      if (p.atk && t - p.atk.start > ATK[p.atk.k].wind + ATK[p.atk.k].act + ATK[p.atk.k].rec) p.atk = null;
      p.gg = Math.max(0, Math.min(100, p.gg + (p.guard ? -15 : 25) * dt));
      if (p.guard && !p.gg) { p.guard = false; p.stun = t + 2; }
      if (p.dead && t > p.dead) Object.assign(p, fresh());
    }
    all(room, { t: 'w', p: list.map(({ id, p }) => ({
      id, x: p.x, y: p.y, a: p.a, hp: p.hp, gg: p.gg, g: p.guard, inv: t - p.dStart < 0.3,
      stun: p.stun > t, dead: !!p.dead,
      atk: p.atk && { k: p.atk.k, a: p.atk.a, e: t - p.atk.start },
    })) });
  });
}, 33);

// 切れた接続を掃除する
setInterval(() => wss.clients.forEach(ws => {
  if (!ws.alive) return ws.terminate();
  ws.alive = false; ws.ping();
}), 30000);

server.listen(process.env.PORT || 3000);
