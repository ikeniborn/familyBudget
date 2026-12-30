/* global KeyboardEvent */
/**
 * Bank Import Wizard & Enrichment Workspace — Spreadsheet Selection, Resize & Clipboard Module
 */

import {
    getSelectedIds,
    hasActiveFilters,
    isReadyForImport,
    renderStagingTable,
    restoreSelectedIds,
} from './enrichmentTable';
import {
    COLUMN_WIDTHS_KEY,
    EDITABLE_COLUMNS,
    READONLY_COLUMNS,
    bumpRowMutationSeq,
    getState,
} from './state';
import type { SpreadsheetAnchor, SpreadsheetCellUpdate } from './types';
import { extractApiErrorMessage, showNotification } from './uiHelpers';

export interface SavedCellCoord {
    recordId: string | undefined;
    col: string | undefined;
}

export function loadColumnWidths(): void {
    try {
        const saved = localStorage.getItem(COLUMN_WIDTHS_KEY);
        if (!saved) return;

        const widths = JSON.parse(saved) as Record<string, number>;
        const table = document.getElementById('staging-table');
        if (!table) return;

        Object.entries(widths).forEach(([col, width]) => {
            const th = table.querySelector(`th[data-col="${col}"]`) as HTMLElement | null;
            if (th) {
                th.style.width = `${width}px`;
            }
        });
    } catch (e) {
        console.warn('Failed to load column widths:', e);
    }
}

export function saveColumnWidths(): void {
    try {
        const table = document.getElementById('staging-table');
        if (!table) return;

        const widths: Record<string, number> = {};
        table.querySelectorAll('th[data-col]').forEach((node) => {
            const th = node as HTMLElement;
            const col = th.dataset.col;
            if (col) {
                widths[col] = th.offsetWidth;
            }
        });
        localStorage.setItem(COLUMN_WIDTHS_KEY, JSON.stringify(widths));
    } catch (e) {
        console.warn('Failed to save column widths:', e);
    }
}

function onResizeStart(e: MouseEvent): void {
    const target = e.target as HTMLElement | null;
    if (!target || !target.parentElement) return;

    e.preventDefault();
    e.stopPropagation();

    const state = getState();
    state.isResizing = true;
    state.resizeColumn = target.parentElement;
    state.resizeStartX = e.pageX;
    state.resizeStartWidth = state.resizeColumn.offsetWidth;

    document.body.classList.add('resizing-columns');
    target.classList.add('resizing');
}

function onResizeMove(e: MouseEvent): void {
    const state = getState();
    if (!state.isResizing || !state.resizeColumn) return;

    const diff = e.pageX - state.resizeStartX;
    const newWidth = Math.max(50, state.resizeStartWidth + diff);
    state.resizeColumn.style.width = `${newWidth}px`;
}

function onResizeEnd(): void {
    const state = getState();
    if (!state.isResizing) return;

    state.isResizing = false;
    document.body.classList.remove('resizing-columns');

    if (state.resizeColumn) {
        const handle = state.resizeColumn.querySelector('.resize-handle');
        if (handle) handle.classList.remove('resizing');
    }

    saveColumnWidths();
    state.resizeColumn = null;
}

export function initColumnResize(): void {
    const state = getState();
    const table = document.getElementById('staging-table');
    if (!table) return;

    if (!state.boundResizeTables.has(table)) {
        table.querySelectorAll('.resize-handle').forEach((handle) => {
            (handle as HTMLElement).addEventListener('mousedown', onResizeStart);
        });
        state.boundResizeTables.add(table);
    }

    if (!state.documentResizeBound) {
        document.addEventListener('mousemove', onResizeMove);
        document.addEventListener('mouseup', onResizeEnd);
        state.documentResizeBound = true;
    }
}

export function spreadsheetSelectCell(cell: HTMLElement): void {
    const state = getState();
    cell.classList.add('selected');
    state.spreadsheetSelectedCells.push(cell);
}

export function spreadsheetToggleCellSelection(cell: HTMLElement): void {
    const state = getState();
    if (cell.classList.contains('selected')) {
        cell.classList.remove('selected');
        state.spreadsheetSelectedCells = state.spreadsheetSelectedCells.filter((c) => c !== cell);
    } else {
        spreadsheetSelectCell(cell);
    }
}

