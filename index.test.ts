import { test, expect, beforeAll } from "bun:test";
import { SourceMapGenerator } from "source-map";

// Required env must exist before the config/storage modules are imported.
process.env.OPENOBSERVE_URL ??= "https://example.invalid/api/default";
process.env.OPENOBSERVE_TOKEN ??= "o2oi_test";
process.env.ALLOWED_APPS ??= "my-app";
process.env.OIDC_ALLOWED_REPOSITORIES ??= "my-org/app";
process.env.S3_BUCKET ??= "test-bucket";

let symbolicateStack: typeof import("./src/symbolicate").symbolicateStack;
let symbolicatePayload: typeof import("./src/otlp").symbolicatePayload;
let checkClaims: typeof import("./src/auth").checkClaims;
let mapKey: typeof import("./src/storage").mapKey;
let SourceMapConsumer: typeof import("source-map").SourceMapConsumer;

// Build a source map: minified `main.jsbundle:1:50` -> `CheckoutScreen.tsx:42:10`.
function buildMap(source = "CheckoutScreen.tsx"): string {
  const gen = new SourceMapGenerator({ file: "main.jsbundle" });
  gen.addMapping({
    generated: { line: 1, column: 50 },
    original: { line: 42, column: 10 },
    source,
    name: "handlePay",
  });
  return gen.toString();
}

// In-memory MapStorage double, keyed exactly like the real backends.
function memStore(
  entries: Record<string, string>,
): import("./src/storage").MapStorage {
  return {
    async get(app, platform, bundleId) {
      return entries[mapKey(app, platform, bundleId)] ?? null;
    },
    async has(app, platform, bundleId) {
      return mapKey(app, platform, bundleId) in entries;
    },
    presignUpload(app, platform, bundleId, expiresIn) {
      return { key: mapKey(app, platform, bundleId), url: "https://upload.test/put", expiresIn };
    },
  };
}

