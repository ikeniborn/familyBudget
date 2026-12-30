/**
 * Bank Import Wizard & Enrichment Workspace — Staging Enrichment Table, Filters & Import Execution
 */

import {
    applyTriggerLabelForArticle,
    closeCategoryPopover,
    getBulkFilteredArticleId,
    initBulkFilteredCategoryTree,
    openCellCategoryPicker,
    refreshCellCategoryTrigger,
    updateCellCategoryType,
} from './categoryPicker';
import {
    initCellSelection,
    loadColumnWidths,
    spreadsheetClearAllSelection,
    updateSpreadsheetStatusBar,
} from './spreadsheet';
import { bumpRowMutationSeq, getGlobalBridge, getState } from './state';
import type { BulkApplyScope, RegistryMatch, StagingRecord } from './types';
import {
    BANK_ROW_REASONS,
    bankAmountLabel,
    extractApiErrorMessage,
    showConfirmDialog,
    showNotification,
    translateImportError,
    updateProgressIndicator,
} from './uiHelpers';

type MutableIdField = 'article_id' | 'financial_center_id' | 'cost_center_id';

function generateConfirmationId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    const bytes = new Uint8Array(16);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        crypto.getRandomValues(bytes);
    } else {
        for (let i = 0; i < 16; i++) {
            bytes[i] = Math.floor(Math.random() * 256);
        }
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function loadStagingTable(): Promise<void> {
    const state = getState();
    if (!state.selectedBankId) {
        state.stagingRecords = [];
        state.filteredRecords = [];
        renderStagingTable();
        return;
    }

    const targetBankId = state.selectedBankId;
    const seq = ++state.stagingLoadSeq;
    if (state.stagingLoadAbort) {
        state.stagingLoadAbort.abort();
    }
    const controller = new AbortController();
    state.stagingLoadAbort = controller;

    try {
        const response = await fetch('/api/v1/staging', {
            credentials: 'include',
            signal: controller.signal,
        });

        if (seq !== state.stagingLoadSeq || state.selectedBankId !== targetBankId) {
            return;
        }

        if (!response.ok) {
            throw new Error('Failed to load staging');
        }

        const allStagingRecords = (await response.json()) as StagingRecord[];
        if (seq !== state.stagingLoadSeq || state.selectedBankId !== targetBankId) {
            return;
        }

        state.stagingRecords = allStagingRecords.filter(
            (r) => r.bank_provider_id === targetBankId
        );

        populateCsvCategoryFilter();
        populateBulkFilteredSelects();
        initBulkFilteredCategoryTree();
        applyFilters();

        const step1 = document.getElementById('step-1-bank-selection');
        const step3 = document.getElementById('step-3-mapping');
        const step4 = document.getElementById('step-4-enrichment');
        if (step1) step1.style.display = 'none';
        if (step3) step3.style.display = 'none';
        if (step4) step4.style.display = 'block';
        updateProgressIndicator(4);
    } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
            return;
        }
        if (seq !== state.stagingLoadSeq) {
            return;
        }
        console.error('Load staging error:', error);
        const msg = error instanceof Error ? error.message : String(error);
        showNotification(`Ошибка загрузки staging: ${msg}`, 'error');
    } finally {
        if (state.stagingLoadAbort === controller) {
            state.stagingLoadAbort = null;
        }
    }
}

export const loadStagingTableByBank = loadStagingTable;

export function renderStagingTable(): void {
    const state = getState();
    const tbody = document.getElementById('staging-table-body');
    if (!tbody) return;

    closeCategoryPopover(false);
    state.cellCategoryPickers.forEach((picker) => {
        try {
            picker.destroy();
        } catch {
            // Element already detached
        }
    });
    state.cellCategoryPickers.clear();

    state.spreadsheetSelectedCells = [];
    document.querySelectorAll('.col-header.col-selected, th.col-selected').forEach((el) => {
        el.classList.remove('col-selected');
    });

    tbody.replaceChildren();

    const recordsToRender = hasActiveFilters() ? state.filteredRecords : state.stagingRecords;

    recordsToRender.forEach((record, index) => {
        const row = createStagingRow(record, index);
        tbody.appendChild(row);
    });

    updateStats();
    updateBulkPanel();

    setTimeout(() => {
        initCellSelection();
        loadColumnWidths();
        updateSpreadsheetStatusBar();
    }, 10);
}

export function getImportAiStagingIds(): number[] {
    return getState()
        .filteredRecords.filter(
            (row) =>
                !row.article_id &&
                !row.already_imported &&
                !row.amount_error &&
                !row.matches?.length
        )
        .map((row) => row.id);
}

export function isImportRowAiEligible(stagingId: number): boolean {
    const state = getState();
    if (!state.selectedBankId) return false;
    const row = state.stagingRecords.find((r) => r.id === stagingId);
    if (!row) return false;
    return Boolean(
        !row.article_id &&
            !row.already_imported &&
            !row.amount_error &&
            !row.matches?.length
    );
}