export function spreadsheetClearAllSelection(): void {
    document
        .querySelectorAll('.selected, .selected-range, .row-selected, .col-selected')
        .forEach((el) => {
            el.classList.remove('selected', 'selected-range', 'row-selected', 'col-selected');
        });
    getState().spreadsheetSelectedCells = [];
}

export function spreadsheetSelectRange(from: SpreadsheetAnchor, to: SpreadsheetAnchor): void {
    const state = getState();
    spreadsheetClearAllSelection();

    const recordsToUse = hasActiveFilters() ? state.filteredRecords : state.stagingRecords;
    const fromIdx = recordsToUse.findIndex((r) => r.id === from.recordId);
    const toIdx = recordsToUse.findIndex((r) => r.id === to.recordId);

    if (fromIdx === -1 || toIdx === -1) return;

    const minIdx = Math.min(fromIdx, toIdx);
    const maxIdx = Math.max(fromIdx, toIdx);

    const fromColIdx = EDITABLE_COLUMNS.indexOf(from.col);
    const toColIdx = EDITABLE_COLUMNS.indexOf(to.col);

    if (fromColIdx === -1 || toColIdx === -1) {
        for (let i = minIdx; i <= maxIdx; i++) {
            const record = recordsToUse[i];
            EDITABLE_COLUMNS.forEach((col) => {
                const cell = document.querySelector(
                    `.cell[data-record-id="${record.id}"][data-col="${col}"]`
                ) as HTMLElement | null;
                if (cell) spreadsheetSelectCell(cell);
            });
        }
    } else {
        const minCol = Math.min(fromColIdx, toColIdx);
        const maxCol = Math.max(fromColIdx, toColIdx);

        for (let i = minIdx; i <= maxIdx; i++) {
            const record = recordsToUse[i];
            for (let c = minCol; c <= maxCol; c++) {
                const col = EDITABLE_COLUMNS[c];
                const cell = document.querySelector(
                    `.cell[data-record-id="${record.id}"][data-col="${col}"]`
                ) as HTMLElement | null;
                if (cell) spreadsheetSelectCell(cell);
            }
        }
    }
}

export function spreadsheetSelectRow(recordId: number): void {
    spreadsheetClearAllSelection();
    const row = document.querySelector(`tr[data-row="${recordId}"]`);
    if (row) row.classList.add('row-selected');

    EDITABLE_COLUMNS.forEach((col) => {
        const cell = document.querySelector(
            `.cell[data-record-id="${recordId}"][data-col="${col}"]`
        ) as HTMLElement | null;
        if (cell) spreadsheetSelectCell(cell);
    });
}

export function spreadsheetSelectRowRange(fromId: number, toId: number): void {
    const state = getState();
    spreadsheetClearAllSelection();

    const recordsToUse = hasActiveFilters() ? state.filteredRecords : state.stagingRecords;
    const fromIdx = recordsToUse.findIndex((r) => r.id === fromId);
    const toIdx = recordsToUse.findIndex((r) => r.id === toId);

    if (fromIdx === -1 || toIdx === -1) return;

    const minIdx = Math.min(fromIdx, toIdx);
    const maxIdx = Math.max(fromIdx, toIdx);

    for (let i = minIdx; i <= maxIdx; i++) {
        const record = recordsToUse[i];
        const row = document.querySelector(`tr[data-row="${record.id}"]`);
        if (row) row.classList.add('row-selected');

        EDITABLE_COLUMNS.forEach((col) => {
            const cell = document.querySelector(
                `.cell[data-record-id="${record.id}"][data-col="${col}"]`
            ) as HTMLElement | null;
            if (cell) spreadsheetSelectCell(cell);
        });
    }
}

