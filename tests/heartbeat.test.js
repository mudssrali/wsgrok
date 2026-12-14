const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { WebSocketServer } = require("ws");

globalThis.window = globalThis;
if (typeof globalThis.CloseEvent === "undefined") {
  globalThis.CloseEvent = class CloseEvent extends Event {
    constructor(type, init = {}) {
      super(type);
      this.code = init.code ?? 0;
      this.reason = init.reason ?? "";
      this.wasClean = init.wasClean ?? false;
    }
  };
}

const WSgrok = require("../dist/index.js").default;

const openClients = [];
const openServers = [];

afterEach(async () => {
  openClients.splice(0).forEach((client) => {
    client.on("connect", () => client.cleanup());
    client.cleanup();
    clearTimeout(client.reconnectTimer);
  });
  await Promise.all(
    openServers.splice(0).map(
      (server) =>
        new Promise((resolve) => {
          server.clients.forEach((socket) => socket.terminate());
          server.close(resolve);
        }),
    ),
  );
});

const startServer = ({ answerPing }) =>
  new Promise((resolve) => {
    const server = new WebSocketServer({ port: 0 });
    const received = [];
    const state = { answerPing, holdPongs: false, heldPongs: [], connections: 0 };

    server.on("connection", (socket) => {
      state.connections += 1;
      socket.on("message", (data) => {
        const text = data.toString();
        received.push(text);
        const message = JSON.parse(text);

        if (message.type === "PING") {
          if (state.holdPongs) {
            state.heldPongs.push(() => socket.send(JSON.stringify({ type: "PONG" })));
          } else if (state.answerPing) {
            socket.send(JSON.stringify({ type: "PONG" }));
          }
          return;
        }

        if (message.payload?.type === "SLOW") {
          state.answerPing = false;
          setTimeout(() => {
            state.answerPing = true;
            socket.send(JSON.stringify({ key: message.key, type: "succeess", payload: {} }));
          }, message.payload.payload.delayMs);
          return;
        }

        if (message.payload?.type === "ECHO") {
          socket.send(JSON.stringify({ key: message.key, type: "succeess", payload: message.payload.payload }));
        }
      });
    });

    server.on("listening", () => {
      openServers.push(server);
      resolve({ server, received, state, url: `ws://127.0.0.1:${server.address().port}` });
    });
  });

const createClient = (url) => {
  const client = new WSgrok(url);
  openClients.push(client);
  return client;
};

const waitFor = (client, event) => new Promise((resolve) => client.onNext(event, resolve));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("sends a structured PING and keeps PONG out of message handlers", async () => {
  const { received, url } = await startServer({ answerPing: true });
  const client = createClient(url);
  const forwardedMessages = [];
  client.on("message", (message) => forwardedMessages.push(message));

  await waitFor(client, "connect");
  await sleep(5_500);

  assert.deepEqual(received, ['{"type":"PING"}']);
  assert.deepEqual(forwardedMessages, []);
  assert.equal(client.ready, true);
});

test("drops and reconnects a connection whose server stops answering pings", async () => {
  const { state, url } = await startServer({ answerPing: true });
  const client = createClient(url);

  await waitFor(client, "connect");
  await sleep(5_500);
  state.answerPing = false;

  const disconnect = await waitFor(client, "disconnect");
  assert.equal(disconnect.code, 4000);
  assert.equal(disconnect.reason, "heartbeat timeout");
  assert.equal(client.connectionVerified, false);

  await waitFor(client, "connect");
  assert.equal(state.connections, 2);
});

test("keeps the connection when the server has never answered a ping", async () => {
  const { state, url } = await startServer({ answerPing: false });
  const client = createClient(url);
  let disconnects = 0;
  client.on("disconnect", () => (disconnects += 1));

  await waitFor(client, "connect");
  await sleep(21_000);

  assert.equal(disconnects, 0);
  assert.equal(state.connections, 1);
  assert.equal(client.ready, true);
});

test("reconnect() drops an open connection, rejects pending requests and connects again", async () => {
  const { state, url } = await startServer({ answerPing: true });
  const client = createClient(url);
  await waitFor(client, "connect");
  client.verify();

  const neverAnswered = client.send({ type: "NO_REPLY", payload: {} });
  const disconnect = waitFor(client, "disconnect");
  client.reconnect();

  await assert.rejects(neverAnswered, (reason) => reason === "disconnect");
  assert.equal((await disconnect).code, 4001);
  assert.equal(client.connectionVerified, false);
  assert.equal(client.pending.size, 0);

  await waitFor(client, "connect");
  assert.equal(state.connections, 2);
  assert.deepEqual(await client.send({ type: "ECHO", payload: { ok: true } }), { ok: true });
});

test("resolves requests and clears them from pending", async () => {
  const { url } = await startServer({ answerPing: true });
  const client = createClient(url);
  await waitFor(client, "connect");

  assert.deepEqual(await client.send({ type: "ECHO", payload: { n: 1 } }), { n: 1 });
  assert.equal(client.pending.size, 0);
});

test("ignores frames that are not JSON instead of throwing", async () => {
  const { server, url } = await startServer({ answerPing: true });
  const client = createClient(url);
  const forwardedMessages = [];
  client.on("message", (message) => forwardedMessages.push(message));
  await waitFor(client, "connect");

  server.clients.forEach((socket) => socket.send("pong"));
  server.clients.forEach((socket) => socket.send(JSON.stringify({ type: "BROADCAST" })));
  await sleep(200);

  assert.deepEqual(forwardedMessages, [{ type: "BROADCAST" }]);
});

