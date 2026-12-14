import { v4 as uuid4 } from "uuid";

type Event = "connect" | "disconnect" | "message" | "verify";

export type LogLevel = "off" | "types" | "full";

type LogDirection = "→" | "←";

type PendingMessage = {
  resolve: (a: any) => any;
  reject: (a: any) => any;
  timeout?: number;
  requestType?: string;
};

type PongWaiter = {
  pingSequence: number;
  sentAt: number;
  resolve: (roundTripMs: number) => void;
  reject: (reason: string) => void;
  timeout?: number;
};

const PING_INTERVAL_MS = 5_000;
const PONG_TIMEOUT_MS = 10_000;
const RECONNECT_DELAY_MS = 10_000;
const MESSAGE_TIMEOUT_MS = 10_000;

const PING_MESSAGE = JSON.stringify({ type: "PING" });
const PONG_MESSAGE_TYPE = "PONG";

const HEARTBEAT_TIMEOUT_CLOSE_CODE = 4000;
const MANUAL_RECONNECT_CLOSE_CODE = 4001;

const SECRET_KEY_PATTERN = /^(token|password|secret|auth[-_]?token)$/i;
const MASKED_VALUE = "***";

const maskSecrets = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(maskSecrets);
  }

  if (value !== null && typeof value === "object") {
    return Object.keys(value).reduce<Record<string, unknown>>((masked, key) => {
      const entry = (value as Record<string, unknown>)[key];
      masked[key] = SECRET_KEY_PATTERN.test(key) ? MASKED_VALUE : maskSecrets(entry);
      return masked;
    }, {});
  }

  return value;
};

const getMessageType = (message: any): string =>
  typeof message?.type === "string" ? message.type : "message";

/**
 * Class representing a WebSocket connection with additional features.
 */
export default class WSgrok {
  url: string;
  ready: boolean;
  ws?: WebSocket;
  pingInterval?: number;
  pending: Map<string, PendingMessage>;
  messageTimeout: number;
  connectionVerified: boolean;
  lastMessageAt: number | null;
  logLevel: LogLevel;

  private pongDeadline?: number;
  private reconnectTimer?: number;
  private serverAnswersPing: boolean;
  private pingsSent: number;
  private pongsReceived: number;
  private pongWaiters: PongWaiter[];

  private onEventFunctions: Record<Event, Function[]>;
  private onNextEventFunctions: Record<Event, Function[]>;

  constructor(url: string) {
    this.url = url;
    this.ready = false;
    this.ws = undefined;
    this.pingInterval = undefined;
    this.messageTimeout = MESSAGE_TIMEOUT_MS;
    this.connectionVerified = false;

    this.lastMessageAt = null;
    this.logLevel = "off";

    this.pongDeadline = undefined;
    this.reconnectTimer = undefined;
    this.serverAnswersPing = false;
    this.pingsSent = 0;
    this.pongsReceived = 0;
    this.pongWaiters = [];

    this.pending = new Map(); // key: uuid, value: promise

    this.onEventFunctions = {
      connect: [],
      disconnect: [],
      message: [],
      verify: [],
    };
    this.onNextEventFunctions = {
      connect: [],
      disconnect: [],
      message: [],
      verify: [],
    };

    this.connect();
  }

  /**
   * Verifies the connection.
   */
  public verify(): void {
    this.connectionVerified = true;
    this.trigger("verify");
  }

