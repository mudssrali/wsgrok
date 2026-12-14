# WSgrok

WebSocket API wrapper for creating and managing WebSocket connections

[![JavaScript Style Guide](https://img.shields.io/badge/code_style-standard-brightgreen.svg)](https://standardjs.com)
<a aria-label="Package size" href="https://bundlephobia.com/result?p=wsgrok">
  <img alt="" src="https://badgen.net/bundlephobia/minzip/wsgrok">
</a>


## Install

Install with npm or yarn via

```
yarn add wsgrok
```

or

```
npm i wsgrok
```

## API

```ts
type Event = "connect" | "disconnect" | "message" | "verify"
interface WSgrok {
    url: string
    ready: boolean
    ws?: WebSocket
    pingInterval?: number
    pending: Map<string, {
        resolve: (a: any) => any
        reject: (a: any) => any
        timeout?: number
    }>
    messageTimeout: number
    connectionVerified: boolean
    lastMessageAt: number | null
    logLevel: "off" | "types" | "full"
    verify(): void
    connect(): Promise<void>
    on(event: Event, f: Function): void
    onNext(event: Event, f: Function): void
    checkConnection(timeoutMs?: number): Promise<number>
    reconnect(): void
    cleanup(): void
    ping(): void
    send(message: any, timeout?: number): Promise<any>
}
```

## Heartbeat

Every 5 seconds WSgrok sends `{"type":"PING"}`. A server that supports the heartbeat replies with `{"type":"PONG"}` (no `key`); PONG messages are not passed to `message` handlers.

Once the server has answered a PING on a connection, WSgrok expects every later PING to be answered within 10 seconds. If no message arrives in time, the connection is dropped even when the browser still reports it as open, `disconnect` is triggered with code `4000` (`heartbeat timeout`), and WSgrok reconnects. The deadline is skipped while requests sent with `send()` are pending, because those have their own timeouts.

Servers that never answer PING keep the previous behaviour: the connection is only replaced when the browser closes it.

`lastMessageAt` is the time (ms since epoch) of the last message received on the current connection, or `null` before the first one.

Call `checkConnection(timeoutMs)` to test the connection on demand. It sends a PING and resolves with the round trip in milliseconds when the PONG for that PING arrives; it rejects with `"timeout"` if none arrives within `timeoutMs` (default 10 seconds), with `"disconnect"` if the connection drops first, and throws `Error("not ready")` when there is no open connection.

Call `reconnect()` to replace the connection yourself, for example when a request times out. It triggers `disconnect` with code `4001` (`manual reconnect`) if the connection was open, rejects pending requests with `"disconnect"`, and connects again right away.

## Logging

WSgrok logs nothing by default. Set `logLevel` to see the traffic in the console; it can be changed at any time:

```ts
wsgrok.logLevel = "types" // [time] → VERIFY   then   [time] ← VERIFY success
wsgrok.logLevel = "full"  // the same lines followed by the request or response payload
wsgrok.logLevel = "off"
```

Requests are logged with `→` and their `type`. Responses are logged with `←`, the type of the request they answer and the response type (`success` or `failure`). Messages the server sends on its own are logged with `←` and their `type`. In `full` mode, values under `token`, `password`, `secret` and `authToken`/`auth_token` keys are shown as `***`. Heartbeat PING and PONG messages are not logged.

## Usage

- Use `WSgrok` with events

  ```ts
  import WSgrok from 'wsgrok'

  const wsgrok = new WSgrok("wss://example.com/ws")

  // on connected to host
  wsgrok.on('connect', () => console.log("connected to a host"))

  // on disconnected from a host
  wsgrok.on('disconnect', () => console.log("disconnected from a host"))

  // on receiving a new message from host
  wsgrok.on('message', (message: any) => console.log("new message", message))

  // on verify a connection to host
  wsgrok.on('verify', () => console.log("connection is verified"))
  ```

- Make a request to host using `wsgrok.Send()` with `Promise`

  ```ts
  import WSgrok from 'wsgrok'
  export const invokeService = () => {
    const wsgrok = new WSgrok("wss://www.example.com/ws")

    wsgrok.send({
      type: "INVOKE_SERVICE",
      clientType: "XNGINX"
      payload: {
        initiatorId: "xxxx-xxxx-xxxx"
        reqToken: "xxxx-xxxx-xxxx"
      }
    })
      .then(response => {
        // do your work here
      })
      .catch(error => {
        // do your work here
      })
  }
  ```

  `Or with async arrow style`

  ```ts
  import WSgrok from 'wsgrok'

  export const invokeService = aysnc () => {
    const wsgrok = new WSgrok("wss://www.example.com/ws")

    try {
      const response = await wsgrok.send({
        type: "INVOKE_SERVICE",
        clientType: "XNGINX",
        payload: {
          initiatorId: "xxxx-xxxx-xxxx"
          reqToken: "xxxx-xxxx-xxxx"
        }
      })
  
      // handle server response here

    } catch(error) {
      // handle server error here
    }
  }
  ```