function onCellClick(e: MouseEvent): void {
    const target = e.target as HTMLElement | null;
    if (!target) return;

    const cell = target.closest('.cell') as HTMLElement | null;
    if (!cell) return;

    if (
        target.tagName === 'SELECT' ||
        target.tagName === 'INPUT' ||
        Boolean(target.closest('.category-picker-trigger'))
    ) {
        return;
    }

    const recordId = parseInt(cell.dataset.recordId || '', 10);
    const col = cell.dataset.col || '';
    if (Number.isNaN(recordId) || !col) return;

    const state = getState();

    if (READONLY_COLUMNS.includes(col)) {
        if (e.shiftKey && state.spreadsheetAnchorCell) {
            spreadsheetSelectRowRange(state.spreadsheetAnchorCell.recordId, recordId);
        } else {
            spreadsheetSelectRow(recordId);
            state.spreadsheetAnchorCell = { recordId, col };
        }
    } else if (e.shiftKey && state.spreadsheetAnchorCell) {
        spreadsheetSelectRange(state.spreadsheetAnchorCell, { recordId, col });
    } else if (e.ctrlKey || e.metaKey) {
        spreadsheetToggleCellSelection(cell);
    } else {
        spreadsheetClearAllSelection();
        spreadsheetSelectCell(cell);
        state.spreadsheetAnchorCell = { recordId, col };
    }

    state.spreadsheetCurrentColumn = col;
    updateSpreadsheetStatusBar();
}

export function initCellSelection(): void {
    const state = getState();
    const tbody = document.getElementById('staging-table-body');
    if (!tbody) return;

    if (!state.boundSelectionTbodies.has(tbody)) {
        tbody.addEventListener('click', onCellClick);
        state.boundSelectionTbodies.add(tbody);
    }
}

export function pruneDetachedSpreadsheetSelection(): HTMLElement[] {
    const state = getState();
    const tbody = document.getElementById('staging-table-body');
    state.spreadsheetSelectedCells = state.spreadsheetSelectedCells.filter((cell) =>
        Boolean(cell && cell.isConnected && (!tbody || tbody.contains(cell)))
    );

    if (state.spreadsheetAnchorCell) {
        const anchorEl = tbody?.querySelector(
            `.cell[data-record-id="${state.spreadsheetAnchorCell.recordId}"][data-col="${state.spreadsheetAnchorCell.col}"]`
        );
        if (!anchorEl) {
            state.spreadsheetAnchorCell = null;
        }
    }
    return state.spreadsheetSelectedCells;
}

export function restoreSpreadsheetSelection(savedCoords: SavedCellCoord[] | null = null): void {
    const state = getState();
    const tbody = document.getElementById('staging-table-body');
    const toReselect: SavedCellCoord[] = Array.isArray(savedCoords)
        ? savedCoords
        : pruneDetachedSpreadsheetSelection().map((c) => ({
              recordId: c.dataset.recordId,
              col: c.dataset.col,
          }));

    state.spreadsheetSelectedCells = [];

    toReselect.forEach(({ recordId, col }) => {
        if (!recordId || !col) return;
        const cell = tbody?.querySelector(
            `.cell[data-record-id="${recordId}"][data-col="${col}"]`
        ) as HTMLElement | null;
        if (cell) spreadsheetSelectCell(cell);
    });

    updateSpreadsheetStatusBar();
}

export function showSpreadsheetContextMenu(x: number, y: number): void {
    const menu = document.getElementById('spreadsheet-context-menu');
    if (!menu) return;

    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    menu.classList.remove('hidden');

    const rect = menu.getBoundingClientRect();
    if (rect.right > window.innerWidth) {
        menu.style.left = `${window.innerWidth - rect.width - 10}px`;
    }
    if (rect.bottom > window.innerHeight) {
        menu.style.top = `${window.innerHeight - rect.height - 10}px`;
    }
}

export function hideSpreadsheetContextMenu(): void {
    const menu = document.getElementById('spreadsheet-context-menu');
    if (menu) menu.classList.add('hidden');
}

function onDocumentClickForContextMenu(e: MouseEvent): void {
    const target = e.target as HTMLElement | null;
    const menuItem = target?.closest('.context-menu-item') as HTMLElement | null;

    if (menuItem) {
        e.stopPropagation();
        const action = menuItem.dataset.action;

        switch (action) {
            case 'fill-down':
                void spreadsheetFillDown();
                break;
            case 'fill-selection':
                void spreadsheetFillSelection();
                break;
            case 'copy':
                void spreadsheetCopy();
                break;
            case 'paste':
                void spreadsheetPaste();
                break;
            case 'clear':
                void spreadsheetClearSelection();
                break;
            case 'select-column':
                spreadsheetSelectColumn();
                break;
            case 'select-similar':
                spreadsheetSelectSimilar();
                break;
        }
    } else {
        hideSpreadsheetContextMenu();
    }
}

