/**
 * Bank Import Wizard & Enrichment Workspace — On-Demand Column Mapping & 1-Click Save+Parse
 */

import { confirmAndClearStagingByBank } from './bankAndUpload';
import type { UploadWorkflowGuard } from './bankAndUpload';
import { loadStagingTable } from './enrichmentTable';
import { getGlobalBridge, getState, logImportDebug } from './state';
import type {
    AnalyzeResponse,
    ColumnMapping,
    MappingReturnTarget,
    MappingTransformations,
    ParseResponse,
    SavedMappingResponse,
} from './types';
import {
    extractApiErrorMessage,
    renderParseReport,
    showNotification,
    updateProgressIndicator,
} from './uiHelpers';

export interface ShowMappingOptions {
    skipLoadSavedMapping?: boolean;
}

function extractDefaultMappingFrom404(payload: unknown): ColumnMapping | null {
    if (!payload || typeof payload !== 'object') return null;

    const top = payload as {
        default_mapping?: unknown;
        detail?: unknown;
    };
    const detail =
        top.detail && typeof top.detail === 'object'
            ? (top.detail as { default_mapping?: unknown; message?: unknown })
            : null;
    const nestedMessage =
        detail?.message && typeof detail.message === 'object'
            ? (detail.message as { default_mapping?: unknown })
            : null;

    const candidate =
        detail?.default_mapping ?? nestedMessage?.default_mapping ?? top.default_mapping;
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        return candidate as ColumnMapping;
    }
    return null;
}

export function normalizeDelimiterValue(delimiter: string | null | undefined): string | null {
    if (!delimiter) return null;
    return delimiter === 'tab' ? '\t' : delimiter;
}

export function isDelimiterCompatible(
    savedDelimiter: string | null | undefined,
    analyzedDelimiter: string | null | undefined
): boolean {
    const normSaved = normalizeDelimiterValue(savedDelimiter);
    const normAnalyzed = normalizeDelimiterValue(analyzedDelimiter);
    if (!normSaved || !normAnalyzed) return true;
    return normSaved === normAnalyzed;
}

export function isMappingCompatibleWithHeaders(
    mapping: ColumnMapping | null | undefined,
    headers: string[]
): boolean {
    if (!mapping || headers.length === 0) return false;
    if (!mapping.fact_date || !mapping.amount) return false;
    if (!headers.includes(mapping.fact_date) || !headers.includes(mapping.amount)) {
        return false;
    }

    const optionalKeys: Array<'description' | 'csv_category'> = ['description', 'csv_category'];
    for (const key of optionalKeys) {
        const col = mapping[key];
        if (col && !headers.includes(col)) {
            return false;
        }
    }

    return true;
}

export async function loadSavedMapping(bankId: number | null): Promise<void> {
    const state = getState();
    const seq = ++state.mappingLoadSeq;

    if (!bankId || state.selectedBankId === null) {
        state.savedMappingId = null;
        state.savedTransformations = null;
        state.currentMapping = {};
        updateApplyMappingButtonState();
        return;
    }

    try {
        const response = await fetch(`/api/v1/import/mappings/${bankId}`, {
            credentials: 'include',
        });

        if (seq !== state.mappingLoadSeq || state.selectedBankId !== bankId) {
            return;
        }

        if (response.ok) {
            const data = (await response.json()) as SavedMappingResponse;
            if (seq !== state.mappingLoadSeq || state.selectedBankId !== bankId) {
                return;
            }
            state.savedMappingId = data.mapping_id;
            state.currentMapping = data.mapping || {};
            state.savedTransformations = data.transformations || null;
            updateApplyMappingButtonState();
        } else if (response.status === 404) {
            state.savedMappingId = null;
            state.savedTransformations = null;
            state.currentMapping = {};

            try {
                const errorData: unknown = await response.json();
                const defaultMapping = extractDefaultMappingFrom404(errorData);
                if (
                    seq === state.mappingLoadSeq &&
                    state.selectedBankId === bankId &&
                    defaultMapping
                ) {
                    state.currentMapping = { ...defaultMapping };
                }
            } catch {
                // Ignore empty 404 JSON body
            }

            updateApplyMappingButtonState();
        } else {
            console.error(`Error loading mapping: ${response.status} ${response.statusText}`);
            state.savedMappingId = null;
            state.savedTransformations = null;
            state.currentMapping = {};
            updateApplyMappingButtonState();
        }
    } catch (error) {
        if (seq !== state.mappingLoadSeq) return;
        console.error('Network error loading saved mapping:', error);
        state.savedMappingId = null;
        state.savedTransformations = null;
        state.currentMapping = {};
        updateApplyMappingButtonState();
    }
}