export function createStagingRow(record: StagingRecord, _index = 0): HTMLTableRowElement {
    const state = getState();
    const row = document.createElement('tr');
    row.id = `staging-row-${record.id}`;
    row.dataset.row = String(record.id);

    const setCellData = (cell: HTMLElement, col: string): void => {
        cell.dataset.col = col;
        cell.dataset.recordId = String(record.id);
        cell.classList.add('cell');
    };

    // Checkbox
    const checkboxCell = document.createElement('td');
    checkboxCell.dataset.col = 'checkbox';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'checkbox checkbox-sm';
    checkbox.id = `select-${record.id}`;
    const matches = record.matches || [];
    checkbox.disabled = Boolean(record.already_imported || record.amount_error || matches.length);
    checkbox.setAttribute('aria-label', `Выбрать строку ${record.source_row ?? record.id}`);
    checkbox.onchange = () => {
        if (matches.length && !checkbox.checked) checkbox.disabled = true;
        updateStats();
    };
    checkboxCell.appendChild(checkbox);

    // Status indicator
    const statusCell = document.createElement('td');
    statusCell.className = 'text-center cell';
    statusCell.dataset.col = 'status';
    statusCell.dataset.recordId = String(record.id);
    statusCell.textContent = getStatusIndicator(record);
    if (record.already_imported || record.amount_error) {
        statusCell.textContent = record.already_imported
            ? 'Строка уже импортирована'
            : (record.amount_error && BANK_ROW_REASONS[record.amount_error]) ||
              record.amount_error ||
              '';
    } else if (matches.length) {
        statusCell.classList.add('bg-warning/20');
        statusCell.textContent = 'Возможный дубль в реестре';
        for (const match of matches) {
            const fact = document.createElement('div');
            fact.className = 'text-xs';
            fact.textContent = `#${match.id} · ${match.fact_date} · ${match.amount} ₽ · ${match.account_name || 'Без счёта'}`;
            statusCell.append(fact);
        }
        const acknowledge = document.createElement('button');
        acknowledge.type = 'button';
        acknowledge.className = 'btn btn-xs btn-outline mt-1';
        acknowledge.textContent = 'Это отдельная операция';
        acknowledge.onclick = (event) => {
            event.stopPropagation();
            checkbox.disabled = false;
            checkbox.checked = true;
            updateStats();
        };
        statusCell.append(acknowledge);
    }

    // Date
    const dateCell = document.createElement('td');
    setCellData(dateCell, 'date');
    dateCell.textContent = record.fact_date;

    // Amount
    const amountCell = document.createElement('td');
    setCellData(amountCell, 'amount');
    if (record.whole_amount != null) {
        amountCell.textContent = `${bankAmountLabel(record.whole_amount)} ₽`;
        amountCell.title = `В выписке: ${bankAmountLabel(record.original_amount ?? record.amount_string)} ₽. Разница: ${bankAmountLabel(record.amount_difference, true)} ₽`;
        amountCell.classList.add(Number(record.whole_amount) < 0 ? 'text-error' : 'text-success');
    } else {
        amountCell.textContent = bankAmountLabel(record.amount_string);
    }

    // Description
    const descCell = document.createElement('td');
    setCellData(descCell, 'description');
    descCell.textContent = record.description || '';
    descCell.title = descCell.textContent;
    descCell.classList.add('max-w-xs', 'truncate');

    // CSV Metadata: Category
    const csvCategoryCell = document.createElement('td');
    setCellData(csvCategoryCell, 'csv_category');
    csvCategoryCell.classList.add('text-xs', 'text-base-content/70', 'max-w-[150px]', 'truncate');
    csvCategoryCell.textContent = record.csv_metadata?.category || '';
    csvCategoryCell.title = record.csv_metadata?.category || '';

    // Comment
    const commentCell = document.createElement('td');
    setCellData(commentCell, 'comment');
    const commentInput = document.createElement('input');
    commentInput.type = 'text';
    commentInput.className = 'input input-bordered input-sm w-full';
    commentInput.id = `comment-${record.id}`;
    commentInput.value = record.user_comment || '';
    commentInput.placeholder = 'Комментарий...';
    commentInput.onblur = () => {
        void updateStagingComment(record.id, commentInput.value);
    };
    commentCell.appendChild(commentInput);

    // Article Type (MUST run before createArticleSelect so rowArticleTypes[record.id] is initialized)
    const typeCell = document.createElement('td');
    setCellData(typeCell, 'type');
    const typeSelect = createTypeSelect(record);
    typeCell.appendChild(typeSelect);
    if (!state.rowArticleTypes[record.id]) {
        typeCell.classList.add('empty-field');
    }

    // Article
    const articleCell = document.createElement('td');
    setCellData(articleCell, 'article');
    const articleSelect = createArticleSelect(record);
    articleCell.appendChild(articleSelect);
    if (!record.article_id) {
        articleCell.classList.add('empty-field');
    }

    // Financial Center
    const fcCell = document.createElement('td');
    setCellData(fcCell, 'fc');
    const fcSelect = createFCSelect(record);
    fcCell.appendChild(fcSelect);
    if (!record.financial_center_id) {
        fcCell.classList.add('empty-field');
    }

    // Cost Center
    const ccCell = document.createElement('td');
    setCellData(ccCell, 'cc');
    const ccSelect = createCCSelect(record);
    ccCell.appendChild(ccSelect);

    // Record Type
    const recordTypeCell = document.createElement('td');
    setCellData(recordTypeCell, 'record_type');
    const recordTypeSelect = createRecordTypeSelect(record);
    recordTypeCell.appendChild(recordTypeSelect);

    // Actions
    const actionsCell = document.createElement('td');
    actionsCell.dataset.col = 'actions';
    const bridge = getGlobalBridge();
    if (typeof bridge.renderDeleteButtonDesktop === 'function') {
        actionsCell.innerHTML = bridge.renderDeleteButtonDesktop(
            record.id,
            'deleteStagingRecord',
            'staging-record'
        );
    } else {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-ghost btn-xs text-error';
        delBtn.textContent = '✕';
        delBtn.onclick = () => {
            void deleteStagingRecord(record.id);
        };
        actionsCell.appendChild(delBtn);
    }

    row.appendChild(checkboxCell);
    row.appendChild(statusCell);
    row.appendChild(dateCell);
    row.appendChild(amountCell);
    row.appendChild(descCell);
    row.appendChild(csvCategoryCell);
    row.appendChild(commentCell);
    row.appendChild(typeCell);
    row.appendChild(articleCell);
    row.appendChild(fcCell);
    row.appendChild(ccCell);
    row.appendChild(recordTypeCell);
    row.appendChild(actionsCell);

    return row;
}

export function createArticleSelect(record: StagingRecord): HTMLDivElement {
    const wrapper = document.createElement('div');
    wrapper.id = `article-${record.id}`;
    wrapper.className = 'article-cell-picker';

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'select select-bordered select-sm w-full text-left category-picker-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    applyTriggerLabelForArticle(trigger, record.article_id, 'Выберите категорию');
    trigger.onclick = () => {
        openCellCategoryPicker(record.id, trigger, (recId, artId) => {
            void updateStagingField(recId, 'article_id', artId);
        });
    };
    wrapper.append(trigger);

    return wrapper;
}

