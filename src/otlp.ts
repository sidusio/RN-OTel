// OTLP/JSON traversal and mutation.
//
// We only care about two things in an OTLP payload:
//   1. the resource attributes that identify the build — `service.name`,
//      `bundle.id`, and `os.platform` — and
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
  timeUnixNano?: string | number;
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
  bundleId?: string;
  platform?: string;
}

function resourceInfo(resource: Resource | undefined): BuildInfo {
  const attrs = resource?.attributes;
  return {
    // `service.name` is the OTel-standard app identifier; `app.name` is a fallback.
    app: getAttr(attrs, "service.name", "app.name"),
    bundleId: getAttr(attrs, "bundle.id"),
    platform: getAttr(attrs, "os.platform", "os.type"),
  };
}

/** The allowed app that every resource in the payload names. Undefined if there is no such app. */
export function allowedApp(payload: OtlpPayload, allowedApps: readonly string[]): string | undefined {
  const resources = [...(payload.resourceSpans ?? []), ...(payload.resourceLogs ?? [])];
  const [app, ...others] = new Set(resources.map(({ resource }) => resourceInfo(resource).app));
  return app && others.length === 0 && allowedApps.includes(app) ? app : undefined;
}

/**
 * Set every log record's time to now, and keep the device's own as `occurred_at`. OpenObserve silently
 * discards logs over 5 hours old, but apps may send theirs much later, once they're back online.
 */
export function stampArrival(payload: OtlpPayload, now = Date.now()): void {
  for (const { scopeLogs } of payload.resourceLogs ?? []) {
    for (const { logRecords } of scopeLogs ?? []) {
      for (const log of logRecords ?? []) {
        const occurred = new Date(Number(log.timeUnixNano) / 1e6);
        if (!Number.isNaN(occurred.getTime())) setAttr(log, "occurred_at", occurred.toISOString());
        log.timeUnixNano = `${now}000000`;
      }
    }
  }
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
  if (!raw || !info.app || !info.bundleId || !info.platform) return false;

  const consumer = await getConsumer(info.app, info.platform, info.bundleId, store);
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