function exceptionSpanPayload(app: string, platform: string, bundleId: string, stack: string) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: app } },
            { key: "bundle.id", value: { stringValue: bundleId } },
            { key: "os.platform", value: { stringValue: platform } },
          ],
        },
        scopeSpans: [
          {
            spans: [
              {
                events: [
                  {
                    name: "exception",
                    attributes: [
                      { key: "exception.stacktrace", value: { stringValue: stack } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

beforeAll(async () => {
  ({ symbolicateStack } = await import("./src/symbolicate"));
  ({ symbolicatePayload } = await import("./src/otlp"));
  ({ checkClaims } = await import("./src/auth"));
  ({ mapKey } = await import("./src/storage"));
  ({ SourceMapConsumer } = await import("source-map"));
});

test("symbolicateStack rewrites minified frame coordinates", async () => {
  const consumer = await new SourceMapConsumer(buildMap());
  const raw = "Error: boom\n    at foo (main.jsbundle:1:50)\n    at native";
  const { stack, mapped } = symbolicateStack(consumer, raw);
  consumer.destroy();

  expect(mapped).toBe(1);
  expect(stack).toContain("CheckoutScreen.tsx:42:10");
  expect(stack).toContain("Error: boom");
  expect(stack).toContain("at native"); // unmapped frame preserved
});

test("symbolicatePayload symbolicates a span exception event in place", async () => {
  const store = memStore({ [mapKey("checkout", "ios", "bundle-a")]: buildMap() });
  const payload = exceptionSpanPayload("checkout", "ios", "bundle-a", "at foo (main.jsbundle:1:50)");

  const count = await symbolicatePayload(payload, store);
  expect(count).toBe(1);

  const attrs =
    payload.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.events[0]?.attributes ?? [];
  const stack = attrs.find((a) => a.key === "exception.stacktrace")?.value.stringValue;
  expect(stack).toContain("CheckoutScreen.tsx:42:10");
  expect(attrs.some((a) => a.key === "exception.symbolicated")).toBe(true);
});

test("symbolicatePayload keys maps per app, so builds don't collide", async () => {
  const store = memStore({
    [mapKey("checkout", "ios", "bundle-a")]: buildMap("CheckoutScreen.tsx"),
    [mapKey("wallet", "ios", "bundle-a")]: buildMap("WalletScreen.tsx"),
  });

  const checkout = exceptionSpanPayload("checkout", "ios", "bundle-a", "at f (main.jsbundle:1:50)");
  const wallet = exceptionSpanPayload("wallet", "ios", "bundle-a", "at f (main.jsbundle:1:50)");

  expect(await symbolicatePayload(checkout, store)).toBe(1);
  expect(await symbolicatePayload(wallet, store)).toBe(1);

  const stackOf = (p: ReturnType<typeof exceptionSpanPayload>) =>
    p.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.events[0]?.attributes?.find(
      (a) => a.key === "exception.stacktrace",
    )?.value.stringValue ?? "";

  expect(stackOf(checkout)).toContain("CheckoutScreen.tsx:42:10");
  expect(stackOf(wallet)).toContain("WalletScreen.tsx:42:10");
});

test("symbolicatePayload uses the map of the bundle that reported the error", async () => {
  const store = memStore({
    [mapKey("checkout", "android", "store-build")]: buildMap("Before.tsx"),
    [mapKey("checkout", "android", "update")]: buildMap("After.tsx"),
  });

  const payload = exceptionSpanPayload("checkout", "android", "update", "at f (index.android.bundle:1:50)");
  expect(await symbolicatePayload(payload, store)).toBe(1);
  expect(JSON.stringify(payload)).toContain("After.tsx:42:10");
});

test("symbolicatePayload leaves payload untouched when no map exists", async () => {
  const store = memStore({}); // nothing uploaded
  const payload = {
    resourceLogs: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "checkout" } },
            { key: "bundle.id", value: { stringValue: "bundle-a" } },
            { key: "os.platform", value: { stringValue: "android" } },
          ],
        },
        scopeLogs: [
          {
            logRecords: [
              {
                attributes: [
                  { key: "exception.stacktrace", value: { stringValue: "at foo (main.jsbundle:1:50)" } },
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  const count = await symbolicatePayload(payload, store);
  expect(count).toBe(0);
});

test("symbolicatePayload skips records missing the app identifier", async () => {
  const store = memStore({ [mapKey("checkout", "ios", "bundle-a")]: buildMap() });
  // No service.name/app.name on the resource -> nothing to key a map by.
  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "bundle.id", value: { stringValue: "bundle-a" } },
            { key: "os.platform", value: { stringValue: "ios" } },
          ],
        },
        scopeSpans: [
          {
            spans: [
              {
                events: [
                  {
                    name: "exception",
                    attributes: [
                      { key: "exception.stacktrace", value: { stringValue: "at foo (main.jsbundle:1:50)" } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  expect(await symbolicatePayload(payload, store)).toBe(0);
});

test("checkClaims enforces repository and owner allowlists", () => {
  const claims = { repository: "my-org/my-app", repository_owner: "my-org", sub: "repo:my-org/my-app:ref:refs/heads/main" };
  const policy = { allowedRepositories: ["my-org/my-app"], allowedOwners: ["my-org"], allowedSubjects: [] };

  expect(checkClaims(claims, policy).ok).toBe(true);

  const wrongRepo = checkClaims({ ...claims, repository: "attacker/evil" }, policy);
  expect(wrongRepo.ok).toBe(false);
  expect(wrongRepo.reason).toContain("repository not allowed");

  const wrongOwner = checkClaims({ ...claims, repository_owner: "attacker" }, policy);
  expect(wrongOwner.ok).toBe(false);
});

test("checkClaims treats empty allowlists as unrestricted", () => {
  const open = { allowedRepositories: [], allowedOwners: [], allowedSubjects: [] };
  expect(checkClaims({ sub: "anything" }, open).ok).toBe(true);
});