  /**
   * Establishes a WebSocket connection.
   */
  async connect(): Promise<void> {
    window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;

    const ws = new WebSocket(this.url);
    this.ws = ws;

    ws.onopen = () => {
      if (ws !== this.ws) {
        return;
      }

      this.ready = true;
      this.serverAnswersPing = false;
      this.pingsSent = 0;
      this.pongsReceived = 0;
      this.lastMessageAt = null;
      window.clearInterval(this.pingInterval);
      this.pingInterval = window.setInterval(() => this.ping(), PING_INTERVAL_MS);

      this.trigger("connect");
    };

    ws.onclose = (event) => {
      if (ws !== this.ws) {
        return;
      }

      this.handleConnectionLost(event, RECONNECT_DELAY_MS * Math.random() + 1000);
    };

    ws.onerror = (error) => {
      console.error("WebSocket error:", error);
    };

    ws.onmessage = (event) => {
      if (ws !== this.ws) {
        return;
      }

      this.lastMessageAt = Date.now();
      this.clearPongDeadline();

      let msg: any;
      try {
        msg = JSON.parse(event.data);
      } catch (exception) {
        console.error("Ignoring a message that is not JSON:", event.data);
        return;
      }

      if (msg.type === PONG_MESSAGE_TYPE && msg.key === undefined) {
        this.serverAnswersPing = true;
        this.pongsReceived += 1;
        this.resolveAnsweredPongWaiters();
        return;
      }

      if (msg.key) {
        const promise = this.pending.get(msg.key);
        this.logMessage("←", `${promise?.requestType ?? "unknown request"} ${msg.type}`, msg.payload);

        if (promise === undefined) {
          console.error("Message not found in queue - will not process.");
          return;
        }

        window.clearTimeout(promise.timeout);
        this.pending.delete(msg.key);

        if (msg.type === "failure") {
          promise.reject(msg.payload);
        } else {
          promise.resolve(msg.payload);
        }
      } else {
        this.logMessage("←", getMessageType(msg), msg);
        this.trigger("message", msg);
      }
    };
  }

  /**
   * Sends a PING and resolves with the round trip in milliseconds once the server answers it.
   * Rejects with "timeout" when no PONG arrives in time, or "disconnect" when the connection drops.
   * @param timeoutMs - How long to wait for the PONG.
   * @returns A promise that resolves with the round trip in milliseconds.
   */
  async checkConnection(timeoutMs: number = PONG_TIMEOUT_MS): Promise<number> {
    if (!this.ready || !this.ws) {
      throw new Error("not ready");
    }

    const sentAt = Date.now();
    const pingSequence = this.sendPing();

    return new Promise<number>((resolve, reject) => {
      const waiter: PongWaiter = { pingSequence, sentAt, resolve, reject };

      waiter.timeout = window.setTimeout(() => {
        this.pongWaiters = this.pongWaiters.filter((pongWaiter) => pongWaiter !== waiter);
        reject("timeout");
      }, timeoutMs);

      this.pongWaiters.push(waiter);
    });
  }

  /**
   * Drops the current connection, even if the browser still reports it as open,
   * and connects again right away.
   */
  public reconnect(): void {
    this.dropConnection(MANUAL_RECONNECT_CLOSE_CODE, "manual reconnect");
  }

  /**
   * Registers an event handler for a specific event.
   * @param event - The event to listen for.
   * @param f - The event handler function.
   */
  on(event: Event, f: Function): void {
    this.onEventFunctions[event].push(f);
  }

  /**
   * Registers a one-time event handler for a specific event.
   * @param event - The event to listen for.
   * @param f - The event handler function.
   */
  onNext(event: Event, f: Function): void {
    this.onNextEventFunctions[event].push(f);
  }

  /**
   * Triggers an event and calls all registered handlers.
   * @param event - The event to trigger.
   * @param args - Arguments to pass to the event handlers.
   */
  private trigger(event: Event, ...args: any[]): void {
    this.onEventFunctions[event].forEach((f) => f(...args));

    this.onNextEventFunctions[event].forEach((f) => f(...args));
    this.onNextEventFunctions[event] = [];
  }

  /**
   * Cleans up the WebSocket connection: stops the heartbeat and closes the socket
   * without triggering its close handler.
   */
  cleanup(): void {
    this.ready = false;
    window.clearInterval(this.pingInterval);
    this.pingInterval = undefined;
    this.clearPongDeadline();

    const ws = this.ws;
    this.ws = undefined;

    if (ws) {
      ws.onopen = null;
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;

      if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
    }
  }

