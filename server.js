'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const compression = require('compression');
const helmet = require('helmet');
const http = require('http');
const WebSocket = require('ws');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const HISTORY_FILE = path.join(DATA_DIR, 'messages.jsonl');
const MAX_HISTORY_PER_CHANNEL = Number(process.env.MAX_HISTORY_PER_CHANNEL || 80);
const MAX_MESSAGE_LENGTH = Number(process.env.MAX_MESSAGE_LENGTH || 2000);
const HEARTBEAT_INTERVAL_MS = 30000;

const channels = [
  { id: 'general', name: 'general', type: 'text' },
  { id: 'random', name: 'random', type: 'text' },
  { id: 'voice-lounge', name: 'Voice Lounge', type: 'voice' }
];

const textChannelIds = new Set(channels.filter((c) => c.type === 'text').map((c) => c.id));
const voiceChannelIds = new Set(channels.filter((c) => c.type === 'voice').map((c) => c.id));
const clients = new Map(); // id -> client state
const history = new Map(); // channelId -> messages[]
const voiceRooms = new Map(); // voiceChannelId -> Set(clientId)

for (const channel of channels) {
  if (channel.type === 'text') history.set(channel.id, []);
  if (channel.type === 'voice') voiceRooms.set(channel.id, new Set());
}

fs.mkdirSync(DATA_DIR, { recursive: true });
loadHistory();

const app = express();
app.disable('x-powered-by');
app.use(compression());
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false
  })
);
app.use(express.static(path.join(__dirname, 'public'), { maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0 }));

app.get('/healthz', (_req, res) => {
  res.json({ ok: true, clients: clients.size, uptime: process.uptime() });
});

app.get('/api/config', (_req, res) => {
  res.json({
    channels,
    iceServers: parseIceServers()
  });
});

const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: '/ws', maxPayload: 32 * 1024 });

wss.on('connection', (ws) => {
  const id = crypto.randomUUID();
  const client = {
    id,
    ws,
    name: `Guest-${id.slice(0, 4)}`,
    color: colorFromId(id),
    joinedAt: Date.now(),
    currentVoiceChannelId: null,
    isAlive: true
  };
  clients.set(id, client);

  ws.on('pong', () => {
    client.isAlive = true;
  });

  send(client, 'hello', {
    self: publicUser(client),
    channels,
    users: onlineUsers(),
    history: Object.fromEntries(history),
    voiceRooms: voiceSnapshot(),
    iceServers: parseIceServers()
  });
  broadcastPresence();

  ws.on('message', (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch (_err) {
      return send(client, 'error', { message: 'Invalid JSON message.' });
    }
    handleClientMessage(client, message);
  });

  ws.on('close', () => disconnectClient(client));
  ws.on('error', () => disconnectClient(client));
});

const interval = setInterval(() => {
  for (const client of clients.values()) {
    if (!client.isAlive) {
      disconnectClient(client);
      try { client.ws.terminate(); } catch (_err) {}
      continue;
    }
    client.isAlive = false;
    try { client.ws.ping(); } catch (_err) {}
  }
}, HEARTBEAT_INTERVAL_MS);

wss.on('close', () => clearInterval(interval));

server.listen(PORT, HOST, () => {
  console.log(`Lightcord listening on http://${HOST}:${PORT}`);
});

function handleClientMessage(client, message) {
  if (!message || typeof message.type !== 'string') {
    return send(client, 'error', { message: 'Message type is required.' });
  }

  switch (message.type) {
    case 'setName': {
      const name = cleanString(message.name, 28) || client.name;
      client.name = name;
      broadcastPresence();
      break;
    }
    case 'chat': {
      const channelId = cleanString(message.channelId, 64);
      const body = cleanString(message.body, MAX_MESSAGE_LENGTH);
      if (!textChannelIds.has(channelId)) return send(client, 'error', { message: 'Unknown text channel.' });
      if (!body) return;
      const chatMessage = {
        id: crypto.randomUUID(),
        channelId,
        body,
        user: publicUser(client),
        createdAt: new Date().toISOString()
      };
      rememberMessage(chatMessage);
      broadcast('chat', chatMessage);
      break;
    }
    case 'joinVoice': {
      const channelId = cleanString(message.channelId, 64);
      if (!voiceChannelIds.has(channelId)) return send(client, 'error', { message: 'Unknown voice channel.' });
      joinVoice(client, channelId);
      break;
    }
    case 'leaveVoice': {
      leaveVoice(client);
      break;
    }
    case 'rtc-offer':
    case 'rtc-answer':
    case 'rtc-ice-candidate': {
      relayRtc(client, message);
      break;
    }
    default:
      send(client, 'error', { message: `Unknown message type: ${message.type}` });
  }
}

