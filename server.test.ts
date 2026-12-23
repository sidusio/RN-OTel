// Runs the real server against a fake OpenObserve.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

const received: { path: string; stream: string | null; authorization: string | null; body: any }[] = [];
const openobserve = Bun.serve({
  port: 0,
  async fetch(req) {
    received.push({
      path: new URL(req.url).pathname,
      stream: req.headers.get("stream-name"),
      authorization: req.headers.get("authorization"),
      body: await req.json(),
    });
    return new Response("{}");
  },
});

let server: Bun.Subprocess<"ignore", "pipe", "inherit">;
let url: string;

beforeAll(async () => {
  server = Bun.spawn(["bun", "index.ts"], {
    cwd: import.meta.dir,
    stdin: "ignore",
    stdout: "pipe",
    env: {
      PATH: process.env.PATH,
      PORT: "0",
      MAX_BODY_SIZE: "1000",
      ALLOWED_APPS: "my-app,my-other-app",
      S3_BUCKET: "test-bucket",
      OIDC_ALLOWED_OWNERS: "my-org",
      OPENOBSERVE_URL: `http://localhost:${openobserve.port}/api/default`,
      OPENOBSERVE_TOKEN: "o2oi_secret",
    },
  });
  for await (const chunk of server.stdout) {
    const port = new TextDecoder().decode(chunk).match(/listening on :(\d+)/)?.[1];
    if (port) {
      url = `http://localhost:${port}`;
      break;
    }
  }
});
beforeEach(() => void (received.length = 0));
afterAll(() => {
  server.kill();
  openobserve.stop(true);
});

function logs(app: string, body = "hello") {
  return {
    resourceLogs: [
      {
        resource: { attributes: [{ key: "service.name", value: { stringValue: app } }] },
        scopeLogs: [{ logRecords: [{ body: { stringValue: body } }] }],
      },
    ],
  };
}

const post = (path: string, body: unknown, headers = {}) =>
  fetch(url + path, { method: "POST", body: JSON.stringify(body), headers });

test("forwards to the app's stream with its own token, whatever the client sends", async () => {
  const response = await post("/v1/logs", logs("my-app"), { authorization: "Basic client" });

  expect(response.status).toBe(202);
  expect(received).toEqual([
    {
      path: "/api/default/v1/logs",
      stream: "my-app",
      authorization: `Basic ${btoa("rn-otel:o2oi_secret")}`,
      body: expect.anything(),
    },
  ]);
  expect(received[0]!.body.resourceLogs[0].scopeLogs[0].logRecords[0].body).toEqual({ stringValue: "hello" });
});

test("gives late logs the time they arrived, and keeps when they happened", async () => {
  const late = logs("my-app");
  Object.assign(late.resourceLogs[0]!.scopeLogs[0]!.logRecords[0]!, { timeUnixNano: "1700000000123000000" });
  const before = Date.now();
  await post("/v1/logs", late);

  const record = received[0]!.body.resourceLogs[0].scopeLogs[0].logRecords[0];
  expect(Number(record.timeUnixNano.slice(0, -6))).toBeGreaterThanOrEqual(before);
  expect(record.attributes).toEqual([{ key: "occurred_at", value: { stringValue: "2023-11-14T22:13:20.123Z" } }]);
});

test("rejects telemetry that isn't from one allowed app", async () => {
  const mixed = { resourceLogs: [...logs("my-app").resourceLogs, ...logs("other").resourceLogs] };

  const twoApps = { resourceLogs: [...logs("my-app").resourceLogs, ...logs("my-other-app").resourceLogs] };

  for (const body of [logs("other"), mixed, twoApps, {}]) {
    expect((await post("/v1/logs", body)).status).toBe(403);
  }
  expect(received).toEqual([]);
});

test("rejects bodies that aren't OTLP", async () => {
  for (const body of [null, { resourceLogs: 1 }, { resourceLogs: [null] }]) {
    expect((await post("/v1/logs", body)).status).toBe(400);
  }
  expect(received).toEqual([]);
});

test("rejects requests over the size limit", async () => {
  expect((await post("/v1/logs", logs("my-app", "x".repeat(1000)))).status).toBe(413);
  expect(received).toEqual([]);
});
