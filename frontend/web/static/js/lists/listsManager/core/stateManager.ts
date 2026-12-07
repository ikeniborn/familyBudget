/**
 * Lists Manager - State Management
 *
 * Handles initialization and data loading for shopping lists.
 * All data flows through REST API directly.
 */

import { getState, updateState } from './ListsState';
import type { ShoppingList, ShoppingItem, Store, ProductGroup } from './ListsState';
import { shouldSimulateLoadError, isVerboseLoggingEnabled } from '../testing/debugUtils';

// ============================================================================
// Type Definitions
// ============================================================================

declare const debugLog: (...args: any[]) => void;
declare const showToast: (message: string, type?: 'success' | 'error' | 'info' | 'warning') => void;

// ============================================================================
// API Response Converters
// ============================================================================

/**
 * Convert API shopping list response to ShoppingList state shape
 */
function convertShoppingList(api: any): ShoppingList {
  return {
    id: api.id,
    name: api.name,
    is_active: api.is_active,
    created_at: typeof api.created_at === 'string'
      ? api.created_at
      : (api.created_at?.toISOString?.() ?? new Date().toISOString()),
    updated_at: typeof api.updated_at === 'string'
      ? api.updated_at
      : (api.updated_at?.toISOString?.() ?? new Date().toISOString()),
    description: api.description || undefined,
    total_items: api.total_items,
    completed_items: api.completed_items,
    completion_percentage: api.completion_percentage,
  };
}

/**
 * Convert API shopping list item response to ShoppingItem state shape
 */
export function convertShoppingListItem(api: any, listId?: number): ShoppingItem {
  const resolvedListId = listId ?? api.shopping_list_id ?? api.list_id;
  return {
    id: api.id,
    list_id: resolvedListId,
    product_name: api.product_name,
    quantity: api.quantity ?? null,
    unit: api.unit ?? null,
    is_completed: Boolean(api.is_completed),
    completed_at: api.completed_at
      ? (typeof api.completed_at === 'string' ? api.completed_at : api.completed_at.toISOString())
      : undefined,
    store_id: api.store_id ?? null,
    product_group_id: api.product_group_id ?? null,
    notes: api.comment ?? api.notes ?? null,
    version: typeof api.version === 'number' ? api.version : undefined,
    pendingSync: false,
    created_at: typeof api.created_at === 'string'
      ? api.created_at
      : (api.created_at?.toISOString?.() ?? undefined),
    updated_at: typeof api.updated_at === 'string'
      ? api.updated_at
      : (api.updated_at?.toISOString?.() ?? undefined),
  };
}

// Generation counter for full list loads (prevents out-of-order list GETs)
let listLoadGeneration = 0;
let lastLoadedListId: number | null = null;
// Active load generation for the current list (prevents an in-flight load of list A from unlocking inserts in list B)
let activeListLoadGeneration: number | null = null;
// Monotonic sequence for local mutations/WS events so full GET only preserves changes AFTER loadStartSeq
let mutationSeq = 0;
const itemMutationSeq = new Map<number, number>();
// Active deletion tombstones (cleared on restore)
const deletedItemSeq = new Map<number, number>();
// Monotonic last-deletion sequence per ID (preserved across restores so v4 reconcile isn't dropped after v3 restore)
const lastDeletedSeq = new Map<number, number>();

export function isItemTombstoned(itemId: number): boolean {
  return deletedItemSeq.has(itemId);
}

/**
 * Return the latest local mutation or deletion sequence number for a specific item ID.
 */
export function getItemMutationSeq(itemId: number): number {
  return Math.max(itemMutationSeq.get(itemId) ?? 0, deletedItemSeq.get(itemId) ?? 0);
}

/**
 * Return the latest monotonic deletion sequence number for a specific item ID (0 if never deleted).
 * Preserved across restores so in-flight reconciles can still upgrade versions after a restore.
 */
export function getItemDeletedSeq(itemId: number): number {
  return lastDeletedSeq.get(itemId) ?? 0;
}

/**
 * Invalidate any in-flight list load requests.
 */
export function invalidateItemReads(): void {
  listLoadGeneration += 1;
}

/**
 * Apply an authoritative server item (from REST POST/PUT/GET or WebSocket) to currentItems.
 * Rejects stale versions, preserves omitted partial fields, and prevents resurrecting deleted items.
 */