test("does not drop the connection while the server is busy with a slow request", async () => {
  const { state, url } = await startServer({ answerPing: true });
  const client = createClient(url);
  let disconnects = 0;
  client.on("disconnect", () => (disconnects += 1));
  await waitFor(client, "connect");
  await sleep(5_500);

  await client.send({ type: "SLOW", payload: { delayMs: 16_000 } }, 30_000);
  await sleep(1_000);

  assert.equal(disconnects, 0);
  assert.equal(state.connections, 1);
  assert.equal(client.ready, true);
});

test("checkConnection() resolves with the round trip and updates lastMessageAt", async () => {
  const { url } = await startServer({ answerPing: true });
  const client = createClient(url);
  await waitFor(client, "connect");
  assert.equal(client.lastMessageAt, null);

  const before = Date.now();
  const roundTripMs = await client.checkConnection(2_000);

  assert.equal(typeof roundTripMs, "number");
  assert.ok(roundTripMs >= 0 && roundTripMs < 2_000);
  assert.ok(client.lastMessageAt >= before);
});

test("checkConnection() rejects with timeout when the server never answers", async () => {
  const { url } = await startServer({ answerPing: false });
  const client = createClient(url);
  await waitFor(client, "connect");

  await assert.rejects(client.checkConnection(300), (reason) => reason === "timeout");
  assert.equal(client.ready, true);
});

test("checkConnection() resolves only when the PONG for its own PING arrives", async () => {
  const { state, url } = await startServer({ answerPing: true });
  const client = createClient(url);
  await waitFor(client, "connect");
  state.holdPongs = true;

  let firstSettled = false;
  let secondSettled = false;
  const first = client.checkConnection(2_000).then(() => (firstSettled = true));
  const second = client.checkConnection(2_000).then(() => (secondSettled = true));
  await sleep(100);
  assert.equal(state.heldPongs.length, 2);

  state.heldPongs.shift()();
  await first;
  await sleep(50);
  assert.equal(firstSettled, true);
  assert.equal(secondSettled, false);

  state.heldPongs.shift()();
  await second;
  assert.equal(secondSettled, true);
});

test("checkConnection() rejects with disconnect when the connection is replaced", async () => {
  const { url } = await startServer({ answerPing: false });
  const client = createClient(url);
  await waitFor(client, "connect");

  const check = client.checkConnection(5_000);
  client.reconnect();

  await assert.rejects(check, (reason) => reason === "disconnect");
});

test("checkConnection() throws not ready before the socket opens", async () => {
  const { url } = await startServer({ answerPing: true });
  const client = createClient(url);

  await assert.rejects(client.checkConnection(1_000), (error) => error.message === "not ready");
});

const captureConsoleLog = async (run) => {
  const lines = [];
  const originalLog = console.log;
  console.log = (...args) => lines.push(args);
  try {
    await run();
  } finally {
    console.log = originalLog;
  }
  return lines;
};

test("logs nothing by default", async () => {
  const { server, url } = await startServer({ answerPing: true });
  const client = createClient(url);
  await waitFor(client, "connect");

  const lines = await captureConsoleLog(async () => {
    await client.send({ type: "ECHO", payload: { ok: true } });
    server.clients.forEach((socket) => socket.send(JSON.stringify({ type: "BROADCAST" })));
    await sleep(200);
  });

  assert.equal(client.logLevel, "off");
  assert.deepEqual(lines, []);
});

test("logLevel 'types' logs both directions labelled with the request type, without payloads", async () => {
  const { server, url } = await startServer({ answerPing: true });
  const client = createClient(url);
  client.logLevel = "types";
  await waitFor(client, "connect");

  const lines = await captureConsoleLog(async () => {
    await client.send({ type: "ECHO", payload: { ok: true } });
    server.clients.forEach((socket) => socket.send(JSON.stringify({ type: "BROADCAST" })));
    await sleep(200);
  });

  assert.deepEqual(
    lines.map((args) => [args[0].replace(/^\[[^\]]+\] /, ""), args.length]),
    [
      ["→ ECHO", 1],
      ["← ECHO succeess", 1],
      ["← BROADCAST", 1],
    ],
  );
});

test("logLevel 'full' logs payloads with token and password masked", async () => {
  const { url } = await startServer({ answerPing: true });
  const client = createClient(url);
  client.logLevel = "full";
  await waitFor(client, "connect");

  const lines = await captureConsoleLog(async () => {
    await client.send({
      type: "ECHO",
      payload: { school_id: "s1", token: "secret-token", nested: [{ password: "pw" }] },
    });
  });

  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0][1], {
    type: "ECHO",
    payload: { school_id: "s1", token: "***", nested: [{ password: "***" }] },
  });
  assert.deepEqual(lines[1][1], { school_id: "s1", token: "***", nested: [{ password: "***" }] });
});

test("does not log heartbeat PING and PONG", async () => {
  const { url } = await startServer({ answerPing: true });
  const client = createClient(url);
  client.logLevel = "full";
  await waitFor(client, "connect");

  const lines = await captureConsoleLog(async () => {
    await client.checkConnection(2_000);
  });

  assert.deepEqual(lines, []);
});
