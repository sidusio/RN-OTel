// OTLP/JSON traversal and mutation.
//
// We only care about two things in an OTLP payload:
//   1. the resource attributes that identify the build — `service.name`,
//      `app.version`, and `os.platform` — and
//   2. any `exception.stacktrace` values (on span events or log records).
//
// Everything else is passed through untouched. The payload is mutated in place
// so the exact structure the client sent is preserved for OpenObserve.

import { getConsumer } from "./cache";
import { symbolicateStack } from "./symbolicate";
import { storage, type MapStorage } from "./storage";

// --- Minimal OTLP shapes (only the fields we touch) -------------------------

interface AnyValue {
  stringValue?: string;
  [k: string]: unknown;
}
interface KeyValue {
  key: string;
  value?: AnyValue;
}
interface Resource {
  attributes?: KeyValue[];
}
interface SpanEvent {
  name?: string;
  attributes?: KeyValue[];
}
interface Span {
  events?: SpanEvent[];
}
interface LogRecord {
  attributes?: KeyValue[];
}
interface ScopeSpans {
  spans?: Span[];
}
interface ScopeLogs {
  logRecords?: LogRecord[];
}
interface ResourceSpans {
  resource?: Resource;
  scopeSpans?: ScopeSpans[];
}
interface ResourceLogs {
  resource?: Resource;
  scopeLogs?: ScopeLogs[];
}
export interface OtlpPayload {
  resourceSpans?: ResourceSpans[];
  resourceLogs?: ResourceLogs[];
}

// --- Attribute helpers ------------------------------------------------------

function getAttr(attrs: KeyValue[] | undefined, ...keys: string[]): string | undefined {
  if (!attrs) return undefined;
  for (const key of keys) {
    const found = attrs.find((a) => a.key === key)?.value?.stringValue;
    if (found) return found;
  }
  return undefined;
}

function setAttr(record: { attributes?: KeyValue[] }, key: string, value: string): void {
  record.attributes ??= [];
  const existing = record.attributes.find((a) => a.key === key);
  if (existing) existing.value = { stringValue: value };
  else record.attributes.push({ key, value: { stringValue: value } });
}

interface BuildInfo {
  app?: string;
  version?: string;
  platform?: string;
}

function resourceInfo(resource: Resource | undefined): BuildInfo {
  const attrs = resource?.attributes;
  return {
    // `service.name` is the OTel-standard app identifier; `app.name` is a fallback.
    app: getAttr(attrs, "service.name", "app.name"),
    version: getAttr(attrs, "app.version", "service.version"),
    platform: getAttr(attrs, "os.platform", "os.type"),
  };
}

/** Whether every resource in the payload names an allowed app. False if there are none. */
export function isFromAllowedApp(payload: OtlpPayload, allowedApps: readonly string[]): boolean {
  const resources = [...(payload.resourceSpans ?? []), ...(payload.resourceLogs ?? [])];
  return (
    resources.length > 0 &&
    resources.every(({ resource }) => allowedApps.includes(resourceInfo(resource).app ?? ""))
  );
}

const STACK_KEY = "exception.stacktrace";

/**
 * Symbolicate one attribute-bearing record (span event or log record) in place.
 * Returns true if a stack trace was found and rewritten.
 */
async function processRecord(
  record: { attributes?: KeyValue[] },
  info: BuildInfo,
  store: MapStorage,
): Promise<boolean> {
  const stackAttr = record.attributes?.find((a) => a.key === STACK_KEY);
  const raw = stackAttr?.value?.stringValue;
  if (!raw || !info.app || !info.version || !info.platform) return false;

  const consumer = await getConsumer(info.app, info.platform, info.version, store);
  if (!consumer) return false;

  const { stack, mapped } = symbolicateStack(consumer, raw);
  if (mapped === 0) return false;

  stackAttr!.value = { stringValue: stack };
  setAttr(record, "exception.symbolicated", "true");
  return true;
}

/**
 * Walk an OTLP payload, symbolicating every exception stack trace found on
 * span events and log records. Mutates `payload` in place and returns the
 * number of stack traces rewritten.
 */
export async function symbolicatePayload(
  payload: OtlpPayload,
  store: MapStorage = storage,
): Promise<number> {
  let count = 0;

  for (const rs of payload.resourceSpans ?? []) {
    const info = resourceInfo(rs.resource);
    for (const ss of rs.scopeSpans ?? []) {
      for (const span of ss.spans ?? []) {
        for (const event of span.events ?? []) {
          if (event.name && event.name !== "exception") continue;
          if (await processRecord(event, info, store)) count++;
        }
      }
    }
  }

  for (const rl of payload.resourceLogs ?? []) {
    const info = resourceInfo(rl.resource);
    for (const sl of rl.scopeLogs ?? []) {
      for (const log of sl.logRecords ?? []) {
        if (await processRecord(log, info, store)) count++;
      }
    }
  }

  return count;
}