export function upsertServerItem(
  apiItem: any,
  options: { allowCreate?: boolean; isRestore?: boolean } = {}
): ShoppingItem | null {
  if (!apiItem || typeof apiItem.id !== 'number') {
    return null;
  }

  const state = getState();
  const itemListId = apiItem.shopping_list_id ?? apiItem.list_id;
  if (itemListId !== undefined && itemListId !== state.currentListId) {
    return null;
  }

  const allowCreate = options.allowCreate ?? true;
  const isRestore = options.isRestore ?? false;

  // Never let a late POST 201 / PUT / GET / WS event resurrect a deleted item unless explicitly restored
  if (deletedItemSeq.has(apiItem.id) && !isRestore) {
    debugLog('[ListsManager] Ignoring late response for deleted item', { id: apiItem.id });
    return null;
  }
  if (isRestore) {
    deletedItemSeq.delete(apiItem.id);
  }

  const normalized = convertShoppingListItem(apiItem, state.currentListId ?? itemListId);

  const existingIndex = state.currentItems.findIndex(i => i.id === normalized.id);
  if (existingIndex !== -1) {
    const existing = state.currentItems[existingIndex];
    if (
      typeof existing.version === 'number' &&
      typeof normalized.version === 'number' &&
      normalized.version < existing.version
    ) {
      debugLog('[ListsManager] Ignoring stale item version', {
        id: normalized.id,
        incoming: normalized.version,
        current: existing.version,
      });
      return existing;
    }

    const merged: ShoppingItem = {
      ...existing,
      ...normalized,
      // Preserve fields that partial WS payloads may omit
      version: normalized.version !== undefined ? normalized.version : existing.version,
      notes: ('comment' in apiItem || 'notes' in apiItem) ? normalized.notes : existing.notes,
      pendingSync: false,
    };

    const nextItems = [...state.currentItems];
    nextItems[existingIndex] = merged;
    itemMutationSeq.set(merged.id, ++mutationSeq);
    updateState({ currentItems: nextItems });
    return merged;
  }

  // Allow inserting when explicitly creating/restoring OR when a WS update arrives during the active list's in-flight load
  const isActiveListLoading =
    activeListLoadGeneration !== null &&
    activeListLoadGeneration === listLoadGeneration &&
    lastLoadedListId === state.currentListId;
  if (!allowCreate && !isActiveListLoading) {
    return null;
  }

  itemMutationSeq.set(normalized.id, ++mutationSeq);
  updateState({ currentItems: [...state.currentItems, normalized] });
  return normalized;
}

/**
 * Remove an item by ID from currentItems and selection, recording a sequenced tombstone.
 */
export function removeServerItem(itemId: number, shoppingListId?: number): ShoppingItem | null {
  // Always record tombstone for globally unique itemId even when viewing another list
  const seq = ++mutationSeq;
  deletedItemSeq.set(itemId, seq);
  lastDeletedSeq.set(itemId, seq);
  itemMutationSeq.delete(itemId);

  const state = getState();
  if (shoppingListId !== undefined && shoppingListId !== state.currentListId) {
    return null;
  }

  const index = state.currentItems.findIndex(i => i.id === itemId);
  if (index === -1) {
    return null;
  }

  const removed = state.currentItems[index];
  const nextItems = [...state.currentItems];
  nextItems.splice(index, 1);

  const nextSelection = new Set(state.selectedItemIds);
  nextSelection.delete(itemId);

  updateState({ currentItems: nextItems, selectedItemIds: nextSelection });
  return removed;
}

/**
 * Convert API store response to Store state shape
 */
function convertStore(api: any): Store {
  return {
    id: api.id,
    name: api.name,
    is_active: api.is_active,
    created_at: typeof api.created_at === 'string'
      ? api.created_at
      : (api.created_at?.toISOString?.() ?? undefined),
  };
}

/**
 * Convert API product group response to ProductGroup state shape
 */
function convertProductGroup(api: any): ProductGroup {
  return {
    id: api.id,
    name: api.name,
    parent_id: api.parent_id,
    is_active: api.is_active,
    created_at: typeof api.created_at === 'string'
      ? api.created_at
      : (api.created_at?.toISOString?.() ?? undefined),
  };
}

// ============================================================================
// Initialization
// ============================================================================

/**
 * Initialize lists manager
 *
 * Sets up reconnect handlers to refresh data from API on network restore.
 */
