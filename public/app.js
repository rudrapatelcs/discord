const state = {
  ws: null,
  self: null,
  channels: [],
  currentTextChannelId: 'general',
  history: {},
  users: [],
  voiceRooms: {},
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  localStream: null,
  currentVoiceChannelId: null,
  peers: new Map()
};

const els = {
  connectionDot: document.querySelector('#connectionDot'),
  statusText: document.querySelector('#statusText'),
  displayName: document.querySelector('#displayName'),
  saveName: document.querySelector('#saveName'),
  textChannels: document.querySelector('#textChannels'),
  voiceChannels: document.querySelector('#voiceChannels'),
  currentChannel: document.querySelector('#currentChannel'),
  messages: document.querySelector('#messages'),
  chatForm: document.querySelector('#chatForm'),
  messageInput: document.querySelector('#messageInput'),
  members: document.querySelector('#members'),
  voiceTitle: document.querySelector('#voiceTitle'),
  voiceSubtitle: document.querySelector('#voiceSubtitle'),
  voicePeers: document.querySelector('#voicePeers'),
  leaveVoice: document.querySelector('#leaveVoice'),
  remoteAudio: document.querySelector('#remoteAudio')
};

connect();

els.chatForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const body = els.messageInput.value.trim();
  if (!body) return;
  send({ type: 'chat', channelId: state.currentTextChannelId, body });
  els.messageInput.value = '';
});

els.saveName.addEventListener('click', saveName);
els.displayName.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') saveName();
});
els.leaveVoice.addEventListener('click', () => send({ type: 'leaveVoice' }));

function connect() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  state.ws = new WebSocket(`${protocol}//${location.host}/ws`);
  setStatus(false, 'Connecting…');

  state.ws.addEventListener('open', () => setStatus(true, 'Connected'));
  state.ws.addEventListener('close', () => {
    setStatus(false, 'Disconnected — retrying…');
    closeAllPeers();
    setTimeout(connect, 1500);
  });
  state.ws.addEventListener('message', async (event) => {
    const message = JSON.parse(event.data);
    await handleMessage(message);
  });
}

async function handleMessage(message) {
  switch (message.type) {
    case 'hello':
      state.self = message.self;
      state.channels = message.channels;
      state.users = message.users;
      state.history = message.history || {};
      state.voiceRooms = message.voiceRooms || {};
      state.iceServers = message.iceServers || state.iceServers;
      els.displayName.value = localStorage.getItem('displayName') || state.self.name;
      if (localStorage.getItem('displayName')) saveName();
      renderChannels();
      renderMessages();
      renderMembers();
      renderVoiceRooms();
      break;
    case 'presence':
      state.users = message.users;
      renderMembers();
      break;
    case 'chat':
      state.history[message.channelId] ||= [];
      state.history[message.channelId].push(message);
      if (state.history[message.channelId].length > 100) state.history[message.channelId].shift();
      if (message.channelId === state.currentTextChannelId) appendMessage(message);
      break;
    case 'voiceRooms':
      state.voiceRooms = message.rooms || {};
      renderVoiceRooms();
      break;
    case 'voiceJoined':
      state.currentVoiceChannelId = message.channelId;
      await ensureLocalStream();
      renderVoiceState();
      for (const peer of message.peers) await createPeer(peer.id, true);
      break;
    case 'voiceLeft':
      leaveVoiceLocally();
      break;
    case 'voicePeerJoined':
      if (message.channelId === state.currentVoiceChannelId) {
        addSystemMessage(`${message.peer.name} joined voice.`);
      }
      break;
    case 'voicePeerLeft':
      removePeer(message.peerId);
      addSystemMessage('A user left voice.');
      break;
    case 'rtc-offer':
      await onRtcOffer(message.from, message.description);
      break;
    case 'rtc-answer':
      await onRtcAnswer(message.from, message.description);
      break;
    case 'rtc-ice-candidate':
      await onRtcCandidate(message.from, message.candidate);
      break;
    case 'error':
      addSystemMessage(message.message || 'Server error.');
      break;
  }
}

