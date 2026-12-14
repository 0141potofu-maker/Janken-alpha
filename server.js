const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const MAX = 6;
const rooms = new Map(); // 部屋コード -> Set<ws>

const server = http.createServer((req, res) => {
  fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
    if (err) { res.writeHead(500); return res.end('index.html not found'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 1024 });
const send = (ws, msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg));
const others = (ws, msg) => rooms.get(ws.room)?.forEach(o => o !== ws && send(o, msg));

wss.on('connection', (ws, req) => {
  const code = (new URL(req.url, 'http://x').searchParams.get('room') || '').toUpperCase();
  if (!/^[A-Z0-9]{4}$/.test(code)) return ws.close();
  const room = rooms.get(code) || new Set();
  if (room.size >= MAX) { send(ws, { t: 'full' }); return ws.close(); }
  const used = new Set([...room].map(o => o.slot));
  ws.slot = [0, 1, 2, 3, 4, 5].find(i => !used.has(i));
  ws.room = code;
  ws.alive = true;
  room.add(ws);
  rooms.set(code, room);
  send(ws, { t: 'welcome', id: ws.slot });

  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m?.t !== 's' || ![m.x, m.y, m.a].every(Number.isFinite)) return;
    others(ws, { t: 's', id: ws.slot, x: m.x, y: m.y, a: m.a });
  });
  ws.on('pong', () => (ws.alive = true));
  ws.on('close', () => {
    others(ws, { t: 'leave', id: ws.slot });
    room.delete(ws);
    if (!room.size) rooms.delete(code);
  });
});

// 切れた接続を掃除する
setInterval(() => wss.clients.forEach(ws => {
  if (!ws.alive) return ws.terminate();
  ws.alive = false;
  ws.ping();
}), 30000);

server.listen(process.env.PORT || 3000);