export function createFCSelect(record: StagingRecord): HTMLSelectElement {
    const state = getState();
    const select = document.createElement('select');
    select.id = `fc-${record.id}`;
    select.className = 'select select-bordered select-sm w-full';

    const emptyOption = document.createElement('option');
    emptyOption.value = '';
    emptyOption.textContent = '-- Выберите --';
    select.appendChild(emptyOption);

    state.financialCenters.forEach((fc) => {
        const option = document.createElement('option');
        option.value = String(fc.id);
        option.textContent = fc.name;
        if (record.financial_center_id === fc.id) {
            option.selected = true;
        }
        select.appendChild(option);
    });

    select.onchange = () => {
        void updateStagingField(record.id, 'financial_center_id', select.value);
    };

    return select;
}

export function createCCSelect(record: StagingRecord): HTMLSelectElement {
    const state = getState();
    const select = document.createElement('select');
    select.id = `cc-${record.id}`;
    select.className = 'select select-bordered select-sm w-full';

    const emptyOption = document.createElement('option');
    emptyOption.value = '';
    emptyOption.textContent = '-- Не задан --';
    select.appendChild(emptyOption);

    state.costCenters.forEach((cc) => {
        const option = document.createElement('option');
        option.value = String(cc.id);
        option.textContent = cc.name;
        if (record.cost_center_id === cc.id) {
            option.selected = true;
        }
        select.appendChild(option);
    });

    select.onchange = () => {
        void updateStagingField(record.id, 'cost_center_id', select.value);
    };

    return select;
}

export function createRecordTypeSelect(record: StagingRecord): HTMLSelectElement {
    const select = document.createElement('select');
    select.id = `record-type-${record.id}`;
    select.className = 'select select-bordered select-sm w-full';

    const options = [
        { value: 'fact', label: 'Факт' },
        { value: 'plan', label: 'План' },
    ];

    options.forEach((opt) => {
        const option = document.createElement('option');
        option.value = opt.value;
        option.textContent = opt.label;
        if ((record.record_type || 'fact') === opt.value) {
            option.selected = true;
        }
        select.appendChild(option);
    });

    select.onchange = () => {
        void updateStagingRecordType(record.id, select.value);
    };
    return select;
}

export async function updateStagingRecordType(stagingId: number, value: string): Promise<void> {
    const state = getState();
    try {
        const response = await fetch(`/api/v1/staging/${stagingId}`, {
            method: 'PATCH',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ record_type: value }),
        });

        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(extractApiErrorMessage(error, 'Update failed'));
        }

        const recordIndex = state.stagingRecords.findIndex((r) => r.id === stagingId);
        if (recordIndex >= 0) {
            state.stagingRecords[recordIndex].record_type = value;
        }
        const filteredIndex = state.filteredRecords.findIndex((r) => r.id === stagingId);
        if (filteredIndex >= 0) {
            state.filteredRecords[filteredIndex].record_type = value;
        }
        updateStats();
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        showNotification(`Ошибка: ${msg}`, 'error');
    }
}

export function createTypeSelect(record: StagingRecord): HTMLSelectElement {
    const state = getState();
    const select = document.createElement('select');
    select.id = `article-type-${record.id}`;
    select.className = 'select select-bordered select-sm w-full';

    const amount = parseFloat(String(record.amount_string || '0').replace(',', '.'));
    const defaultType = amount < 0 ? 'expense' : 'income';
    const savedType = state.rowArticleTypes[record.id];

    let typeFromArticle: string | null = null;
    if (record.article_id) {
        const existingArticle = state.allArticles.find((a) => a.id === record.article_id);
        if (existingArticle) {
            typeFromArticle = existingArticle.type;
        }
    }

    const currentType = savedType || typeFromArticle || defaultType;
    if (!savedType) {
        state.rowArticleTypes[record.id] = currentType;
    }

    const options = [
        { value: 'expense', label: '💸 Расход', color: 'rgb(239, 68, 68)' },
        { value: 'income', label: '💰 Доход', color: 'rgb(34, 197, 94)' },
    ];

    options.forEach((opt) => {
        const option = document.createElement('option');
        option.value = opt.value;
        option.textContent = opt.label;
        option.style.color = opt.color;
        if (opt.value === currentType) {
            option.selected = true;
        }
        select.appendChild(option);
    });

    select.onchange = () => {
        state.rowArticleTypes[record.id] = select.value;
        void updateRowArticleOptions(record.id, true);
        updateRowStatusIndicator(record.id);
    };

    return select;
}

export async function updateRowArticleOptions(
    recordId: number,
    resetArticle = false
): Promise<void> {
    const state = getState();
    const typeSelect = document.getElementById(
        `article-type-${recordId}`
    ) as HTMLSelectElement | null;
    if (!typeSelect) return;

    const selectedType = typeSelect.value;

    if (resetArticle) {
        await updateStagingField(recordId, 'article_id', null);
        const recordIndex = state.stagingRecords.findIndex((r) => r.id === recordId);
        if (recordIndex >= 0) {
            state.stagingRecords[recordIndex].article_id = null;
        }
    }

    updateCellCategoryType(recordId, selectedType);
    updateStats();
}

export function toggleSelectAll(sourceCheckbox: HTMLInputElement): void {
    const state = getState();
    const selectAll = sourceCheckbox.checked;
    const recordsToToggle = hasActiveFilters() ? state.filteredRecords : state.stagingRecords;

    recordsToToggle.forEach((record) => {
        const checkbox = document.getElementById(`select-${record.id}`) as HTMLInputElement | null;
        if (checkbox && !checkbox.disabled) {
            checkbox.checked = selectAll;
            if (!selectAll && record.matches?.length) {
                checkbox.disabled = true;
            }
        }
    });

    updateStats();
}

export async function updateStagingField(
    stagingId: number,
    fieldName: MutableIdField,
    value: string | number | null
): Promise<void> {
    const state = getState();
    if (fieldName === 'article_id') {
        bumpRowMutationSeq(stagingId);
    }
    try {
        const parsedValue =
            value !== null && value !== '' ? parseInt(String(value), 10) : null;
        const normalized = parsedValue !== null && !Number.isNaN(parsedValue) ? parsedValue : null;
        const payload: Record<string, number | null> = {
            [fieldName]: normalized,
        };

        const response = await fetch(`/api/v1/staging/${stagingId}`, {
            method: 'PATCH',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });

        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(extractApiErrorMessage(error, 'Update failed'));
        }

        const record = state.stagingRecords.find((r) => r.id === stagingId);
        if (record) {
            record[fieldName] = normalized;
        }

        const filteredRecord = state.filteredRecords.find((r) => r.id === stagingId);
        if (filteredRecord) {
            filteredRecord[fieldName] = normalized;
        }

        if (fieldName === 'article_id') {
            refreshCellCategoryTrigger(stagingId);
        }
        updateRowStatusIndicator(stagingId);
        updateStats();
    } catch (error) {
        if (fieldName === 'article_id') {
            refreshCellCategoryTrigger(stagingId);
        }
        console.error('Update field error:', error);
        const msg = error instanceof Error ? error.message : String(error);
        showNotification(`Ошибка обновления: ${msg}`, 'error');
    }
}