function deriveHeadersFromSavedMapping(): string[] {
    const state = getState();
    const seen = new Set<string>();
    const addCol = (col: string | undefined): void => {
        if (col && col.trim()) {
            seen.add(col);
        }
    };

    Object.values(state.currentMapping).forEach(addCol);
    (state.savedTransformations?.additional_description_columns || []).forEach(addCol);
    return Array.from(seen);
}

export async function showMappingStep(
    returnTarget: MappingReturnTarget | boolean = 'screen1',
    options?: ShowMappingOptions
): Promise<void> {
    const state = getState();
    const normalizedTarget: MappingReturnTarget =
        returnTarget === 'enrichment' ? 'enrichment' : 'screen1';
    state.mappingReturnTarget = normalizedTarget;

    if (!options?.skipLoadSavedMapping) {
        await loadSavedMapping(state.selectedBankId);
        if (!state.selectedBankId) {
            return;
        }
    }

    const step1 = document.getElementById('step-1-bank-selection');
    const step3 = document.getElementById('step-3-mapping');
    const step4 = document.getElementById('step-4-enrichment');
    if (step1) step1.style.display = 'none';
    if (step4) step4.style.display = 'none';
    if (step3) step3.style.display = 'block';
    updateProgressIndicator(3);

    const delimiterSelect = document.getElementById(
        'mapping-delimiter'
    ) as HTMLSelectElement | null;
    const dateFormatSelect = document.getElementById(
        'mapping-date-format'
    ) as HTMLSelectElement | null;
    const numberFormatSelect = document.getElementById(
        'mapping-number-format'
    ) as HTMLSelectElement | null;

    const hasUnparsedUpload = Boolean(state.uploadedFileId && !state.uploadedFileParsed);

    if (delimiterSelect) {
        const savedDelimiter = state.savedTransformations?.delimiter;
        const useSavedDelimiter =
            Boolean(savedDelimiter) &&
            (!hasUnparsedUpload || isDelimiterCompatible(savedDelimiter, state.csvDelimiter));
        if (useSavedDelimiter && savedDelimiter) {
            delimiterSelect.value = savedDelimiter === '\t' ? 'tab' : savedDelimiter;
        } else {
            delimiterSelect.value = 'auto';
        }
    }

    if (dateFormatSelect) {
        dateFormatSelect.value = state.savedTransformations?.date_format || '';
    }

    if (numberFormatSelect) {
        numberFormatSelect.value = state.savedTransformations?.number_format || '';
    }

    const savedCols = state.savedTransformations?.additional_description_columns
        ? [...state.savedTransformations.additional_description_columns]
        : [];
    state.savedAdditionalColumns = savedCols;
    getGlobalBridge().savedAdditionalColumns = [...savedCols];
    if (savedCols.length > 0) {
        logImportDebug('[MAPPING] Will restore additional_description_columns:', savedCols);
    }

    const saveMappingBtn = document.getElementById('save-mapping-btn') as HTMLButtonElement | null;
    if (saveMappingBtn) {
        saveMappingBtn.style.display = 'inline-flex';
        saveMappingBtn.textContent = hasUnparsedUpload
            ? 'Сохранить и разобрать'
            : 'Сохранить маппинг';
    }

    if (hasUnparsedUpload) {
        await loadCsvPreview();
        if (!state.selectedBankId) {
            return;
        }
    } else if (state.csvHeaders.length > 0) {
        renderCsvPreview();
        const statusEl = document.getElementById('delimiter-preview-status');
        if (statusEl) {
            statusEl.textContent = `Предпросмотр сохранён в памяти (${state.csvHeaders.length} колонок)`;
        }
    } else {
        state.csvHeaders = deriveHeadersFromSavedMapping();
        state.csvSampleRows = [];
        renderCsvPreview();
        const statusEl = document.getElementById('delimiter-preview-status');
        if (statusEl) {
            statusEl.textContent =
                'Предпросмотр CSV будет доступен при загрузке нового файла; изменения применятся к следующей загрузке.';
        }
    }

    renderMappingTable();
    updateApplyMappingButtonState();
}

