/**
 * Lists Manager - CRUD Operations
 *
 * Core create, update, delete operations for shopping list items.
 * Direct REST API calls.
 */

import { getState } from './ListsState';
import { upsertServerItem, removeServerItem, getItemMutationSeq, getItemDeletedSeq } from './stateManager';
import { renderCurrentView } from '../rendering/tableBuilder';
import { updateFABButtons } from '../features/searchFilter';
import { updateFABVisibility } from '../rendering/listRenderer';

export class ApiHttpError extends Error {
  status: number;
  detail: any;

  constructor(status: number, message: string, detail?: any) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.detail = detail;
  }
}

async function parseErrorDetail(response: Response): Promise<any> {
  try {
    const body = await response.json();
    const detail = body?.detail ?? body;
    if (detail && typeof detail === 'object' && detail.message && typeof detail.message === 'object') {
      return detail.message;
    }
    return detail;
  } catch {
    return null;
  }
}

function isAmbiguousHttpStatus(status: number): boolean {
  return status === 408 || status === 502 || status === 503 || status === 504;
}

// ============================================================================
// Type Definitions
// ============================================================================

declare const showToast: (message: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
declare const showConfirmDialog: (message: string, title?: string) => Promise<boolean>;
declare const debugLog: (...args: any[]) => void;

export interface ItemData {
  shopping_list_id?: number;
  store_id?: number;
  product_group_id?: number;
  product_name?: string;
  quantity?: number;
  unit?: string | null;
  comment?: string | null;
  is_completed?: boolean;
  client_operation_id?: string;
  expected_version?: number;
}

// ============================================================================
// DOM Selectors
// ============================================================================

const SELECTORS = {
  hierarchyItem: (id: number): string => `.hierarchy-item[data-item-id="${id}"]`,
  hierarchyItemName: '.hierarchy-item-name',
  tableRow: (id: number): string => `#items-table-body tr[data-item-id="${id}"]`,
  tableItemName: '.table-item-name'
} as const;

// ============================================================================
// UI Helper Functions
// ============================================================================

/**
 * Refresh UI after state changes
 */
function refreshUI(): void {
  renderCurrentView();
  updateFABButtons();
  updateFABVisibility();
}

// ============================================================================
// Create Operations
// ============================================================================

/**
 * Create new shopping list item via REST API.
 *
 * @param data - Item data
 * @returns Created item
 */
export async function createItem(data: ItemData): Promise<any> {
  const state = getState();

  try {
    const itemData = {
      ...data,
      shopping_list_id: state.currentListId
    };

    const response = await fetch('/api/v1/shopping-list-items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(itemData)
    });

    if (!response.ok) {
      const detail = await parseErrorDetail(response);
      throw new ApiHttpError(response.status, `HTTP ${response.status}: ${response.statusText}`, detail);
    }

    const result = await response.json();
    debugLog('[LIST_OPS] Item created via API', { id: result.id, version: result.version });

    upsertServerItem(result);
    showToast('Товар добавлен', 'success');
    refreshUI();

    return result;
  } catch (error) {
    console.error('[LIST_OPS] Error creating item:', error);
    if (error instanceof ApiHttpError) {
      if (error.status === 409 && error.detail?.code === 'item_deleted') {
        showToast('Исходный товар уже был удалён', 'warning');
      } else {
        showToast('Ошибка создания товара', 'error');
      }
    } else {
      showToast('Нет ответа сервера — нажмите «Сохранить» ещё раз для безопасного повтора', 'warning');
    }
    throw error;
  }
}

// ============================================================================
// Update Operations
// ============================================================================

/**
 * Update shopping list item via REST API.
 *
 * @param itemId - Item ID
 * @param data - Updated data (partial)
 * @returns Updated item
 */