export async function initializeListsManager(): Promise<void> {
  debugLog('[ListsManager] Initializing...');

  // Listen for native browser 'online' event to refresh data after reconnect.
  const handleReconnect = async () => {
    debugLog('[ListsManager] Network restored, refreshing data...');
    await loadShoppingLists();
    const currentState = getState();
    const currentListId = currentState.currentListId;
    if (!currentListId) {
      const { renderLandingView } = await import('../rendering/listRenderer');
      renderLandingView();
    } else if (currentListId) {
      // BUG-7: if the currently-open list was deleted while we were
      // offline, currentListId still points at it on reconnect, and we
      // would fire a 404 against /api/v1/shopping-lists/<id>. Verify
      // the list still exists in the freshly-loaded set; if not, drop
      // the stale id and bounce back to the landing view.
      const stillExists = currentState.shoppingLists.some(
        (list) => list.id === currentListId
      );
      if (!stillExists) {
        debugLog('[ListsManager] Current list no longer exists, returning to landing', {
          currentListId,
        });
        updateState({ currentListId: null, currentItems: [] });
        const { renderLandingView } = await import('../rendering/listRenderer');
        renderLandingView();
        return;
      }
      await loadShoppingListItems(currentListId);
      const { renderCurrentView } = await import('../rendering/tableBuilder');
      renderCurrentView();
    }
  };

  window.addEventListener('online', () => void handleReconnect());

  debugLog('[ListsManager] Initialization complete');
}

// ============================================================================
// Data Loading
// ============================================================================

/**
 * Load all shopping lists from API
 */