export async function openMappingOnDemand(
    returnTarget: MappingReturnTarget = 'enrichment'
): Promise<void> {
    await showMappingStep(returnTarget);
}

export function backFromMapping(): void {
    const state = getState();
    const step1 = document.getElementById('step-1-bank-selection');
    const step3 = document.getElementById('step-3-mapping');
    const step4 = document.getElementById('step-4-enrichment');

    if (step3) step3.style.display = 'none';

    if (state.mappingReturnTarget === 'enrichment') {
        if (step4) step4.style.display = 'block';
        updateProgressIndicator(4);
    } else {
        if (step1) step1.style.display = 'block';
        const uploadWorkspace = document.getElementById('upload-workspace');
        if (uploadWorkspace && state.selectedBankId) {
            uploadWorkspace.style.display = 'block';
        }
        updateProgressIndicator(1);
    }
}

export async function onDelimiterChange(): Promise<void> {
    const state = getState();
    if (state.uploadedFileId && !state.uploadedFileParsed) {
        const previousHeaders = state.csvHeaders;
        (['fact_date', 'amount', 'description', 'csv_category'] as const).forEach((key) => {
            const select = document.getElementById(`mapping-${key}`) as HTMLSelectElement | null;
            if (!select) return;
            if (select.value) {
                state.currentMapping[key] = select.value;
            } else {
                const prevMapped = state.currentMapping[key];
                if (prevMapped && previousHeaders.includes(prevMapped)) {
                    state.currentMapping[key] = '';
                }
            }
        });
        await loadCsvPreview();
        renderMappingTable();
    }
}

