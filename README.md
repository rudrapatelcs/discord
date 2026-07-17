# Lightcord

A lightweight Discord-like website designed for a small VPS, with:

- realtime text chat over WebSocket
- simple text channels
- online member list
- voice channel using browser WebRTC audio
- built-in WebRTC signaling service over the same WebSocket connection
- JSONL message history on disk

This project intentionally avoids a heavy database or media server so it can run on a 2 GB RAM VPS. Voice uses peer-to-peer WebRTC mesh, which is best for small rooms. For large voice rooms, add a real SFU such as LiveKit, Janus, mediasoup, or Jitsi.

## Requirements

- Node.js 18+
- HTTPS in production for microphone/WebRTC access. Use Nginx or Caddy as a reverse proxy with TLS.

## Run locally

```bash
npm install
npm start
```

Open `http://localhost:3000`.

## VPS deployment

```bash
git clone <your-repo-url> lightcord
cd lightcord
npm ci --omit=dev
PORT=3000 NODE_ENV=production npm start
```

Recommended reverse proxy:

```nginx
server {
  server_name chat.example.com;

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }

  location /ws {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
  }
}
```

## WebRTC / RTC configuration

By default the app uses Google's public STUN server:

```json
[{ "urls": "stun:stun.l.google.com:19302" }]
```

For reliable voice across strict NATs and mobile networks, run or buy a TURN service and set `RTC_ICE_SERVERS`:

```bash
export RTC_ICE_SERVERS='[
  {"urls":"stun:stun.l.google.com:19302"},
  {"urls":"turn:turn.example.com:3478","username":"user","credential":"pass"}
]'
npm start
```

A 2 GB VPS can run the web app and a small coturn instance, but avoid hosting a heavy SFU on the same box unless your rooms are tiny.

## Docker

```bash
docker build -t lightcord .
docker run -p 3000:3000 -v lightcord-data:/app/data lightcord
```

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | HTTP bind address |
| `DATA_DIR` | `./data` | Directory for JSONL message history |
| `MAX_HISTORY_PER_CHANNEL` | `80` | Recent messages sent to new users |
| `MAX_MESSAGE_LENGTH` | `2000` | Max characters per text message |
| `RTC_ICE_SERVERS` | Google STUN | JSON array passed to `RTCPeerConnection` |

## Scaling notes for a 2 GB RAM VPS

- Text chat: this app should handle small communities easily.
- Voice: peer-to-peer mesh means each user sends audio to every other user. Keep rooms small, roughly 2-8 users depending on clients and networks.
- For bigger voice rooms, keep this app as the UI/signaling layer and integrate an SFU/RTC service.
- Use swap, systemd restart policies, and a reverse proxy with TLS.