export async function updateItem(itemId: number, data: Partial<ItemData>): Promise<any> {
  try {
    const response = await fetch(`/api/v1/shopping-list-items/${itemId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(data)
    });

    if (!response.ok) {
      const detail = await parseErrorDetail(response);
      throw new ApiHttpError(response.status, `HTTP ${response.status}: ${response.statusText}`, detail);
    }

    const result = await response.json();
    debugLog('[LIST_OPS] Item updated via API', { id: itemId, version: result.version });

    upsertServerItem(result, { allowCreate: false });
    showToast('Товар обновлен', 'success');
    refreshUI();

    return result;
  } catch (error) {
    console.error('[LIST_OPS] Error updating item:', error);
    showToast('Ошибка обновления товара', 'error');
    throw error;
  }
}

// Per-item serialization queue for completion toggles
const inFlightToggleByItem = new Map<number, Promise<void>>();
// Per-item reconcile sequence to discard stale GET 200 / 404 responses
const reconcileSeqByItem = new Map<number, number>();
// Sticky allowRestore flag while a restore-capable reconcile is pending for an item
const reconcileAllowRestoreByItem = new Map<number, boolean>();

/**
 * Reconcile a single item directly from the server (bypassing caches),
 * with bounded retry backoff if the server is temporarily unavailable while online.
 */
export async function reconcileItemById(
  itemId: number,
  attempt: number = 0,
  allowRestore: boolean = false
): Promise<void> {
  const maxAttempts = 3;
  const effectiveAllowRestore = allowRestore || (reconcileAllowRestoreByItem.get(itemId) ?? false);
  reconcileAllowRestoreByItem.set(itemId, effectiveAllowRestore);

  const myReconcileSeq = (reconcileSeqByItem.get(itemId) ?? 0) + 1;
  reconcileSeqByItem.set(itemId, myReconcileSeq);
  const startItemSeq = getItemMutationSeq(itemId);
  const startDeletedSeq = getItemDeletedSeq(itemId);

  // For 404 or retry: any newer mutation/load invalidates this reconcile
  const isStillFreshFor404 = (): boolean =>
    reconcileSeqByItem.get(itemId) === myReconcileSeq &&
    getItemMutationSeq(itemId) === startItemSeq;

  // For 200: only a newer reconcile or a newer deletion invalidates this response;
  // version comparison in upsertServerItem ensures v2 from reconcile still upgrades v1 from full GET
  const isStillFreshFor200 = (): boolean =>
    reconcileSeqByItem.get(itemId) === myReconcileSeq &&
    getItemDeletedSeq(itemId) === startDeletedSeq;

  const scheduleRetry = (): void => {
    if (attempt < maxAttempts && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
      setTimeout(() => {
        if (isStillFreshFor404()) {
          void reconcileItemById(itemId, attempt + 1, effectiveAllowRestore);
        }
      }, 1500 * Math.pow(2, attempt));
    }
  };

  try {
    const response = await fetch(`/api/v1/shopping-list-items/${itemId}`, {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (response.status === 404) {
      if (!isStillFreshFor404()) {
        debugLog('[LIST_OPS] Discarding stale reconcile 404', { itemId, myReconcileSeq, startItemSeq });
        return;
      }
      reconcileAllowRestoreByItem.delete(itemId);
      removeServerItem(itemId);
      refreshUI();
      return;
    }
    if (!response.ok) {
      if (isStillFreshFor404()) {
        scheduleRetry();
      }
      return;
    }
    const result = await response.json();
    if (!isStillFreshFor200()) {
      debugLog('[LIST_OPS] Discarding stale reconcile 200', { itemId, myReconcileSeq, startDeletedSeq });
      return;
    }
    reconcileAllowRestoreByItem.delete(itemId);
    upsertServerItem(
      result,
      effectiveAllowRestore ? { allowCreate: true, isRestore: true } : { allowCreate: false }
    );
    refreshUI();
  } catch (err) {
    debugLog('[LIST_OPS] Failed to reconcile item', { itemId, attempt, err });
    if (isStillFreshFor404()) {
      scheduleRetry();
    }
  }
}

/**
 * Toggle item completed status via REST API with optimistic locking (expected_version).
 * Serialized per item; ambiguous network failures keep uncertain status instead of blindly reverting.
 */
export async function toggleItemCompleted(itemId: number, isCompleted: boolean): Promise<void> {
  const prev = inFlightToggleByItem.get(itemId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(() => runToggleItemCompleted(itemId, isCompleted));
  inFlightToggleByItem.set(itemId, next);
  try {
    await next;
  } finally {
    if (inFlightToggleByItem.get(itemId) === next) {
      inFlightToggleByItem.delete(itemId);
    }
  }
}

async function runToggleItemCompleted(itemId: number, isCompleted: boolean): Promise<void> {
  const state = getState();

  const item = state.currentItems.find(i => i.id === itemId);
  if (!item) {
    debugLog('[LIST_OPS] Item not found in state during toggle, skipping', { itemId });
    return;
  }

  const expectedVersion = item.version;

  // Optimistic DOM update (instant visual feedback)
  updateItemCompletedDom(itemId, isCompleted);
  item.is_completed = isCompleted;
  item.pendingSync = true;
  if (getState().hideCompleted) {
    renderCurrentView();
  }

  try {
    const payload: Record<string, any> = { is_completed: isCompleted };
    if (typeof expectedVersion === 'number') {
      payload.expected_version = expectedVersion;
    }

    const response = await fetch(`/api/v1/shopping-list-items/${itemId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(payload)
    });

    if (response.status === 409) {
      const detail = await parseErrorDetail(response);
      if (detail?.item) {
        const applied = upsertServerItem(detail.item, { allowCreate: false });
        refreshUI();
        if (applied && applied.is_completed !== isCompleted) {
          showToast('Товар был изменён на другом устройстве', 'info');
        }
        return;
      }
      await reconcileItemById(itemId);
      showToast('Товар был изменён на другом устройстве', 'info');
      return;
    }

    if (response.status === 404) {
      removeServerItem(itemId);
      refreshUI();
      showToast('Товар был удалён', 'info');
      return;
    }

    if (!response.ok) {
      const detail = await parseErrorDetail(response);
      throw new ApiHttpError(response.status, `HTTP ${response.status}: ${response.statusText}`, detail);
    }

    const result = await response.json();
    debugLog('[LIST_OPS] Item completion toggled via API', {
      id: itemId,
      isCompleted,
      version: result.version,
    });

    upsertServerItem(result, { allowCreate: false });
    refreshUI();
  } catch (error) {
    console.error('[LIST_OPS] Error toggling item completed:', error);

    if (error instanceof ApiHttpError && !isAmbiguousHttpStatus(error.status)) {
      // Definitive HTTP rejection — safe to revert local state
      updateItemCompletedDom(itemId, !isCompleted);
      const revertItem = getState().currentItems.find(i => i.id === itemId);
      if (revertItem) {
        revertItem.is_completed = !isCompleted;
        revertItem.pendingSync = false;
      }
      refreshUI();
      showToast('Ошибка обновления статуса', 'error');
      return;
    }

    // Ambiguous network error or 502/503/504 (request may have committed on server):
    // Keep pendingSync flag, warn user, and schedule reconciliation if browser is online.
    const uncertainItem = getState().currentItems.find(i => i.id === itemId);
    if (uncertainItem) {
      uncertainItem.pendingSync = true;
    }
    showToast('Нет ответа сервера — проверяем актуальный статус товара', 'warning');
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      setTimeout(() => void reconcileItemById(itemId), 1500);
    }
  }
}