function send(payload) {
  if (state.ws?.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function saveName() {
  const name = els.displayName.value.trim().slice(0, 28);
  if (!name) return;
  localStorage.setItem('displayName', name);
  send({ type: 'setName', name });
}

function renderChannels() {
  els.textChannels.innerHTML = '';
  els.voiceChannels.innerHTML = '';

  for (const channel of state.channels) {
    const button = document.createElement('button');
    button.className = 'channel';
    button.type = 'button';
    if (channel.type === 'text') {
      button.classList.toggle('active', channel.id === state.currentTextChannelId);
      button.innerHTML = `<span># ${escapeHtml(channel.name)}</span>`;
      button.addEventListener('click', () => {
        state.currentTextChannelId = channel.id;
        renderChannels();
        renderMessages();
      });
      els.textChannels.append(button);
    } else {
      const count = state.voiceRooms[channel.id]?.length || 0;
      button.innerHTML = `<span>🔊 ${escapeHtml(channel.name)}</span><span class="count">${count}</span>`;
      button.addEventListener('click', () => joinVoice(channel.id));
      els.voiceChannels.append(button);
    }
  }
}

function renderVoiceRooms() {
  renderChannels();
  renderVoiceState();
}

function renderMessages() {
  const channel = state.channels.find((c) => c.id === state.currentTextChannelId);
  els.currentChannel.textContent = `# ${channel?.name || state.currentTextChannelId}`;
  els.messageInput.placeholder = `Message #${channel?.name || state.currentTextChannelId}`;
  els.messages.innerHTML = '';
  for (const message of state.history[state.currentTextChannelId] || []) appendMessage(message);
}

function appendMessage(message) {
  const row = document.createElement('article');
  row.className = 'message';
  const initial = (message.user?.name || '?').slice(0, 1).toUpperCase();
  row.innerHTML = `
    <div class="avatar" style="background:${escapeAttr(message.user?.color || '#5865f2')}">${escapeHtml(initial)}</div>
    <div>
      <div class="message-meta">
        <span class="message-name" style="color:${escapeAttr(message.user?.color || '#fff')}">${escapeHtml(message.user?.name || 'Unknown')}</span>
        <time class="message-time">${new Date(message.createdAt).toLocaleTimeString()}</time>
      </div>
      <div class="message-body"></div>
    </div>`;
  row.querySelector('.message-body').textContent = message.body;
  els.messages.append(row);
  els.messages.scrollTop = els.messages.scrollHeight;
}

function addSystemMessage(text) {
  const div = document.createElement('div');
  div.className = 'system-message';
  div.textContent = text;
  els.messages.append(div);
  els.messages.scrollTop = els.messages.scrollHeight;
}

function renderMembers() {
  els.members.innerHTML = '';
  for (const user of state.users) {
    const row = document.createElement('div');
    row.className = 'member';
    row.innerHTML = `<span class="mini-avatar" style="background:${escapeAttr(user.color)}"></span><span>${escapeHtml(user.name)}${user.id === state.self?.id ? ' (you)' : ''}</span>`;
    els.members.append(row);
  }
}

function renderVoiceState() {
  const channel = state.channels.find((c) => c.id === state.currentVoiceChannelId);
  els.leaveVoice.disabled = !state.currentVoiceChannelId;
  els.voiceTitle.textContent = channel ? `Connected: ${channel.name}` : 'Voice disconnected';
  els.voiceSubtitle.textContent = channel ? 'WebRTC voice is active in this browser tab.' : 'Join a voice channel to talk.';
  els.voicePeers.innerHTML = '';
  const users = state.currentVoiceChannelId ? (state.voiceRooms[state.currentVoiceChannelId] || []) : [];
  for (const user of users) {
    const row = document.createElement('div');
    row.className = 'voice-peer';
    row.innerHTML = `<span class="mini-avatar" style="background:${escapeAttr(user.color)}"></span><span>${escapeHtml(user.name)}${user.id === state.self?.id ? ' (you)' : ''}</span>`;
    els.voicePeers.append(row);
  }
}

async function joinVoice(channelId) {
  try {
    await ensureLocalStream();
    send({ type: 'joinVoice', channelId });
  } catch (error) {
    addSystemMessage(`Microphone permission failed: ${error.message}`);
  }
}

async function ensureLocalStream() {
  if (!state.localStream) {
    state.localStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: false });
  }
  return state.localStream;
}

async function createPeer(peerId, initiator) {
  if (state.peers.has(peerId)) return state.peers.get(peerId).pc;
  const pc = new RTCPeerConnection({ iceServers: state.iceServers });
  const remoteStream = new MediaStream();
  state.localStream?.getTracks().forEach((track) => pc.addTrack(track, state.localStream));

  pc.addEventListener('icecandidate', (event) => {
    if (event.candidate) send({ type: 'rtc-ice-candidate', to: peerId, candidate: event.candidate });
  });
  pc.addEventListener('track', (event) => {
    event.streams[0].getTracks().forEach((track) => remoteStream.addTrack(track));
    attachRemoteAudio(peerId, remoteStream);
  });
  pc.addEventListener('connectionstatechange', () => {
    if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) removePeer(peerId);
  });

  state.peers.set(peerId, { pc, remoteStream });

  if (initiator) {
    const offer = await pc.createOffer({ offerToReceiveAudio: true });
    await pc.setLocalDescription(offer);
    send({ type: 'rtc-offer', to: peerId, description: pc.localDescription });
  }
  return pc;
}

async function onRtcOffer(peerId, description) {
  await ensureLocalStream();
  const pc = await createPeer(peerId, false);
  await pc.setRemoteDescription(description);
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  send({ type: 'rtc-answer', to: peerId, description: pc.localDescription });
}

async function onRtcAnswer(peerId, description) {
  const peer = state.peers.get(peerId);
  if (peer && !peer.pc.currentRemoteDescription) await peer.pc.setRemoteDescription(description);
}

async function onRtcCandidate(peerId, candidate) {
  const peer = state.peers.get(peerId) || { pc: await createPeer(peerId, false) };
  try { await peer.pc.addIceCandidate(candidate); } catch (_err) {}
}

function attachRemoteAudio(peerId, stream) {
  let audio = document.querySelector(`audio[data-peer-id="${CSS.escape(peerId)}"]`);
  if (!audio) {
    audio = document.createElement('audio');
    audio.autoplay = true;
    audio.playsInline = true;
    audio.dataset.peerId = peerId;
    els.remoteAudio.append(audio);
  }
  audio.srcObject = stream;
}

function removePeer(peerId) {
  const peer = state.peers.get(peerId);
  if (peer) {
    peer.pc.close();
    state.peers.delete(peerId);
  }
  document.querySelector(`audio[data-peer-id="${CSS.escape(peerId)}"]`)?.remove();
}

function closeAllPeers() {
  for (const peerId of [...state.peers.keys()]) removePeer(peerId);
}

function leaveVoiceLocally() {
  closeAllPeers();
  state.currentVoiceChannelId = null;
  if (state.localStream) {
    state.localStream.getTracks().forEach((track) => track.stop());
    state.localStream = null;
  }
  renderVoiceState();
}

function setStatus(online, text) {
  els.connectionDot.classList.toggle('online', online);
  els.statusText.textContent = text;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}
function escapeAttr(value) {
  return escapeHtml(value).replace(/`/g, '&#96;');
}