export async function loadCsvPreview(): Promise<void> {
    const state = getState();
    if (!state.uploadedFileId) return;

    const targetFileId = state.uploadedFileId;
    const seq = ++state.csvPreviewSeq;
    if (state.csvPreviewAbort) {
        state.csvPreviewAbort.abort();
    }
    const controller = new AbortController();
    state.csvPreviewAbort = controller;

    const delimiterSelect = document.getElementById(
        'mapping-delimiter'
    ) as HTMLSelectElement | null;
    const delimiter = delimiterSelect?.value || 'auto';
    const statusEl = document.getElementById('delimiter-preview-status');

    if (statusEl) {
        statusEl.replaceChildren();
        const spinner = document.createElement('span');
        spinner.className = 'loading loading-spinner loading-sm';
        statusEl.append(spinner, ' Загрузка...');
    }

    try {
        if (delimiter === 'auto') {
            const response = await fetch(`/api/v1/import/files/${targetFileId}/analyze`, {
                credentials: 'include',
                signal: controller.signal,
            });

            if (seq !== state.csvPreviewSeq || state.uploadedFileId !== targetFileId) {
                return;
            }

            if (!response.ok) {
                const error = await response.json().catch(() => ({}));
                throw new Error(extractApiErrorMessage(error, 'Analysis failed'));
            }

            const data = (await response.json()) as AnalyzeResponse;
            if (seq !== state.csvPreviewSeq || state.uploadedFileId !== targetFileId) {
                return;
            }

            state.csvHeaders = data.headers || [];
            state.csvSampleRows = data.sample_rows || [];
            state.csvDelimiter = data.delimiter;

            const delimiterLabel =
                data.delimiter === ';'
                    ? 'точка с запятой (;)'
                    : data.delimiter === ','
                      ? 'запятая (,)'
                      : data.delimiter === '\t'
                        ? 'табуляция (Tab)'
                        : data.delimiter === '|'
                          ? 'вертикальная черта (|)'
                          : data.delimiter === ':'
                            ? 'двоеточие (:)'
                            : data.delimiter === ' '
                              ? 'пробел ( )'
                              : data.delimiter;

            renderCsvPreview();
            if (statusEl) {
                statusEl.replaceChildren();
                const successSpan = document.createElement('span');
                successSpan.className = 'text-success';
                successSpan.textContent = '✓';
                statusEl.append(
                    successSpan,
                    ` ${state.csvHeaders.length} колонок, ${data.total_rows} строк (разделитель: ${delimiterLabel})`
                );
            }
        } else {
            const response = await fetch(
                `/api/v1/import/files/${targetFileId}/preview?delimiter=${encodeURIComponent(delimiter)}`,
                {
                    credentials: 'include',
                    signal: controller.signal,
                }
            );

            if (seq !== state.csvPreviewSeq || state.uploadedFileId !== targetFileId) {
                return;
            }

            if (!response.ok) {
                const error = await response.json().catch(() => ({}));
                throw new Error(extractApiErrorMessage(error, 'Preview failed'));
            }

            const data = (await response.json()) as AnalyzeResponse;
            if (seq !== state.csvPreviewSeq || state.uploadedFileId !== targetFileId) {
                return;
            }

            state.csvHeaders = data.headers || [];
            state.csvSampleRows = data.sample_rows || [];
            state.csvDelimiter = delimiter === 'tab' ? '\t' : delimiter;

            renderCsvPreview();
            if (statusEl) {
                statusEl.replaceChildren();
                const successSpan = document.createElement('span');
                successSpan.className = 'text-success';
                successSpan.textContent = '✓';
                statusEl.append(
                    successSpan,
                    ` ${state.csvHeaders.length} колонок, ${data.total_rows} строк`
                );
            }
        }
    } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
            return;
        }
        if (seq !== state.csvPreviewSeq) return;
        console.error('Preview error:', error);
        if (statusEl) {
            statusEl.replaceChildren();
            const errorSpan = document.createElement('span');
            errorSpan.className = 'text-error';
            const msg = error instanceof Error ? error.message : String(error);
            errorSpan.textContent = `✗ Ошибка: ${msg}`;
            statusEl.appendChild(errorSpan);
        }
    } finally {
        if (state.csvPreviewAbort === controller) {
            state.csvPreviewAbort = null;
        }
    }
}

export function renderCsvPreview(): void {
    const state = getState();
    const thead = document.getElementById('csv-preview-thead');
    const tbody = document.getElementById('csv-preview-tbody');
    if (!thead || !tbody) return;

    thead.replaceChildren();
    tbody.replaceChildren();

    if (!state.csvHeaders || state.csvHeaders.length === 0) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.setAttribute('colspan', '10');
        td.className = 'text-center text-base-content/50';
        td.textContent = 'Нет данных для отображения';
        tr.appendChild(td);
        tbody.appendChild(tr);
        return;
    }

    const headerRow = document.createElement('tr');
    state.csvHeaders.forEach((header) => {
        const th = document.createElement('th');
        th.textContent = header;
        th.className = 'text-xs';
        headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);

    state.csvSampleRows.forEach((row) => {
        const tr = document.createElement('tr');
        state.csvHeaders.forEach((header) => {
            const td = document.createElement('td');
            const val = row[header] || '';
            td.textContent = val;
            td.className = 'text-xs max-w-[200px] truncate';
            td.title = val;
            tr.appendChild(td);
        });
        tbody.appendChild(tr);
    });
}