export function updateRowStatusIndicator(recordId: number): void {
    const state = getState();
    const record = state.stagingRecords.find((r) => r.id === recordId);
    if (!record) return;

    const row = document.getElementById(`staging-row-${recordId}`) as HTMLTableRowElement | null;
    if (!row) return;

    const statusCell = row.cells[1];
    if (statusCell && !record.matches?.length && !record.already_imported && !record.amount_error) {
        statusCell.textContent = getStatusIndicator(record);
    }

    const typeCell = row.querySelector('[data-col="type"]');
    const articleCell = row.querySelector('[data-col="article"]');
    const fcCell = row.querySelector('[data-col="fc"]');

    if (typeCell) {
        typeCell.classList.toggle('empty-field', !state.rowArticleTypes[recordId]);
    }
    if (articleCell) {
        articleCell.classList.toggle('empty-field', !record.article_id);
    }
    if (fcCell) {
        fcCell.classList.toggle('empty-field', !record.financial_center_id);
    }
}

export async function deleteStagingRecord(stagingId: number): Promise<void> {
    if (!confirm('Удалить эту запись?')) return;

    bumpRowMutationSeq(stagingId);
    try {
        const response = await fetch(`/api/v1/staging/${stagingId}`, {
            method: 'DELETE',
            credentials: 'include',
        });

        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(extractApiErrorMessage(error, 'Delete failed'));
        }

        showNotification('Запись удалена', 'success');
        await loadStagingTable();
    } catch (error) {
        console.error('Delete error:', error);
        const msg = error instanceof Error ? error.message : String(error);
        showNotification(`Ошибка удаления: ${msg}`, 'error');
    }
}

export async function deleteSelectedRecords(): Promise<void> {
    const selectedIds = getSelectedIds();
    if (selectedIds.length === 0) {
        showNotification('Выберите записи для удаления', 'error');
        return;
    }

    const confirmed = await showConfirmDialog(
        `Удалить ${selectedIds.length} выбранных записей?`,
        'Подтверждение удаления'
    );
    if (!confirmed) return;

    selectedIds.forEach((id) => bumpRowMutationSeq(id));
    try {
        const response = await fetch('/api/v1/staging/bulk-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ staging_ids: selectedIds }),
        });

        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(extractApiErrorMessage(error, 'Bulk delete failed'));
        }

        const result = (await response.json()) as { message?: string };
        showNotification(result.message || `Удалено ${selectedIds.length} записей`, 'success');
        await loadStagingTable();
    } catch (error) {
        console.error('Bulk delete error:', error);
        const msg = error instanceof Error ? error.message : String(error);
        showNotification(`Ошибка удаления: ${msg}`, 'error');
    }
}

export async function updateStagingComment(stagingId: number, comment: string): Promise<void> {
    const state = getState();
    try {
        const response = await fetch(`/api/v1/staging/${stagingId}`, {
            method: 'PATCH',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_comment: comment }),
        });

        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(extractApiErrorMessage(error, 'Update failed'));
        }

        const recordIndex = state.stagingRecords.findIndex((r) => r.id === stagingId);
        if (recordIndex >= 0) {
            state.stagingRecords[recordIndex].user_comment = comment;
        }
        const filteredIndex = state.filteredRecords.findIndex((r) => r.id === stagingId);
        if (filteredIndex >= 0) {
            state.filteredRecords[filteredIndex].user_comment = comment;
        }
    } catch (error) {
        console.error('Update comment error:', error);
        const msg = error instanceof Error ? error.message : String(error);
        showNotification(`Ошибка сохранения комментария: ${msg}`, 'error');
    }
}