  /**
   * Sends a ping message to the server. Once the server has answered a ping on this
   * connection, a missing answer within the deadline drops the connection.
   * The deadline is skipped while requests are pending: the server answers pings after
   * the request it is busy with, and pending requests already have their own timeouts.
   */
  ping(): void {
    if (!this.ready || this.pongDeadline !== undefined) {
      return;
    }

    try {
      this.sendPing();
    } catch (exception) {
      console.error(exception);
      return;
    }

    if (this.serverAnswersPing && this.pending.size === 0) {
      this.pongDeadline = window.setTimeout(() => {
        this.pongDeadline = undefined;
        console.log("pong timeout! dropping connection");
        this.dropConnection(HEARTBEAT_TIMEOUT_CLOSE_CODE, "heartbeat timeout");
      }, PONG_TIMEOUT_MS);
    }
  }

  /**
   * Sends a message to the server and returns a promise that resolves with the response.
   * @param message - The message to send.
   * @param timeout - Optional timeout for the message.
   * @returns A promise that resolves with the response.
   */
  async send(message: any, timeout?: number): Promise<any> {
    if (!this.ready || !this.ws) {
      throw new Error("not ready");
    }

    const ws = this.ws;
    const key = uuid4();
    const requestType = getMessageType(message);

    this.logMessage("→", requestType, message);

    return new Promise<any>((resolve, reject) => {
      const pendingMessage: PendingMessage = { resolve, reject, requestType };
      this.pending.set(key, pendingMessage);

      pendingMessage.timeout = window.setTimeout(() => {
        if (this.pending.get(key) === pendingMessage) {
          console.log("message timeout!");
          this.pending.delete(key);
          reject("timeout");
        }
      }, timeout ?? this.messageTimeout);

      ws.send(
        JSON.stringify({
          key,
          payload: message,
        }),
      );
    });
  }

  private logMessage(direction: LogDirection, label: string, details: unknown): void {
    if (this.logLevel === "off") {
      return;
    }

    const prefix = `[${new Date().toISOString()}] ${direction} ${label}`;

    if (this.logLevel === "full") {
      console.log(prefix, maskSecrets(details));
    } else {
      console.log(prefix);
    }
  }

  private sendPing(): number {
    if (!this.ws) {
      throw new Error("not ready");
    }

    this.ws.send(PING_MESSAGE);
    this.pingsSent += 1;

    return this.pingsSent;
  }

  private dropConnection(code: number, reason: string): void {
    const event = new CloseEvent("close", { code, reason, wasClean: false });
    this.handleConnectionLost(event, 0);
  }

  private handleConnectionLost(event: CloseEvent, reconnectDelayMs: number): void {
    const wasReady = this.ready;

    this.connectionVerified = false;
    this.cleanup();
    this.rejectPongWaiters("disconnect");

    if (wasReady) {
      this.rejectAllPending("disconnect");
      this.trigger("disconnect", event);
    }

    window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = window.setTimeout(() => this.connect(), reconnectDelayMs);
  }

  private rejectAllPending(reason: string): void {
    const pendingMessages = Array.from(this.pending.values());
    this.pending.clear();

    pendingMessages.forEach((pendingMessage) => {
      window.clearTimeout(pendingMessage.timeout);
      pendingMessage.reject(reason);
    });
  }

  private resolveAnsweredPongWaiters(): void {
    const now = Date.now();
    const answered = this.pongWaiters.filter((waiter) => waiter.pingSequence <= this.pongsReceived);
    this.pongWaiters = this.pongWaiters.filter((waiter) => waiter.pingSequence > this.pongsReceived);

    answered.forEach((waiter) => {
      window.clearTimeout(waiter.timeout);
      waiter.resolve(now - waiter.sentAt);
    });
  }

  private rejectPongWaiters(reason: string): void {
    const waiters = this.pongWaiters;
    this.pongWaiters = [];

    waiters.forEach((waiter) => {
      window.clearTimeout(waiter.timeout);
      waiter.reject(reason);
    });
  }

  private clearPongDeadline(): void {
    window.clearTimeout(this.pongDeadline);
    this.pongDeadline = undefined;
  }
}