export function updateSampleData(
    _fieldKey: string,
    csvColumn: string,
    exampleCell: HTMLElement
): void {
    const state = getState();
    if (state.csvSampleRows.length > 0 && csvColumn) {
        exampleCell.textContent = state.csvSampleRows[0][csvColumn] || '';
    } else {
        exampleCell.textContent = '';
    }
}

export function updateAdditionalColumnsOptions(): void {
    const state = getState();
    const container = document.getElementById('additional-description-columns');
    if (!container) return;

    const mappedColumns = new Set<string>();
    ['fact_date', 'amount', 'description', 'csv_category'].forEach((key) => {
        const select = document.getElementById(`mapping-${key}`) as HTMLSelectElement | null;
        if (select && select.value) {
            mappedColumns.add(select.value);
        }
    });

    const bridge = getGlobalBridge();
    let selectionToRestore: string[] = [];
    if (state.savedAdditionalColumns.length > 0) {
        selectionToRestore = [...state.savedAdditionalColumns];
        state.savedAdditionalColumns = [];
        bridge.savedAdditionalColumns = [];
        logImportDebug('[MAPPING] Restoring saved additional columns:', selectionToRestore);
    } else if (bridge.savedAdditionalColumns && bridge.savedAdditionalColumns.length > 0) {
        selectionToRestore = [...bridge.savedAdditionalColumns];
        bridge.savedAdditionalColumns = [];
    } else {
        const checkboxes = container.querySelectorAll('input[type="checkbox"]:checked');
        selectionToRestore = Array.from(checkboxes).map((cb) => (cb as HTMLInputElement).value);
    }

    container.replaceChildren();

    let availableCount = 0;
    state.csvHeaders.forEach((header) => {
        if (mappedColumns.has(header)) return;
        availableCount += 1;

        const label = document.createElement('label');
        label.className = 'flex items-center gap-2 p-1 hover:bg-base-200 rounded cursor-pointer';

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'checkbox checkbox-xs checkbox-primary';
        checkbox.value = header;
        checkbox.id = `additional-col-${header.replace(/\s/g, '_')}`;
        if (selectionToRestore.includes(header)) {
            checkbox.checked = true;
        }

        const labelText = document.createElement('span');
        labelText.className = 'text-sm';
        labelText.textContent = header;

        label.appendChild(checkbox);
        label.appendChild(labelText);
        container.appendChild(label);
    });

    if (availableCount === 0) {
        const emptyMsg = document.createElement('div');
        emptyMsg.className = 'text-sm text-base-content/50 text-center py-2';
        emptyMsg.textContent = 'Все колонки уже замаппированы';
        container.appendChild(emptyMsg);
    }

    logImportDebug('[MAPPING] Updated additional columns:', {
        total: state.csvHeaders.length,
        mapped: mappedColumns.size,
        available: availableCount,
        selected: selectionToRestore.length,
    });
}