export async function executeImport(): Promise<void> {
    const state = getState();
    const selectedIds = getSelectedIds().sort((a, b) => a - b);
    if (selectedIds.length === 0) {
        showNotification('Выберите записи для импорта', 'error');
        return;
    }

    const invalidStateIds = selectedIds.filter((id) => {
        const rec = state.stagingRecords.find((r) => r.id === id);
        return !rec || Boolean(rec.already_imported || rec.amount_error);
    });
    if (invalidStateIds.length > 0) {
        showNotification(
            `${invalidStateIds.length} из выбранных записей недоступны для импорта (ошибка суммы или уже импортированы)`,
            'error'
        );
        return;
    }

    const missingCategory = selectedIds.filter((id) => {
        const rec = state.stagingRecords.find((r) => r.id === id);
        return !rec?.article_id;
    });
    const missingAccount = selectedIds.filter((id) => {
        const rec = state.stagingRecords.find((r) => r.id === id);
        return !rec?.financial_center_id;
    });
    if (missingCategory.length > 0 && missingAccount.length > 0) {
        showNotification(
            `Не заполнены обязательные поля (без категории: ${missingCategory.length}, без счёта: ${missingAccount.length}) — заполните и повторите`,
            'error'
        );
        return;
    }
    if (missingCategory.length > 0) {
        showNotification(
            `${missingCategory.length} из выбранных записей без категории — задайте категорию и повторите`,
            'error'
        );
        return;
    }
    if (missingAccount.length > 0) {
        showNotification(
            `${missingAccount.length} из выбранных записей без счёта — выберите счёт и повторите`,
            'error'
        );
        return;
    }

    if (!confirm(`Импортировать ${selectedIds.length} записей в бюджет?`)) return;

    const selected = new Set(selectedIds);
    const acknowledgments: Record<number, number[]> = {};
    for (const record of state.stagingRecords) {
        if (record.matches?.length && selected.has(record.id)) {
            acknowledgments[record.id] = record.matches
                .map((match) => match.id)
                .sort((a, b) => a - b);
        }
    }

    const payload = { staging_ids: selectedIds, acknowledgments };
    const signature = JSON.stringify(payload);
    if (state.pendingConfirmation?.signature !== signature) {
        state.pendingConfirmation = { signature, id: generateConfirmationId() };
    }

    const button = document.getElementById('execute-import-btn') as HTMLButtonElement | null;
    if (button) {
        button.setAttribute('aria-busy', 'true');
        button.disabled = true;
    }

    try {
        const response = await fetch('/api/v1/staging/import', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...payload, confirmation_id: state.pendingConfirmation.id }),
        });

        if (!response.ok) {
            let errorMessage = 'Ошибка импорта';

            try {
                const contentType = response.headers.get('content-type');
                if (contentType && contentType.includes('application/json')) {
                    const errorData = (await response.json()) as {
                        detail?:
                            | string
                            | {
                                  code?: string;
                                  matches?: Record<string, RegistryMatch[]>;
                                  message?:
                                      | string
                                      | {
                                            code?: string;
                                            matches?: Record<string, RegistryMatch[]>;
                                        };
                              };
                        message?: string;
                    };

                    const rawDetail = errorData.detail;
                    const detail =
                        rawDetail && typeof rawDetail === 'object' && 'message' in rawDetail
                            ? rawDetail.message ?? rawDetail
                            : rawDetail;

                    if (
                        response.status === 409 &&
                        detail &&
                        typeof detail === 'object' &&
                        detail.code === 'source_already_imported'
                    ) {
                        await loadStagingTable();
                        showNotification(
                            'Строка выписки уже сохранена или выбрана дважды. Проверьте выбор.',
                            'warning'
                        );
                        return;
                    }

                    if (
                        response.status === 409 &&
                        detail &&
                        typeof detail === 'object' &&
                        detail.code === 'matches_changed' &&
                        detail.matches
                    ) {
                        const updatedMatches = detail.matches;
                        for (const [id, matches] of Object.entries(updatedMatches)) {
                            const record = state.stagingRecords.find(
                                (row) => row.id === Number(id)
                            );
                            if (record) record.matches = matches;
                        }
                        renderStagingTable();
                        for (const id of selectedIds) {
                            const checkbox = document.getElementById(
                                `select-${id}`
                            ) as HTMLInputElement | null;
                            if (
                                checkbox &&
                                !Object.prototype.hasOwnProperty.call(updatedMatches, String(id))
                            ) {
                                checkbox.disabled = false;
                                checkbox.checked = true;
                            }
                        }
                        updateStats();
                        showNotification(
                            'Реестр изменился. Проверьте обновлённые совпадения.',
                            'warning'
                        );
                        return;
                    }

                    console.error('Import API error:', errorData);

                    if (typeof detail === 'string') {
                        errorMessage = detail;
                    } else if (
                        detail &&
                        typeof detail === 'object' &&
                        detail.code === 'confirmation_reused'
                    ) {
                        errorMessage =
                            'Идентификатор подтверждения уже использован. Обновите таблицу.';
                    } else if (
                        detail &&
                        typeof detail === 'object' &&
                        detail.code &&
                        BANK_ROW_REASONS[detail.code]
                    ) {
                        errorMessage = BANK_ROW_REASONS[detail.code];
                    } else {
                        errorMessage = extractApiErrorMessage(errorData, errorMessage);
                    }

                    errorMessage = translateImportError(errorMessage);
                } else {
                    const text = await response.text();
                    console.error('Server returned non-JSON response:', text.substring(0, 200));
                    errorMessage = `Ошибка сервера (${response.status}). Проверьте логи backend.`;
                }
            } catch (parseError) {
                console.error('Error parsing server response:', parseError);
                errorMessage = `Ошибка связи с сервером (${response.status})`;
            }

            throw new Error(errorMessage);
        }

        const contentType = response.headers.get('content-type');
        if (!contentType || !contentType.includes('application/json')) {
            const text = await response.text();
            console.error('Server returned non-JSON success response:', text.substring(0, 200));
            throw new Error('Сервер вернул некорректный ответ. Проверьте логи backend.');
        }

        const result = (await response.json()) as { total_imported: number };
        state.pendingConfirmation = null;
        showNotification(`Успешно импортировано: ${result.total_imported} записей`, 'success');

        await loadStagingTable();
    } catch (error) {
        console.error('Import error:', error);
        const msg = error instanceof Error ? error.message : String(error);
        showNotification(msg, 'error');
    } finally {
        if (button) {
            button.removeAttribute('aria-busy');
        }
        updateStats();
    }
}

export function getSelectedIds(): number[] {
    return getState()
        .stagingRecords.filter((record) => {
            const checkbox = document.getElementById(
                `select-${record.id}`
            ) as HTMLInputElement | null;
            return Boolean(checkbox?.checked && !checkbox.disabled);
        })
        .map((record) => record.id);
}

export function restoreSelectedIds(selectedIds: readonly number[]): void {
    if (selectedIds.length === 0) return;
    const state = getState();
    for (const id of selectedIds) {
        const record = state.stagingRecords.find((r) => r.id === id);
        if (!record || record.already_imported || record.amount_error) {
            continue;
        }
        const checkbox = document.getElementById(`select-${id}`) as HTMLInputElement | null;
        if (!checkbox) continue;
        checkbox.disabled = false;
        checkbox.checked = true;
    }
    updateStats();
}

export function isReadyForImport(record: StagingRecord): boolean {
    const checkbox = document.getElementById(`select-${record.id}`) as HTMLInputElement | null;
    return Boolean(
        record.article_id &&
            record.financial_center_id &&
            !record.amount_error &&
            !record.already_imported &&
            (!record.matches?.length || checkbox?.checked)
    );
}