/**
 * Update item completed state in DOM (optimistic update without full re-render)
 *
 * @param itemId - Item ID
 * @param isCompleted - Completed state to set
 */
function updateItemCompletedDom(itemId: number, isCompleted: boolean): void {
  const hierarchyItem = document.querySelector(SELECTORS.hierarchyItem(itemId));
  if (hierarchyItem) {
    hierarchyItem.classList.toggle('completed', isCompleted);
    hierarchyItem.setAttribute('data-item-completed', String(isCompleted));

    const nameElement = hierarchyItem.querySelector(SELECTORS.hierarchyItemName);
    if (nameElement) {
      nameElement.classList.toggle('line-through', isCompleted);
    }
  }

  const tableRow = document.querySelector(SELECTORS.tableRow(itemId));
  if (tableRow) {
    tableRow.classList.toggle('completed', isCompleted);
    const tableName = tableRow.querySelector(SELECTORS.tableItemName);
    if (tableName) {
      tableName.classList.toggle('line-through', isCompleted);
      tableName.classList.toggle('opacity-60', isCompleted);
    }
  }
}

// ============================================================================
// Delete Operations
// ============================================================================

/**
 * Delete shopping list item via REST API.
 *
 * @param itemId - Item ID
 * @param skipConfirm - Skip confirmation dialog (default: false)
 */