export function renderMappingTable(): void {
    const state = getState();
    const tableBody = document.getElementById('mapping-table-body');
    if (!tableBody) return;
    tableBody.replaceChildren();

    const budgetFields: Array<{
        key: string;
        label: string;
        required: boolean;
        hasAdditionalColumns?: boolean;
    }> = [
        { key: 'fact_date', label: 'Дата операции', required: true },
        { key: 'amount', label: 'Сумма', required: true },
        { key: 'description', label: 'Описание', required: false, hasAdditionalColumns: true },
        { key: 'csv_category', label: 'Категория (metadata)', required: false },
    ];

    logImportDebug('[MAPPING] Budget fields initialized:', budgetFields.length);

    budgetFields.forEach((field) => {
        const row = document.createElement('tr');

        const labelCell = document.createElement('td');
        labelCell.textContent = field.label + (field.required ? ' *' : '');
        labelCell.className = field.required ? 'font-bold' : '';

        const selectCell = document.createElement('td');
        const select = document.createElement('select');
        select.id = `mapping-${field.key}`;
        select.className = 'select select-bordered select-sm w-full';
        select.style.height = '3rem';
        select.style.minHeight = '3rem';

        const emptyOption = document.createElement('option');
        emptyOption.value = '';
        emptyOption.textContent = '-- Не сопоставлено --';
        select.appendChild(emptyOption);

        const currentVal = state.currentMapping[field.key];
        const matchedHeader =
            currentVal && state.csvHeaders.includes(currentVal) ? currentVal : '';

        state.csvHeaders.forEach((header) => {
            const option = document.createElement('option');
            option.value = header;
            option.textContent = header;
            if (matchedHeader === header) {
                option.selected = true;
            }
            select.appendChild(option);
        });

        const exampleCell = document.createElement('td');
        exampleCell.id = `example-${field.key}`;
        exampleCell.className = 'text-sm text-base-content/70';

        select.onchange = () => {
            updateSampleData(field.key, select.value, exampleCell);
            updateAdditionalColumnsOptions();
        };

        selectCell.appendChild(select);

        if (field.hasAdditionalColumns) {
            const additionalDiv = document.createElement('div');
            additionalDiv.className = 'mt-2';

            const additionalLabel = document.createElement('label');
            additionalLabel.className = 'label label-text text-xs font-semibold';
            additionalLabel.textContent = '+ Дополнительные колонки для описания:';
            additionalDiv.appendChild(additionalLabel);

            const checkboxContainer = document.createElement('div');
            checkboxContainer.id = 'additional-description-columns';
            checkboxContainer.className = 'border border-base-300 rounded-lg p-2 bg-base-100';
            checkboxContainer.style.maxHeight = '12rem';
            checkboxContainer.style.overflowY = 'auto';
            additionalDiv.appendChild(checkboxContainer);

            const hint = document.createElement('div');
            hint.className = 'text-xs text-base-content/70 mt-1';
            const hintSpan = document.createElement('span');
            hintSpan.className = 'opacity-70';
            hintSpan.textContent = 'Отметьте колонки, которые нужно добавить в описание';
            hint.appendChild(hintSpan);
            additionalDiv.appendChild(hint);

            selectCell.appendChild(additionalDiv);
        }

        if (
            state.csvSampleRows.length > 0 &&
            matchedHeader &&
            state.csvSampleRows[0][matchedHeader]
        ) {
            exampleCell.textContent = state.csvSampleRows[0][matchedHeader];
        }

        row.appendChild(labelCell);
        row.appendChild(selectCell);
        row.appendChild(exampleCell);
        tableBody.appendChild(row);
    });

    // Populate additional description checkboxes synchronously now that all selects are mounted
    updateAdditionalColumnsOptions();
}

export function showColumnMapping(): void {
    void showMappingStep('screen1');
}

export function updateApplyMappingButtonState(): void {
    const applyBtn = document.getElementById('apply-mapping-btn');
    if (applyBtn) {
        applyBtn.style.display = getState().savedMappingId ? 'inline-flex' : 'none';
    }
}