export function updateStats(): void {
    const state = getState();
    const total = state.stagingRecords.length;
    const filtered = state.filteredRecords.length;
    const selected = getSelectedIds().length;
    const ready = state.stagingRecords.filter(isReadyForImport).length;
    const selectable = document.querySelectorAll(
        '#staging-table tbody input[type="checkbox"]:enabled'
    ).length;

    for (const id of ['header-select-all', 'workspace-select-all', 'sidebar-select-all']) {
        const checkbox = document.getElementById(id) as HTMLInputElement | null;
        if (!checkbox) continue;
        checkbox.disabled = selectable === 0;
        checkbox.checked = selectable > 0 && selected === selectable;
        checkbox.indeterminate = selected > 0 && selected < selectable;
    }

    const selectionCountEl = document.getElementById('import-selection-count');
    if (selectionCountEl) selectionCountEl.textContent = String(selected);

    const importButton = document.getElementById('execute-import-btn') as HTMLButtonElement | null;
    if (importButton) {
        importButton.disabled = selected === 0 || importButton.hasAttribute('aria-busy');
    }

    const deleteSelectedBtn = document.getElementById(
        'delete-selected-btn'
    ) as HTMLButtonElement | null;
    if (deleteSelectedBtn) {
        deleteSelectedBtn.disabled = selected === 0;
    }

    const statTotal = document.getElementById('stat-total');
    if (statTotal) statTotal.textContent = String(total);
    const statFiltered = document.getElementById('stat-filtered');
    if (statFiltered) statFiltered.textContent = String(filtered);
    const statSelected = document.getElementById('stat-selected');
    if (statSelected) statSelected.textContent = String(selected);
    const statReady = document.getElementById('stat-ready');
    if (statReady) statReady.textContent = String(ready);

    const filteredCount = document.getElementById('filtered-count');
    if (filteredCount) filteredCount.textContent = String(filtered);
    const totalCount = document.getElementById('total-count');
    if (totalCount) totalCount.textContent = String(total);

    updateBulkPanel();
    updateSpreadsheetStatusBar();
}

export function hasActiveFilters(): boolean {
    const search =
        (document.getElementById('filter-search') as HTMLInputElement | null)?.value?.trim() || '';
    const csvCat =
        (document.getElementById('filter-csv-cat') as HTMLSelectElement | null)?.value || '';
    const amountType =
        (document.querySelector('input[name="filter-amount"]:checked') as HTMLInputElement | null)
            ?.value || '';
    const status =
        (document.getElementById('filter-status') as HTMLSelectElement | null)?.value || '';
    const emptyType =
        (document.getElementById('filter-empty-type') as HTMLInputElement | null)?.checked || false;
    const emptyArticle =
        (document.getElementById('filter-empty-article') as HTMLInputElement | null)?.checked ||
        false;
    const emptyFC =
        (document.getElementById('filter-empty-fc') as HTMLInputElement | null)?.checked || false;

    return Boolean(
        search || csvCat || amountType || status || emptyType || emptyArticle || emptyFC
    );
}

export function getRecordStatus(row: StagingRecord): 'empty' | 'partial' | 'complete' {
    const state = getState();
    const hasType = Boolean(state.rowArticleTypes[row.id]);
    const hasArticle = Boolean(row.article_id);
    const hasFC = Boolean(row.financial_center_id);

    const filled = [hasType, hasArticle, hasFC].filter(Boolean).length;

    if (filled === 0) return 'empty';
    if (filled < 3) return 'partial';
    return 'complete';
}

export function getStatusIndicator(row: StagingRecord): string {
    if (!row.article_id && !row.financial_center_id) return 'Нужны категория и счёт';
    if (!row.article_id) return 'Нужна категория';
    if (!row.financial_center_id) return 'Нужен счёт';
    return 'Готово';
}

export function applyFilters(): void {
    const state = getState();
    const search = (
        (document.getElementById('filter-search') as HTMLInputElement | null)?.value || ''
    )
        .toLowerCase()
        .trim();
    const csvCat =
        (document.getElementById('filter-csv-cat') as HTMLSelectElement | null)?.value || '';
    const amountType =
        (document.querySelector('input[name="filter-amount"]:checked') as HTMLInputElement | null)
            ?.value || '';
    const status =
        (document.getElementById('filter-status') as HTMLSelectElement | null)?.value || '';
    const emptyType =
        (document.getElementById('filter-empty-type') as HTMLInputElement | null)?.checked || false;
    const emptyArticle =
        (document.getElementById('filter-empty-article') as HTMLInputElement | null)?.checked ||
        false;
    const emptyFC =
        (document.getElementById('filter-empty-fc') as HTMLInputElement | null)?.checked || false;

    state.filteredRecords = state.stagingRecords.filter((row) => {
        if (search && !row.description?.toLowerCase().includes(search)) return false;
        if (csvCat && row.csv_metadata?.category !== csvCat) return false;

        if (amountType === 'expense') {
            const amount = parseFloat(String(row.amount_string || row.amount || 0));
            if (amount >= 0) return false;
        }
        if (amountType === 'income') {
            const amount = parseFloat(String(row.amount_string || row.amount || 0));
            if (amount < 0) return false;
        }

        if (status) {
            const rowStatus = getRecordStatus(row);
            if (rowStatus !== status) return false;
        }

        if (emptyType && state.rowArticleTypes[row.id]) return false;
        if (emptyArticle && row.article_id) return false;
        if (emptyFC && row.financial_center_id) return false;

        return true;
    });

    spreadsheetClearAllSelection();
    state.spreadsheetAnchorCell = null;
    state.spreadsheetCurrentColumn = null;

    renderStagingTable();
    updateActiveFilters();
}

export function toggleFilterPanel(): void {
    const panel = document.getElementById('enrichment-filters');
    if (!panel) return;
    const isHidden = panel.classList.toggle('hidden');
    const expanded = !isHidden;
    const toggleBtn = document.getElementById('filter-toggle');
    toggleBtn?.setAttribute('aria-expanded', String(expanded));
    toggleBtn?.classList.toggle('btn-active', expanded);
    try {
        localStorage.setItem('enrichmentFiltersExpanded', String(expanded));
    } catch {
        // Ignore storage quota errors
    }
}

export const toggleFilterSidebar = toggleFilterPanel;

export function restoreFilterPanelState(): void {
    const panel = document.getElementById('enrichment-filters');
    if (!panel) return;
    let expanded = false;
    try {
        expanded = localStorage.getItem('enrichmentFiltersExpanded') === 'true';
    } catch {
        expanded = false;
    }
    panel.classList.toggle('hidden', !expanded);
    const toggleBtn = document.getElementById('filter-toggle');
    toggleBtn?.setAttribute('aria-expanded', String(expanded));
    toggleBtn?.classList.toggle('btn-active', expanded);
}

export const restoreFilterSidebarState = restoreFilterPanelState;

