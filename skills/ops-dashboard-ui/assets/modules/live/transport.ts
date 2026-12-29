import type { Message } from './live';

export interface Transport {
  send: (message: Message) => void;
  listen: (hear: (message: Message) => void) => void;
}

// shortcut: tabs of one browser only, swap for openSocket once there is a server
export function openBroadcast(): Transport | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  const channel = new BroadcastChannel('ops-dashboard');
  return { send: (message) => channel.postMessage(message), listen: (hear) => channel.addEventListener('message', (e: MessageEvent<Message>) => hear(e.data)) };
}

export function openSocket(url: string): Transport {
  const listeners = new Set<(message: Message) => void>();
  const waiting: string[] = [];
  let socket: WebSocket | null = null;
  let tries = 0;
  const connect = () => {
    socket = new WebSocket(url);
    socket.onopen = () => {
      tries = 0;
      waiting.splice(0).forEach((text) => socket!.send(text));
    };
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as Message;
      listeners.forEach((fn) => fn(message));
    };
    socket.onclose = () => window.setTimeout(connect, Math.min(30_000, 500 * 2 ** (tries += 1)) * (0.5 + Math.random() / 2));
  };
  connect();
  return {
    send: (message) => {
      const text = JSON.stringify(message);
      if (socket?.readyState === WebSocket.OPEN) socket.send(text);
      else if (message.t !== 'here') waiting.push(text);
    },
    listen: (hear) => void listeners.add(hear),
  };
}
