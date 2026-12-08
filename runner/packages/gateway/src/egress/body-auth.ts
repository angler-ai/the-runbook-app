import { canonicalJson } from '@runbook/runner-shared/binding';
import { jsonObject, objectPointer, type bodyAuthPlacement } from '@runbook/runner-shared/request-policy';
import { strictJson } from './request-policy.ts';
import { deny } from './rules.ts';

type Placement = ReturnType<typeof bodyAuthPlacement>;

function setField(value: Record<string, unknown>, path: readonly string[], field: unknown) {
  let parent = value;
  for (const segment of path.slice(0, -1)) {
    if (!Object.hasOwn(parent, segment)) Object.defineProperty(parent, segment, { value: Object.create(null), enumerable: true });
    const child = parent[segment];
    if (!jsonObject(child)) deny();
    parent = child;
  }
  Object.defineProperty(parent, path.at(-1)!, { value: field, enumerable: true, configurable: true, writable: true });
}

function credentialParent(body: Buffer, placement: Placement) {
  const value = strictJson(body);
  if (!jsonObject(value)) deny();
  const segments = objectPointer(placement.pointer);
  let parent = value;
  for (const segment of segments.slice(0, -1)) {
    if (!Object.hasOwn(parent, segment)) deny();
    const child = parent[segment];
    if (!jsonObject(child)) deny();
    parent = child;
  }
  return { value, parent, field: segments.at(-1)! };
}

/** Remove the slot marker from the gateway's rendered policy, not from caller JSON. */
export function removeBodyAuthMarker(body: Buffer, placement: Placement): Buffer {
  const { value, parent, field } = credentialParent(body, placement);
  const marker = Object.hasOwn(parent, field) ? parent[field] : undefined;
  if (!jsonObject(marker) || Object.keys(marker).length !== 1 || marker.$credential !== true) deny();
  delete parent[field];
  return Buffer.from(canonicalJson(value));
}

export function insertBodyAuth(body: Buffer, placement: Placement, key: string): Buffer {
  const { value, parent, field } = credentialParent(body, placement);
  if (Object.hasOwn(parent, field)) deny();
  Object.defineProperty(parent, field, { value: key, enumerable: true });
  return Buffer.from(canonicalJson(value));
}

export function bodyAuthResponse(body: Buffer, placement: Placement, guard: (value: Buffer) => Buffer): Buffer {
  if (guard(body) !== body) deny();
  const decoded = strictJson(body);
  if (!jsonObject(decoded)) deny();
  function rejectReflection(value: unknown) {
    if (typeof value === 'string') {
      const bytes = Buffer.from(value);
      if (guard(bytes) !== bytes) deny();
    } else if (Array.isArray(value)) {
      for (const entry of value) rejectReflection(entry);
    } else if (jsonObject(value)) {
      for (const [key, entry] of Object.entries(value)) {
        rejectReflection(key);
        rejectReflection(entry);
      }
    }
  }
  rejectReflection(decoded);
  const projected: Record<string, unknown> = Object.create(null);
  for (const [pointer, schema] of Object.entries(placement.response_fields)) {
    const path = objectPointer(pointer);
    let value: unknown = decoded;
    for (const part of path) value = jsonObject(value) && Object.hasOwn(value, part) ? value[part] : undefined;
    if (value === undefined) continue;
    switch (schema.type) {
      case 'boolean': if (typeof value !== 'boolean') deny(); break;
      case 'integer': if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < schema.min || value > schema.max) deny(); break;
      case 'string': {
        if (typeof value !== 'string') deny();
        const bytes = Buffer.from(value);
        if (bytes.length > schema.max_length || guard(bytes) !== bytes) deny();
        break;
      }
    }
    setField(projected, path, value);
  }
  return Buffer.from(canonicalJson(projected));
}