export async function saveMapping(): Promise<boolean> {
    const state = getState();
    try {
        const factDateEl = document.getElementById('mapping-fact_date') as HTMLSelectElement | null;
        const amountEl = document.getElementById('mapping-amount') as HTMLSelectElement | null;
        const descEl = document.getElementById('mapping-description') as HTMLSelectElement | null;
        const csvCatEl = document.getElementById(
            'mapping-csv_category'
        ) as HTMLSelectElement | null;

        const mapping: ColumnMapping = {
            fact_date: factDateEl?.value || '',
            amount: amountEl?.value || '',
            description: descEl?.value || '',
            csv_category: csvCatEl?.value || '',
        };

        logImportDebug('[MAPPING] Collected mapping:', mapping);

        if (!mapping.fact_date || !mapping.amount) {
            showNotification('Обязательные поля: Дата операции и Сумма', 'error');
            return false;
        }

        let delimiterValue =
            (document.getElementById('mapping-delimiter') as HTMLSelectElement | null)?.value ||
            'auto';
        const dateFormatValue =
            (document.getElementById('mapping-date-format') as HTMLSelectElement | null)?.value ||
            '';
        const numberFormatValue =
            (document.getElementById('mapping-number-format') as HTMLSelectElement | null)?.value ||
            '';

        const additionalColumnsContainer = document.getElementById(
            'additional-description-columns'
        );
        const additionalColumns = additionalColumnsContainer
            ? Array.from(
                  additionalColumnsContainer.querySelectorAll('input[type="checkbox"]:checked')
              ).map((cb) => (cb as HTMLInputElement).value)
            : [];

        if (delimiterValue === 'auto') {
            delimiterValue = state.csvDelimiter || ';';
        }

        const transformations: MappingTransformations = {
            delimiter: delimiterValue,
            date_format: dateFormatValue || null,
            number_format: numberFormatValue || null,
            additional_description_columns: additionalColumns,
        };

        logImportDebug('[MAPPING] Transformations:', transformations);

        const response = await fetch('/api/v1/import/mappings', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                bank_provider_id: state.selectedBankId,
                mapping,
                transformations,
            }),
        });

        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(extractApiErrorMessage(error, 'Failed to save mapping'));
        }

        const result = (await response.json()) as SavedMappingResponse;
        state.savedMappingId = result.mapping_id;
        state.currentMapping = result.mapping || mapping;
        state.savedTransformations = result.transformations || transformations;
        state.savedAdditionalColumns = [...additionalColumns];

        updateApplyMappingButtonState();
        renderMappingTable();

        showNotification('Маппинг сохранён.', 'success');
        return true;
    } catch (error) {
        console.error('Save mapping error:', error);
        const msg = error instanceof Error ? error.message : String(error);
        showNotification(`Ошибка сохранения: ${msg}`, 'error');
        return false;
    }
}

export async function parseWithMapping(guard?: UploadWorkflowGuard): Promise<boolean> {
    const state = getState();
    if (!state.uploadedFileId) {
        showNotification('Сначала загрузите файл', 'error');
        return false;
    }

    const targetBankId = guard?.targetBankId ?? state.selectedBankId;
    const targetFileId = state.uploadedFileId;
    const isStale = (): boolean =>
        Boolean(guard?.signal?.aborted) ||
        (guard !== undefined && guard.seq !== state.uploadWorkflowSeq) ||
        state.selectedBankId !== targetBankId ||
        state.uploadedFileId !== targetFileId;

    if (isStale()) {
        return false;
    }

    if (!state.savedMappingId) {
        const saved = await saveMapping();
        if (!saved || !state.savedMappingId || isStale()) {
            return false;
        }
    }

    try {
        const cleared = await confirmAndClearStagingByBank();
        if (!cleared || isStale()) {
            return false;
        }

        const response = await fetch(`/api/v1/import/files/${targetFileId}/parse`, {
            method: 'POST',
            credentials: 'include',
            signal: guard?.signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mapping_id: state.savedMappingId }),
        });

        if (isStale()) {
            return false;
        }

        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(extractApiErrorMessage(error, 'Parse failed'));
        }

        const result = (await response.json()) as ParseResponse;
        if (isStale()) {
            return false;
        }

        state.uploadedFileParsed = true;
        renderParseReport(result);
        showNotification(`Успешно разобрано ${result.total_inserted} записей`, 'success');

        await loadStagingTable();
        return true;
    } catch (error) {
        if ((error instanceof Error && error.name === 'AbortError') || isStale()) {
            return false;
        }
        console.error('Parse error:', error);
        const msg = error instanceof Error ? error.message : String(error);
        showNotification(`Ошибка парсинга: ${msg}`, 'error');
        return false;
    }
}

export async function saveAndParseMapping(): Promise<void> {
    const state = getState();
    const saved = await saveMapping();
    if (!saved) return;

    if (state.uploadedFileId && !state.uploadedFileParsed) {
        await parseWithMapping();
    } else {
        showNotification('Маппинг сохранён для следующих загрузок.', 'success');
        backFromMapping();
    }
}