export async function deleteItem(itemId: number, skipConfirm: boolean = false): Promise<void> {
  if (!skipConfirm) {
    const confirmed = await showConfirmDialog(
      'Удалить этот товар?',
      '🗑️ Удаление товара'
    );
    if (!confirmed) {
      return;
    }
  }

  try {
    const response = await fetch(`/api/v1/shopping-list-items/${itemId}`, {
      method: 'DELETE',
      credentials: 'same-origin'
    });

    if (!response.ok && response.status !== 404) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    debugLog('[LIST_OPS] Item deleted via API', { id: itemId });

    removeServerItem(itemId);
    showToast('Товар удален', 'success');
    refreshUI();

  } catch (error) {
    console.error('[LIST_OPS] Error deleting item:', error);
    showToast('Ошибка удаления товара', 'error');
  }
}

/**
 * Delete multiple items via REST API (parallel requests).
 *
 * @param itemIds - Array of item IDs to delete
 * @param skipConfirm - Skip confirmation dialog (default: false)
 */
export async function deleteMultipleItems(itemIds: number[], skipConfirm: boolean = false): Promise<void> {
  if (itemIds.length === 0) return;

  if (!skipConfirm) {
    const confirmed = await showConfirmDialog(
      `Удалить выбранные товары (${itemIds.length})?\nЭто действие необратимо.`,
      '🗑️ Удаление товаров'
    );
    if (!confirmed) {
      return;
    }
  }

  try {
    const results = await Promise.allSettled(
      itemIds.map(async id => {
        const response = await fetch(`/api/v1/shopping-list-items/${id}`, {
          method: 'DELETE',
          credentials: 'same-origin'
        });
        if (!response.ok && response.status !== 404) {
          throw new Error(`HTTP ${response.status}`);
        }
        return id;
      })
    );

    let confirmedCount = 0;
    let failedCount = 0;
    for (const res of results) {
      if (res.status === 'fulfilled') {
        removeServerItem(res.value);
        confirmedCount += 1;
      } else {
        failedCount += 1;
      }
    }

    debugLog('[LIST_OPS] Bulk deleted items via API', { confirmedCount, failedCount });
    refreshUI();

    if (failedCount === 0) {
      showToast(`Удалено товаров: ${confirmedCount}`, 'success');
    } else if (confirmedCount > 0) {
      showToast(`Удалено: ${confirmedCount}, не подтверждено: ${failedCount}`, 'warning');
    } else {
      showToast('Ошибка удаления товаров', 'error');
    }

  } catch (error) {
    console.error('[LIST_OPS] Error deleting multiple items:', error);
    showToast('Ошибка удаления товаров', 'error');
  }
}

// ============================================================================
// Cache Management
// ============================================================================

/**
 * Update items cache (no-op kept for callsite compatibility).
 * Data is loaded directly from API on demand.
 */
export async function updateItemsCache(): Promise<void> {
  debugLog('[ListsManager] Cache update skipped (API-only mode)');
}