function onSpreadsheetContextMenu(e: MouseEvent): void {
    const target = e.target as HTMLElement | null;
    const cell = target?.closest('.cell') as HTMLElement | null;
    if (!cell) return;

    e.preventDefault();

    const state = getState();
    if (!cell.classList.contains('selected')) {
        const recordId = parseInt(cell.dataset.recordId || '', 10);
        const col = cell.dataset.col || '';
        if (!Number.isNaN(recordId) && col) {
            spreadsheetClearAllSelection();
            spreadsheetSelectCell(cell);
            state.spreadsheetAnchorCell = { recordId, col };
            state.spreadsheetCurrentColumn = col;
            updateSpreadsheetStatusBar();
        }
    }

    showSpreadsheetContextMenu(e.pageX, e.pageY);
}

export function initContextMenu(): void {
    const state = getState();
    const tbody = document.getElementById('staging-table-body');
    if (!tbody) return;

    if (!state.boundContextMenuTbodies.has(tbody)) {
        tbody.addEventListener('contextmenu', onSpreadsheetContextMenu);
        state.boundContextMenuTbodies.add(tbody);
    }

    if (!state.documentContextMenuBound) {
        document.addEventListener('click', onDocumentClickForContextMenu);
        state.documentContextMenuBound = true;
    }
}

function onSpreadsheetKeyDown(e: KeyboardEvent): void {
    const state = getState();
    pruneDetachedSpreadsheetSelection();
    if (state.spreadsheetSelectedCells.length === 0) return;

    const target = e.target as HTMLElement | null;
    const tag = target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    if ((e.ctrlKey || e.metaKey) && e.key === 'd') {
        e.preventDefault();
        void spreadsheetFillDown();
    } else if ((e.ctrlKey || e.metaKey) && e.key === 'c') {
        e.preventDefault();
        void spreadsheetCopy();
    } else if ((e.ctrlKey || e.metaKey) && e.key === 'v') {
        e.preventDefault();
        void spreadsheetPaste();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        void spreadsheetClearSelection();
    } else if (e.key === 'Escape') {
        spreadsheetClearAllSelection();
        updateSpreadsheetStatusBar();
    }
}

export function initKeyboardShortcuts(): void {
    const state = getState();
    if (state.documentKeyboardBound) return;

    document.addEventListener('keydown', onSpreadsheetKeyDown);
    state.documentKeyboardBound = true;
}

function saveSpreadsheetHistory(): void {
    const state = getState();
    const snapshot = state.stagingRecords.map((r) => ({ ...r }));
    state.spreadsheetHistory.push(snapshot);
    if (state.spreadsheetHistory.length > 50) {
        state.spreadsheetHistory.shift();
    }
}

export function getCellValue(recordId: number, col: string): string | number | null {
    const state = getState();
    const record = state.stagingRecords.find((r) => r.id === recordId);
    if (!record) return null;

    switch (col) {
        case 'comment':
            return record.user_comment || '';
        case 'type':
            return state.rowArticleTypes[recordId] || '';
        case 'article':
            return record.article_id || '';
        case 'fc':
            return record.financial_center_id || '';
        case 'cc':
            return record.cost_center_id || '';
        case 'record_type':
            return record.record_type || 'fact';
        default:
            return '';
    }
}