export function toggleBulkPanel(): void {
    const panel = document.getElementById('bulk-panel-filtered');
    if (!panel) return;
    const isHidden = panel.classList.toggle('hidden');
    const expanded = !isHidden;
    const toggleBtn = document.getElementById('bulk-edit-toggle');
    toggleBtn?.setAttribute('aria-expanded', String(expanded));
    toggleBtn?.classList.toggle('btn-active', expanded);
    if (!expanded) {
        closeCategoryPopover(false);
    }
}

export function clearAllFilters(): void {
    const searchEl = document.getElementById('filter-search') as HTMLInputElement | null;
    if (searchEl) searchEl.value = '';
    const csvCatEl = document.getElementById('filter-csv-cat') as HTMLSelectElement | null;
    if (csvCatEl) csvCatEl.value = '';
    const amountAll = document.querySelector(
        'input[name="filter-amount"][value=""]'
    ) as HTMLInputElement | null;
    if (amountAll) amountAll.checked = true;
    const statusEl = document.getElementById('filter-status') as HTMLSelectElement | null;
    if (statusEl) statusEl.value = '';
    const emptyTypeEl = document.getElementById('filter-empty-type') as HTMLInputElement | null;
    if (emptyTypeEl) emptyTypeEl.checked = false;
    const emptyArticleEl = document.getElementById(
        'filter-empty-article'
    ) as HTMLInputElement | null;
    if (emptyArticleEl) emptyArticleEl.checked = false;
    const emptyFcEl = document.getElementById('filter-empty-fc') as HTMLInputElement | null;
    if (emptyFcEl) emptyFcEl.checked = false;

    applyFilters();
}

export function updateActiveFilters(): void {
    const container = document.getElementById('active-filters');
    const clearBtn = document.getElementById('clear-filters-btn');
    if (!container) return;
    container.replaceChildren();

    const filters: Array<{ label: string; clear: () => void }> = [];

    const searchEl = document.getElementById('filter-search') as HTMLInputElement | null;
    const search = searchEl?.value?.trim();
    if (search && searchEl) {
        filters.push({
            label: `"${search}"`,
            clear: () => {
                searchEl.value = '';
                applyFilters();
            },
        });
    }

    const csvCatEl = document.getElementById('filter-csv-cat') as HTMLSelectElement | null;
    const csvCat = csvCatEl?.value;
    if (csvCat && csvCatEl) {
        filters.push({
            label: csvCat,
            clear: () => {
                csvCatEl.value = '';
                applyFilters();
            },
        });
    }

    const amountType = (
        document.querySelector('input[name="filter-amount"]:checked') as HTMLInputElement | null
    )?.value;
    const resetAmount = (): void => {
        const allRadio = document.querySelector(
            'input[name="filter-amount"][value=""]'
        ) as HTMLInputElement | null;
        if (allRadio) allRadio.checked = true;
        applyFilters();
    };
    if (amountType === 'expense') filters.push({ label: '💸 Расходы', clear: resetAmount });
    if (amountType === 'income') filters.push({ label: '💰 Доходы', clear: resetAmount });

    const statusEl = document.getElementById('filter-status') as HTMLSelectElement | null;
    const status = statusEl?.value;
    const resetStatus = (): void => {
        if (statusEl) statusEl.value = '';
        applyFilters();
    };
    if (status === 'empty') filters.push({ label: '○ Пустые', clear: resetStatus });
    if (status === 'partial') filters.push({ label: '◐ Частичные', clear: resetStatus });
    if (status === 'complete') filters.push({ label: '● Готовые', clear: resetStatus });

    const emptyTypeEl = document.getElementById('filter-empty-type') as HTMLInputElement | null;
    if (emptyTypeEl?.checked) {
        filters.push({
            label: 'Без типа',
            clear: () => {
                emptyTypeEl.checked = false;
                applyFilters();
            },
        });
    }

    const emptyArticleEl = document.getElementById(
        'filter-empty-article'
    ) as HTMLInputElement | null;
    if (emptyArticleEl?.checked) {
        filters.push({
            label: 'Без категории',
            clear: () => {
                emptyArticleEl.checked = false;
                applyFilters();
            },
        });
    }

    const emptyFcEl = document.getElementById('filter-empty-fc') as HTMLInputElement | null;
    if (emptyFcEl?.checked) {
        filters.push({
            label: 'Без счёта',
            clear: () => {
                emptyFcEl.checked = false;
                applyFilters();
            },
        });
    }

    filters.forEach((f) => {
        const chip = document.createElement('span');
        chip.className = 'filter-chip';
        const labelSpan = document.createElement('span');
        labelSpan.textContent = f.label;
        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.setAttribute('aria-label', `Сбросить фильтр ${f.label}`);
        removeBtn.textContent = '✕';
        removeBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            f.clear();
        });
        chip.append(labelSpan, ' ', removeBtn);
        container.appendChild(chip);
    });

    const activeBar = document.getElementById('active-filters-bar');
    if (activeBar) {
        activeBar.classList.toggle('hidden', filters.length === 0);
    }

    const activeCountBadge = document.getElementById('active-filter-count');
    if (activeCountBadge) {
        activeCountBadge.textContent = String(filters.length);
        activeCountBadge.classList.toggle('hidden', filters.length === 0);
    }

    if (clearBtn) {
        clearBtn.style.display = filters.length > 0 ? 'inline-flex' : 'none';
    }
}

export function getBulkApplyScope(): BulkApplyScope {
    const scopeEl = document.getElementById('bulk-apply-scope') as HTMLSelectElement | null;
    return scopeEl?.value === 'selected' ? 'selected' : 'filtered';
}

export function updateBulkPanel(): void {
    const filteredLen = getState().filteredRecords.length;
    const selectedLen = getSelectedIds().length;
    const scope = getBulkApplyScope();

    const countEl = document.getElementById('bulk-filtered-count');
    if (countEl) {
        countEl.textContent = String(filteredLen);
    }
    const selectedCountEl = document.getElementById('bulk-selected-count');
    if (selectedCountEl) {
        selectedCountEl.textContent = String(selectedLen);
        selectedCountEl.classList.toggle('hidden', scope !== 'selected');
    }
    if (countEl) {
        countEl.classList.toggle('hidden', scope === 'selected' && Boolean(selectedCountEl));
    }
}

