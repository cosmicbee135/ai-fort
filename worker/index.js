const MAX_PLAYERS = 8;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]{6})$/);
    if (!match) return env.ASSETS.fetch(request);

    if (request.method !== 'GET') {
      return new Response('Method not allowed', { status: 405 });
    }

    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket upgrade required', {
        status: 426,
        headers: { Upgrade: 'websocket' },
      });
    }

    const id = env.ROOMS.idFromName(match[1]);
    return env.ROOMS.get(id).fetch(request);
  },
};

export class MatchRoom {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async fetch(request) {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length >= MAX_PLAYERS) {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify({ type: 'error', message: 'This room is full (maximum 8 players).' }));
      server.close(1008, 'Room is full');
      return new Response(null, { status: 101, webSocket: client });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const angle = sockets.length * 2.4;
    const player = {
      id: crypto.randomUUID(),
      x: 2 + Math.cos(angle) * 3,
      y: 0.1,
      z: 6 + Math.sin(angle) * 3,
      yaw: 0,
      lastUpdate: 0,
    };
    const existingPlayers = sockets
      .map((socket) => socket.deserializeAttachment())
      .filter((state) => state && !state.left)
      .map(({ id, x, y, z, yaw }) => ({ id, x, y, z, yaw }));

    server.serializeAttachment(player);
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({
      type: 'welcome',
      you: { id: player.id, x: player.x, y: player.y, z: player.z, yaw: player.yaw },
      players: existingPlayers,
    }));
    this.broadcast({
      type: 'player',
      player: { id: player.id, x: player.x, y: player.y, z: player.z, yaw: player.yaw },
    }, server);

    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket, message) {
    if (typeof message !== 'string' || message.length > 512) {
      socket.close(1008, 'Invalid message');
      return;
    }

    let update;
    try {
      update = JSON.parse(message);
    } catch {
      socket.close(1008, 'Invalid JSON');
      return;
    }

    if (
      update?.type !== 'state'
      || !Number.isFinite(update.x)
      || !Number.isFinite(update.y)
      || !Number.isFinite(update.z)
      || !Number.isFinite(update.yaw)
    ) {
      socket.close(1008, 'Invalid player state');
      return;
    }

    const player = socket.deserializeAttachment();
    if (!player || player.left) {
      socket.close(1008, 'Player is not in this room');
      return;
    }

    const now = Date.now();
    if (now - player.lastUpdate < 40) return;

    player.x = Math.max(-120, Math.min(120, update.x));
    player.y = Math.max(-20, Math.min(50, update.y));
    player.z = Math.max(-120, Math.min(120, update.z));
    player.yaw = Math.atan2(Math.sin(update.yaw), Math.cos(update.yaw));
    player.lastUpdate = now;
    socket.serializeAttachment(player);

    this.broadcast({
      type: 'player',
      player: { id: player.id, x: player.x, y: player.y, z: player.z, yaw: player.yaw },
    }, socket);
  }

  webSocketClose(socket) {
    this.removePlayer(socket);
  }

  webSocketError(socket) {
    this.removePlayer(socket);
  }

  removePlayer(socket) {
    const player = socket.deserializeAttachment();
    if (!player || player.left) return;

    player.left = true;
    socket.serializeAttachment(player);
    this.broadcast({ type: 'leave', id: player.id }, socket);
  }

  broadcast(message, except = null) {
    const payload = JSON.stringify(message);
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === except || socket.readyState !== WebSocket.OPEN) continue;
      try {
        socket.send(payload);
      } catch {
        socket.close(1011, 'Unable to send room update');
      }
    }
  }
}