function joinVoice(client, channelId) {
  if (client.currentVoiceChannelId === channelId) return;
  leaveVoice(client, false);
  const room = voiceRooms.get(channelId);
  const existingPeers = [...room].map((id) => publicUser(clients.get(id))).filter(Boolean);
  room.add(client.id);
  client.currentVoiceChannelId = channelId;

  send(client, 'voiceJoined', { channelId, peers: existingPeers });
  for (const peerId of room) {
    if (peerId === client.id) continue;
    const peer = clients.get(peerId);
    if (peer) send(peer, 'voicePeerJoined', { channelId, peer: publicUser(client) });
  }
  broadcast('voiceRooms', { rooms: voiceSnapshot() });
}

function leaveVoice(client, notifySelf = true) {
  const channelId = client.currentVoiceChannelId;
  if (!channelId) return;
  const room = voiceRooms.get(channelId);
  if (room) room.delete(client.id);
  client.currentVoiceChannelId = null;

  if (notifySelf) send(client, 'voiceLeft', { channelId });
  for (const peerId of room || []) {
    const peer = clients.get(peerId);
    if (peer) send(peer, 'voicePeerLeft', { channelId, peerId: client.id });
  }
  broadcast('voiceRooms', { rooms: voiceSnapshot() });
}

function relayRtc(client, message) {
  const targetId = cleanString(message.to, 128);
  const target = clients.get(targetId);
  if (!target) return;
  if (!client.currentVoiceChannelId || client.currentVoiceChannelId !== target.currentVoiceChannelId) return;
  send(target, message.type, {
    from: client.id,
    description: message.description,
    candidate: message.candidate
  });
}

function disconnectClient(client) {
  if (!clients.has(client.id)) return;
  leaveVoice(client, false);
  clients.delete(client.id);
  broadcastPresence();
}

function send(client, type, payload = {}) {
  if (!client || client.ws.readyState !== WebSocket.OPEN) return;
  client.ws.send(JSON.stringify({ type, ...payload }));
}

function broadcast(type, payload = {}) {
  for (const client of clients.values()) send(client, type, payload);
}

function broadcastPresence() {
  broadcast('presence', { users: onlineUsers() });
}

function onlineUsers() {
  return [...clients.values()].map(publicUser);
}

function publicUser(client) {
  if (!client) return null;
  return {
    id: client.id,
    name: client.name,
    color: client.color,
    voiceChannelId: client.currentVoiceChannelId
  };
}

function voiceSnapshot() {
  return Object.fromEntries(
    [...voiceRooms.entries()].map(([channelId, ids]) => [
      channelId,
      [...ids].map((id) => publicUser(clients.get(id))).filter(Boolean)
    ])
  );
}

function rememberMessage(message) {
  const list = history.get(message.channelId) || [];
  list.push(message);
  while (list.length > MAX_HISTORY_PER_CHANNEL) list.shift();
  history.set(message.channelId, list);
  fs.appendFile(HISTORY_FILE, `${JSON.stringify(message)}\n`, (err) => {
    if (err) console.error('Failed to persist message:', err.message);
  });
}

function loadHistory() {
  if (!fs.existsSync(HISTORY_FILE)) return;
  const lines = fs.readFileSync(HISTORY_FILE, 'utf8').split('\n').filter(Boolean).slice(-MAX_HISTORY_PER_CHANNEL * 5);
  for (const line of lines) {
    try {
      const message = JSON.parse(line);
      if (!textChannelIds.has(message.channelId)) continue;
      const list = history.get(message.channelId) || [];
      list.push(message);
      while (list.length > MAX_HISTORY_PER_CHANNEL) list.shift();
      history.set(message.channelId, list);
    } catch (_err) {}
  }
}

function cleanString(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength);
}

function colorFromId(id) {
  return `#${crypto.createHash('sha1').update(id).digest('hex').slice(0, 6)}`;
}

function parseIceServers() {
  if (!process.env.RTC_ICE_SERVERS) {
    return [{ urls: 'stun:stun.l.google.com:19302' }];
  }
  try {
    const parsed = JSON.parse(process.env.RTC_ICE_SERVERS);
    return Array.isArray(parsed) ? parsed : [{ urls: 'stun:stun.l.google.com:19302' }];
  } catch (_err) {
    return [{ urls: 'stun:stun.l.google.com:19302' }];
  }
}