function createSelectOption(text: string, value: string): HTMLOptionElement {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = text;
    return opt;
}

export function populateCsvCategoryFilter(): void {
    const categories = [
        ...new Set(
            getState()
                .stagingRecords.map((r) => r.csv_metadata?.category)
                .filter((cat): cat is string => Boolean(cat))
        ),
    ].sort();

    const select = document.getElementById('filter-csv-cat') as HTMLSelectElement | null;
    if (!select) return;

    const previous = select.value;
    select.replaceChildren(
        createSelectOption('Все категории', ''),
        ...categories.map((c) => createSelectOption(c, c))
    );
    if (categories.includes(previous)) {
        select.value = previous;
    }
}

export function populateBulkFilteredSelects(): void {
    const state = getState();
    const fcSelect = document.getElementById('bulk-filtered-fc') as HTMLSelectElement | null;
    const ccSelect = document.getElementById('bulk-filtered-cc') as HTMLSelectElement | null;

    if (fcSelect) {
        fcSelect.replaceChildren(
            createSelectOption('Счёт', ''),
            ...state.financialCenters.map((fc) => createSelectOption(fc.name, String(fc.id)))
        );
    }

    if (ccSelect) {
        ccSelect.replaceChildren(
            createSelectOption('МЗ', ''),
            ...state.costCenters.map((cc) => createSelectOption(cc.name, String(cc.id)))
        );
    }
}

export async function applyBulkToFiltered(): Promise<void> {
    const state = getState();
    const scope = getBulkApplyScope();
    const ids =
        scope === 'selected'
            ? getSelectedIds()
            : state.filteredRecords.map((r) => r.id);

    if (ids.length === 0) {
        showNotification(
            scope === 'selected'
                ? 'Выберите строки чекбоксами для массового изменения'
                : 'Нет отфильтрованных записей для обновления',
            'warning'
        );
        return;
    }

    const articleType =
        (document.getElementById('bulk-filtered-type') as HTMLSelectElement | null)?.value || null;
    const articleId = getBulkFilteredArticleId();
    const fcId =
        (document.getElementById('bulk-filtered-fc') as HTMLSelectElement | null)?.value || null;
    const ccId =
        (document.getElementById('bulk-filtered-cc') as HTMLSelectElement | null)?.value || null;
    const recordType =
        (document.getElementById('bulk-filtered-record-type') as HTMLSelectElement | null)?.value ||
        null;

    if (!articleType && !articleId && !fcId && !ccId && !recordType) {
        showNotification('Выберите хотя бы одно значение для применения', 'warning');
        return;
    }

    const requestBody: Record<string, unknown> = {
        staging_ids: ids,
    };
    const updates: Partial<StagingRecord> = {};

    if (articleId || articleType) {
        ids.forEach((id) => bumpRowMutationSeq(id));
    }

    if (articleId) {
        const parsed = parseInt(String(articleId), 10);
        requestBody.article_id = parsed;
        updates.article_id = parsed;
    }
    if (fcId) {
        const parsed = parseInt(fcId, 10);
        requestBody.financial_center_id = parsed;
        updates.financial_center_id = parsed;
    }
    if (ccId) {
        const parsed = parseInt(ccId, 10);
        requestBody.cost_center_id = parsed;
        updates.cost_center_id = parsed;
    }
    if (recordType) {
        requestBody.record_type = recordType;
        updates.record_type = recordType;
    }

    if (articleType) {
        ids.forEach((id) => {
            state.rowArticleTypes[id] = articleType;
        });
    }

    if (Object.keys(updates).length > 0) {
        try {
            showNotification('Обновление записей...', 'loading');

            const response = await fetch('/api/v1/staging/bulk-update', {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(requestBody),
            });

            if (!response.ok) {
                const errorData = await response.json().catch(() => ({}));
                throw new Error(extractApiErrorMessage(errorData, 'Ошибка обновления'));
            }

            const result = (await response.json()) as { updated_count?: number };

            ids.forEach((id) => {
                const record = state.stagingRecords.find((r) => r.id === id);
                if (record) {
                    Object.assign(record, updates);
                }
                const filteredRecord = state.filteredRecords.find((r) => r.id === id);
                if (filteredRecord) {
                    Object.assign(filteredRecord, updates);
                }
            });

            showNotification(`Обновлено ${result.updated_count ?? ids.length} записей`, 'success');
        } catch (error) {
            console.error('Bulk update error:', error);
            const msg = error instanceof Error ? error.message : String(error);
            showNotification(`Ошибка: ${msg}`, 'error');
            return;
        }
    } else if (articleType) {
        showNotification(
            `Тип "${articleType === 'expense' ? 'Расход' : 'Доход'}" применён к ${ids.length} записям`,
            'success'
        );
    }

    setTimeout(() => {
        const preservedSelectedIds = getSelectedIds();
        renderStagingTable();
        restoreSelectedIds(preservedSelectedIds);
        updateStats();

        ids.forEach((id) => {
            const row = document.getElementById(`staging-row-${id}`);
            if (row) {
                row.classList.add('highlight-row');
                setTimeout(() => row.classList.remove('highlight-row'), 500);
            }
        });
    }, 10);
}

export async function deleteFilteredRecords(): Promise<void> {
    const selectedIds = getSelectedIds();

    if (selectedIds.length === 0) {
        showNotification('Не выбраны записи для удаления', 'warning');
        return;
    }

    const confirmed = await showConfirmDialog(
        `Удалить ${selectedIds.length} выбранных записей?`,
        'Подтверждение удаления'
    );
    if (!confirmed) return;

    selectedIds.forEach((id) => bumpRowMutationSeq(id));
    try {
        showNotification('Удаление записей...', 'loading');

        const response = await fetch('/api/v1/staging/bulk-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ staging_ids: selectedIds }),
        });

        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(extractApiErrorMessage(error, 'Ошибка удаления'));
        }

        const result = (await response.json()) as { message?: string };
        showNotification(result.message || `Удалено ${selectedIds.length} записей`, 'success');

        await loadStagingTable();
    } catch (error) {
        console.error('Delete selected records error:', error);
        const msg = error instanceof Error ? error.message : String(error);
        showNotification(`Ошибка: ${msg}`, 'error');
    }
}