export async function spreadsheetFillDown(): Promise<void> {
    const state = getState();
    hideSpreadsheetContextMenu();
    pruneDetachedSpreadsheetSelection();
    if (state.spreadsheetSelectedCells.length < 2) {
        showSpreadsheetAction('Выберите минимум 2 ячейки');
        return;
    }

    const byCol: Record<string, HTMLElement[]> = {};
    state.spreadsheetSelectedCells.forEach((cell) => {
        const col = cell.dataset.col || '';
        if (!col) return;
        if (!byCol[col]) byCol[col] = [];
        byCol[col].push(cell);
    });

    saveSpreadsheetHistory();

    let filledCount = 0;
    const updates: SpreadsheetCellUpdate[] = [];

    for (const [col, cells] of Object.entries(byCol)) {
        if (!EDITABLE_COLUMNS.includes(col)) continue;

        cells.sort((a, b) => {
            const aRow = a.closest('tr');
            const bRow = b.closest('tr');
            const parent = aRow?.parentElement;
            if (!aRow || !bRow || !parent) return 0;
            const rows = Array.from(parent.children);
            return rows.indexOf(aRow) - rows.indexOf(bRow);
        });

        const firstRecordId = parseInt(cells[0].dataset.recordId || '', 10);
        if (Number.isNaN(firstRecordId)) continue;
        const firstValue = getCellValue(firstRecordId, col);

        cells.slice(1).forEach((cell) => {
            const recordId = parseInt(cell.dataset.recordId || '', 10);
            if (Number.isNaN(recordId)) return;
            const currentValue = getCellValue(recordId, col);

            if (currentValue !== firstValue) {
                updates.push({ recordId, col, value: firstValue });
                filledCount += 1;
            }
        });
    }

    if (updates.length > 0) {
        await applySpreadsheetUpdates(updates);
    }

    showSpreadsheetAction(`Fill Down: ${filledCount} ячеек заполнено`);
}

export async function spreadsheetFillSelection(): Promise<void> {
    const state = getState();
    hideSpreadsheetContextMenu();
    pruneDetachedSpreadsheetSelection();
    if (state.spreadsheetSelectedCells.length < 1) return;

    const firstCell = state.spreadsheetSelectedCells[0];
    const col = firstCell.dataset.col || '';
    const firstRecordId = parseInt(firstCell.dataset.recordId || '', 10);
    if (!col || Number.isNaN(firstRecordId)) return;

    const value = getCellValue(firstRecordId, col);
    if (!value) {
        showSpreadsheetAction('Первая ячейка пуста');
        return;
    }

    saveSpreadsheetHistory();

    const updates: SpreadsheetCellUpdate[] = [];
    state.spreadsheetSelectedCells.forEach((cell) => {
        if (cell.dataset.col === col) {
            const recordId = parseInt(cell.dataset.recordId || '', 10);
            if (!Number.isNaN(recordId) && getCellValue(recordId, col) !== value) {
                updates.push({ recordId, col, value });
            }
        }
    });

    if (updates.length > 0) {
        await applySpreadsheetUpdates(updates);
    }

    showSpreadsheetAction(`Применено к ${updates.length} ячейкам`);
}

export async function spreadsheetCopy(): Promise<void> {
    const state = getState();
    hideSpreadsheetContextMenu();
    pruneDetachedSpreadsheetSelection();
    if (state.spreadsheetSelectedCells.length === 0) return;

    const firstCell = state.spreadsheetSelectedCells[0];
    const col = firstCell.dataset.col || '';
    const recordId = parseInt(firstCell.dataset.recordId || '', 10);
    if (!col || Number.isNaN(recordId)) return;

    const value = getCellValue(recordId, col);
    state.spreadsheetClipboard = { col, value };

    try {
        await navigator.clipboard.writeText(String(value || ''));
        showSpreadsheetAction(`Скопировано: "${value || '(пусто)'}"`);
    } catch {
        showSpreadsheetAction(`Скопировано (внутренний буфер): "${value || '(пусто)'}"`);
    }
}

export async function spreadsheetPaste(): Promise<void> {
    const state = getState();
    hideSpreadsheetContextMenu();
    pruneDetachedSpreadsheetSelection();
    const clipboard = state.spreadsheetClipboard;
    if (!clipboard) {
        showSpreadsheetAction('Буфер пуст');
        return;
    }

    if (state.spreadsheetSelectedCells.length === 0) return;

    saveSpreadsheetHistory();

    const updates: SpreadsheetCellUpdate[] = [];
    state.spreadsheetSelectedCells.forEach((cell) => {
        if (cell.dataset.col === clipboard.col) {
            const recordId = parseInt(cell.dataset.recordId || '', 10);
            if (!Number.isNaN(recordId) && getCellValue(recordId, clipboard.col) !== clipboard.value) {
                updates.push({
                    recordId,
                    col: clipboard.col,
                    value: clipboard.value,
                });
            }
        }
    });

    if (updates.length > 0) {
        await applySpreadsheetUpdates(updates);
    }

    showSpreadsheetAction(`Вставлено в ${updates.length} ячеек`);
}