export async function loadShoppingLists(): Promise<void> {
  // DEBUG: Simulate load error for async error testing
  if (shouldSimulateLoadError()) {
    if (isVerboseLoggingEnabled()) {
      debugLog('[ListsManager] ❌ Simulating load error (debug mode)');
    }
    throw new Error('Simulated load error for testing');
  }

  try {
    const params = new URLSearchParams({ is_active: 'true' });
    const response = await fetch(`/api/v1/shopping-lists?${params}`, { credentials: 'include' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const listsArray = Array.isArray(data) ? data : (data.shopping_lists ?? data.lists ?? []);
    const shoppingLists = listsArray.map(convertShoppingList);

    updateState({ shoppingLists });
    debugLog('[ListsManager] Loaded shopping lists:', shoppingLists.length);
  } catch (error) {
    console.error('[ListsManager] Error loading shopping lists:', error);
    showToast('Ошибка загрузки списков', 'error');
    updateState({ shoppingLists: [] });
  }
}

/**
 * Load items for specific shopping list from API
 *
 * @param listId - Shopping list numeric ID
 */
export async function loadShoppingListItems(listId: number): Promise<void> {
  if (lastLoadedListId !== listId) {
    // Keep deletedItemSeq across list switches (item IDs are globally unique) so A->B->A late POSTs cannot resurrect deleted items
    itemMutationSeq.clear();
    lastLoadedListId = listId;
  }
  const generation = ++listLoadGeneration;
  const loadStartSeq = mutationSeq;
  // Fetch up to backend max (1000) per page to avoid offset drift on typical lists
  const pageSize = 1000;
  activeListLoadGeneration = generation;
  const releaseLoadCount = (): void => {
    if (activeListLoadGeneration === generation) {
      activeListLoadGeneration = null;
    }
  };

  try {
    const allItems: ShoppingItem[] = [];
    const seenIds = new Set<number>();
    let offset = 0;
    let total: number | null = null;

    while (true) {
      const params = new URLSearchParams({
        shopping_list_id: String(listId),
        limit: String(pageSize),
        offset: String(offset),
      });
      const response = await fetch(`/api/v1/shopping-list-items?${params}`, {
        credentials: 'include',
        cache: 'no-store',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      // Drop stale response if list changed or a newer mutation/read occurred
      if (generation !== listLoadGeneration || getState().currentListId !== listId) {
        debugLog('[ListsManager] Discarding stale list load response', { listId, generation });
        return;
      }

      const data = await response.json();
      const itemsArray = Array.isArray(data) ? data : (data.items ?? data.shopping_list_items ?? []);
      if (typeof data?.total === 'number') {
        total = data.total;
      }

      for (const raw of itemsArray) {
        const converted = convertShoppingListItem(raw, listId);
        if (!seenIds.has(converted.id)) {
          seenIds.add(converted.id);
          allItems.push(converted);
        }
      }

      if (Array.isArray(data) || itemsArray.length < pageSize) {
        break;
      }
      if (total !== null && allItems.length >= total) {
        break;
      }
      offset += itemsArray.length;
    }

    // Final generation & active-list guard before replacing state
    if (generation !== listLoadGeneration || getState().currentListId !== listId) {
      debugLog('[ListsManager] Discarding stale list load before commit', { listId, generation });
      return;
    }

    // Merge with local changes that happened AFTER loadStartSeq; trust server for everything older
    const existingById = new Map(getState().currentItems.map(i => [i.id, i]));
    const mergedItems: ShoppingItem[] = [];
    const mergedIds = new Set<number>();

    for (const fetched of allItems) {
      const deletedAt = deletedItemSeq.get(fetched.id);
      if (deletedAt !== undefined && deletedAt > loadStartSeq) {
        // Deleted locally after this GET started — keep it deleted
        continue;
      }
      // Server returned this active item and no newer local delete exists -> clear stale tombstone (e.g. after /restore)
      if (deletedAt !== undefined) {
        deletedItemSeq.delete(fetched.id);
      }

      const local = existingById.get(fetched.id);
      if (
        local &&
        typeof local.version === 'number' &&
        typeof fetched.version === 'number' &&
        local.version > fetched.version
      ) {
        mergedItems.push(local);
      } else {
        mergedItems.push(fetched);
      }
      mergedIds.add(fetched.id);
    }

    // Preserve ONLY items created/updated locally AFTER this GET started (not items deleted on server while offline)
    for (const local of getState().currentItems) {
      const mutatedAt = itemMutationSeq.get(local.id) ?? 0;
      if (
        !mergedIds.has(local.id) &&
        !deletedItemSeq.has(local.id) &&
        mutatedAt > loadStartSeq &&
        local.list_id === listId
      ) {
        mergedItems.push(local);
        mergedIds.add(local.id);
      }
    }

    // Bump itemMutationSeq for any item whose presence or version changed in this full load
    // so in-flight stale reconcile GET 404 responses are invalidated
    for (const item of mergedItems) {
      const prev = existingById.get(item.id);
      if (!prev || prev.version !== item.version) {
        itemMutationSeq.set(item.id, ++mutationSeq);
      }
    }

    // Record tombstones for items that disappeared in this full load (deleted on another device)
    // so in-flight stale reconcile GET 200 responses cannot re-insert them
    for (const prevId of existingById.keys()) {
      if (!mergedIds.has(prevId)) {
        const seq = ++mutationSeq;
        deletedItemSeq.set(prevId, seq);
        lastDeletedSeq.set(prevId, seq);
        itemMutationSeq.delete(prevId);
      }
    }

    updateState({ currentItems: mergedItems });
    releaseLoadCount();
    debugLog('[ListsManager] Loaded items:', mergedItems.length);

    // Load stores and product groups for dropdowns
    await loadStoresAndGroups();
  } catch (error) {
    console.error('[ListsManager] Error loading items:', error);
    showToast('Ошибка загрузки элементов', 'error');
    // On list switch: items were already cleared by switchToList — no stale data risk.
    // On in-place reload (network restore): preserve last known items for continuity.
  } finally {
    releaseLoadCount();
  }
}

/**
 * Load stores from API
 * Used by CSVImporter after creating new stores
 */
export async function loadStores(): Promise<void> {
  try {
    const response = await fetch('/api/v1/stores', { credentials: 'include' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const storesArray = Array.isArray(data) ? data : (data.stores ?? []);
    const stores = storesArray.map(convertStore);
    updateState({ stores });
    debugLog('[ListsManager] Loaded stores:', stores.length);
  } catch (error) {
    console.error('[ListsManager] Error loading stores:', error);
    updateState({ stores: [] });
  }
}

/**
 * Load product groups from API
 * Used by CSVImporter after creating new product groups
 */
export async function loadProductGroups(): Promise<void> {
  try {
    const response = await fetch('/api/v1/product-groups', { credentials: 'include' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const groupsArray = Array.isArray(data) ? data : (data.product_groups ?? data.groups ?? []);
    const productGroups = groupsArray.map(convertProductGroup);
    updateState({ productGroups });
    debugLog('[ListsManager] Loaded product groups:', productGroups.length);
  } catch (error) {
    console.error('[ListsManager] Error loading product groups:', error);
    updateState({ productGroups: [] });
  }
}

/**
 * Load both stores and product groups (internal helper)
 */
async function loadStoresAndGroups(): Promise<void> {
  await Promise.all([
    loadStores(),
    loadProductGroups()
  ]);
}

/**
 * Switch to a specific shopping list
 *
 * @param listId - Shopping list ID
 */
export async function switchToList(listId: number): Promise<void> {
  // Clear stale items from previous list immediately — prevents wrong items showing on load error
  updateState({ currentListId: listId, currentItems: [] });
  await loadShoppingListItems(listId);
}
