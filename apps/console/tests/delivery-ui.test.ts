import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConnectionObservation } from '@anveld/acclimate-sdk';
import { mergeDeliveryRefresh } from '../src/components/workspace-delivery';
import type { DeliveryObservationsResult } from '../src/server/delivery-observations-core';

const app = (id: string, stage: string | null = null): ConnectionObservation =>
  ({
    id,
    displayName: id,
    bundleId: 'bundle',
    channel: 'stable',
    enabled: true,
    latestObservation: stage ? { stage } : null,
  }) as ConnectionObservation;
const result = (
  items: ConnectionObservation[],
  nextCursor: string | null,
  workspaceId = 'workspace',
): DeliveryObservationsResult => ({
  ok: true,
  workspaceId,
  workspaceName: 'Workspace',
  page: { items, nextCursor },
});
const ids = (value: DeliveryObservationsResult) =>
  value.ok ? value.page.items.map((item) => item.id) : [];

test('a refresh keeps connections loaded with Load more and updates them in place', () => {
  const loaded = result([app('a'), app('b'), app('c'), app('d')], 'cursor-3');
  const refreshed = result([app('a', 'started'), app('b'), app('e')], 'cursor-2');
  const merged = mergeDeliveryRefresh(loaded, refreshed, true);
  assert.deepEqual(ids(merged), ['a', 'b', 'c', 'd', 'e']);
  assert.ok(merged.ok);
  assert.equal(merged.page.nextCursor, 'cursor-3');
  assert.equal(merged.page.items[0].latestObservation?.stage, 'started');
});

test('a linked app from a later page joins the loaded list without moving it', () => {
  const loaded = result([app('a'), app('b'), app('c')], null);
  // The loader appends the linked app to the first page when it lies on a later page.
  const linked = result([app('a'), app('c', 'completed')], 'cursor-2');
  const merged = mergeDeliveryRefresh(loaded, linked, true);
  assert.deepEqual(ids(merged), ['a', 'b', 'c']);
  assert.ok(merged.ok);
  assert.equal(merged.page.nextCursor, null);
  assert.equal(merged.page.items[2].latestObservation?.stage, 'completed');
});

test('without loaded pages, another workspace or a failed read, the refresh replaces the list', () => {
  const loaded = result([app('a'), app('b')], 'cursor-2');
  const refreshed = result([app('b')], 'cursor-2');
  assert.equal(mergeDeliveryRefresh(loaded, refreshed, false), refreshed);
  const other = result([app('x')], null, 'other');
  assert.equal(mergeDeliveryRefresh(loaded, other, true), other);
  const failed: DeliveryObservationsResult = { ok: false, message: 'Unavailable.' };
  assert.equal(mergeDeliveryRefresh(loaded, failed, true), failed);
  assert.equal(mergeDeliveryRefresh(failed, refreshed, true), refreshed);
});