export async function spreadsheetClearSelection(): Promise<void> {
    const state = getState();
    hideSpreadsheetContextMenu();
    pruneDetachedSpreadsheetSelection();
    if (state.spreadsheetSelectedCells.length === 0) return;

    saveSpreadsheetHistory();

    const updates: SpreadsheetCellUpdate[] = [];
    state.spreadsheetSelectedCells.forEach((cell) => {
        const col = cell.dataset.col || '';
        if (EDITABLE_COLUMNS.includes(col)) {
            const recordId = parseInt(cell.dataset.recordId || '', 10);
            if (Number.isNaN(recordId)) return;
            const clearValue = col === 'record_type' ? 'fact' : '';
            if (getCellValue(recordId, col) !== clearValue) {
                updates.push({ recordId, col, value: clearValue });
            }
        }
    });

    if (updates.length > 0) {
        await applySpreadsheetUpdates(updates);
    }

    showSpreadsheetAction(`Очищено ${updates.length} ячеек`);
}

export function spreadsheetSelectColumn(): void {
    const state = getState();
    hideSpreadsheetContextMenu();
    if (!state.spreadsheetCurrentColumn) return;

    spreadsheetClearAllSelection();

    const recordsToUse = hasActiveFilters() ? state.filteredRecords : state.stagingRecords;
    recordsToUse.forEach((record) => {
        const cell = document.querySelector(
            `.cell[data-record-id="${record.id}"][data-col="${state.spreadsheetCurrentColumn}"]`
        ) as HTMLElement | null;
        if (cell) spreadsheetSelectCell(cell);
    });

    const header = document.querySelector(`th[data-col="${state.spreadsheetCurrentColumn}"]`);
    if (header) header.classList.add('col-selected');

    updateSpreadsheetStatusBar();
    showSpreadsheetAction(`Выбран столбец: ${state.spreadsheetCurrentColumn}`);
}

export function spreadsheetSelectSimilar(): void {
    const state = getState();
    hideSpreadsheetContextMenu();
    pruneDetachedSpreadsheetSelection();
    if (state.spreadsheetSelectedCells.length === 0) return;

    const firstRecordId = parseInt(state.spreadsheetSelectedCells[0].dataset.recordId || '', 10);
    const firstRecord = state.stagingRecords.find((r) => r.id === firstRecordId);
    if (!firstRecord) return;

    const csvCategory = firstRecord.csv_metadata?.category;
    if (!csvCategory) {
        showSpreadsheetAction('Запись не имеет CSV категории');
        return;
    }

    spreadsheetClearAllSelection();

    const recordsToUse = hasActiveFilters() ? state.filteredRecords : state.stagingRecords;
    let count = 0;

    recordsToUse.forEach((record) => {
        if (record.csv_metadata?.category === csvCategory) {
            EDITABLE_COLUMNS.forEach((col) => {
                const cell = document.querySelector(
                    `.cell[data-record-id="${record.id}"][data-col="${col}"]`
                ) as HTMLElement | null;
                if (cell) spreadsheetSelectCell(cell);
            });
            count += 1;
        }
    });

    updateSpreadsheetStatusBar();
    showSpreadsheetAction(`Выбрано ${count} записей с категорией "${csvCategory}"`);
}

export async function applySpreadsheetUpdates(updates: SpreadsheetCellUpdate[]): Promise<void> {
    const state = getState();
    const selectionCoords: SavedCellCoord[] = pruneDetachedSpreadsheetSelection().map((c) => ({
        recordId: c.dataset.recordId,
        col: c.dataset.col,
    }));

    const byRecord: Record<number, Record<string, string | number | null>> = {};
    updates.forEach(({ recordId, col, value }) => {
        if (!byRecord[recordId]) byRecord[recordId] = {};
        byRecord[recordId][col] = value;
    });

    for (const [recordIdStr, fields] of Object.entries(byRecord)) {
        if ('article' in fields || 'type' in fields) {
            bumpRowMutationSeq(parseInt(recordIdStr, 10));
        }
    }

    for (const [recordIdStr, fields] of Object.entries(byRecord)) {
        const id = parseInt(recordIdStr, 10);
        const payload: Record<string, string | number | null> = {};

        if ('comment' in fields) {
            payload.user_comment = fields.comment ? String(fields.comment) : null;
        }
        if ('type' in fields) {
            const nextType = fields.type ? String(fields.type) : '';
            state.rowArticleTypes[id] = nextType;
            const record = state.stagingRecords.find((r) => r.id === id);
            if (record && record.article_id) {
                const currentArticle = state.allArticles.find((a) => a.id === record.article_id);
                if (currentArticle && currentArticle.type !== nextType) {
                    payload.article_id = null;
                }
            }
        }
        if ('article' in fields) {
            payload.article_id = fields.article ? parseInt(String(fields.article), 10) : null;
        }
        if ('fc' in fields) {
            payload.financial_center_id = fields.fc ? parseInt(String(fields.fc), 10) : null;
        }
        if ('cc' in fields) {
            payload.cost_center_id = fields.cc ? parseInt(String(fields.cc), 10) : null;
        }
        if ('record_type' in fields) {
            payload.record_type = fields.record_type ? String(fields.record_type) : 'fact';
        }

        if (Object.keys(payload).length > 0) {
            try {
                const response = await fetch(`/api/v1/staging/${id}`, {
                    method: 'PATCH',
                    credentials: 'include',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                });

                if (response.ok) {
                    const idx = state.stagingRecords.findIndex((r) => r.id === id);
                    if (idx >= 0) {
                        Object.assign(state.stagingRecords[idx], payload);
                    }
                    const filteredIdx = state.filteredRecords.findIndex((r) => r.id === id);
                    if (filteredIdx >= 0) {
                        Object.assign(state.filteredRecords[filteredIdx], payload);
                    }
                } else {
                    const errorData = await response.json().catch(() => ({}));
                    const detail = extractApiErrorMessage(errorData, 'Ошибка сохранения ячейки');
                    showNotification(`Ошибка обновления: ${detail}`, 'error');
                }
            } catch (error) {
                console.error('Spreadsheet update error:', error);
                const msg = error instanceof Error ? error.message : String(error);
                showNotification(`Ошибка обновления: ${msg}`, 'error');
            }
        }
    }

    const preservedSelectedIds = getSelectedIds();
    renderStagingTable();
    restoreSelectedIds(preservedSelectedIds);
    setTimeout(() => {
        restoreSpreadsheetSelection(selectionCoords);
        initCellSelection();
        loadColumnWidths();
    }, 10);
}

export function updateSpreadsheetStatusBar(): void {
    const state = getState();
    pruneDetachedSpreadsheetSelection();
    const selectedCount = state.spreadsheetSelectedCells.length;

    const selectedEl = document.getElementById('status-selected-cells');
    if (selectedEl) {
        selectedEl.textContent = `${selectedCount} ${selectedCount === 1 ? 'ячейка' : 'ячеек'}`;
    }

    const recordsToUse = hasActiveFilters() ? state.filteredRecords : state.stagingRecords;
    let filledFields = 0;
    let totalFields = 0;
    let readyCount = 0;

    recordsToUse.forEach((record) => {
        const hasType = Boolean(state.rowArticleTypes[record.id]);
        const hasArticle = Boolean(record.article_id);
        const hasFC = Boolean(record.financial_center_id);

        totalFields += 3;
        if (hasType) filledFields += 1;
        if (hasArticle) filledFields += 1;
        if (hasFC) filledFields += 1;

        if (hasType && isReadyForImport(record)) readyCount += 1;
    });

    const filledEl = document.getElementById('status-filled-count');
    if (filledEl) {
        filledEl.textContent = `${filledFields} / ${totalFields}`;
    }
    const readyEl = document.getElementById('status-ready-count');
    if (readyEl) {
        readyEl.textContent = String(readyCount);
    }
}

export function showSpreadsheetAction(text: string): void {
    const state = getState();
    const el = document.getElementById('status-last-action');
    if (!el) return;

    el.textContent = text;

    if (state.spreadsheetLastActionTimeout) {
        clearTimeout(state.spreadsheetLastActionTimeout);
    }

    state.spreadsheetLastActionTimeout = setTimeout(() => {
        el.textContent = '';
    }, 5000);
}

export function initSpreadsheetModules(): void {
    initColumnResize();
    initCellSelection();
    initContextMenu();
    initKeyboardShortcuts();
    loadColumnWidths();
    updateSpreadsheetStatusBar();
}
