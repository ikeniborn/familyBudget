/**
 * Bank Import Wizard & Enrichment Workspace — Screen 1 (Bank Selection + Direct Upload + W2 Auto-Parse)
 */

import {
    isDelimiterCompatible,
    isMappingCompatibleWithHeaders,
    loadSavedMapping,
    parseWithMapping,
    showMappingStep,
} from './columnMapping';
import { clearAllFilters, loadStagingTable } from './enrichmentTable';
import { getState, invalidateInFlightRequests, resetWorkflowState } from './state';
import type {
    AnalyzeResponse,
    BankProvider,
    StagingRecord,
    UploadResponse,
    UploadSource,
} from './types';
import {
    extractApiErrorMessage,
    priorImportNotice,
    showConfirmDialog,
    showNotification,
    updateProgressIndicator,
} from './uiHelpers';

export interface UploadWorkflowGuard {
    seq: number;
    targetBankId: number;
    signal?: AbortSignal;
}

interface NotifiedError extends Error {
    alreadyNotified?: boolean;
}

function isUploadWorkflowStale(guard?: UploadWorkflowGuard): boolean {
    if (!guard) return false;
    const state = getState();
    return (
        Boolean(guard.signal?.aborted) ||
        guard.seq !== state.uploadWorkflowSeq ||
        state.selectedBankId !== guard.targetBankId
    );
}

function setButtonLoadingState(btn: HTMLButtonElement | null, loadingText: string): void {
    if (!btn) return;
    btn.disabled = true;
    btn.replaceChildren();
    const spinner = document.createElement('span');
    spinner.className = 'loading loading-spinner';
    btn.append(spinner, loadingText);
}

function restoreUploadButton(btn: HTMLButtonElement | null, label: string, isSheets = false): void {
    if (!btn) return;
    btn.disabled = false;
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('class', 'h-5 w-5');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('stroke', 'currentColor');
    const path = document.createElementNS(svgNs, 'path');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    path.setAttribute('stroke-width', '2');
    path.setAttribute(
        'd',
        isSheets
            ? 'M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12'
            : 'M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12'
    );
    svg.appendChild(path);
    btn.replaceChildren(svg, ` ${label}`);
}

export async function loadBanks(): Promise<void> {
    try {
        const response = await fetch('/api/v1/import/banks', { credentials: 'include' });
        if (!response.ok) throw new Error('Failed to load banks');

        const banks = (await response.json()) as BankProvider[];
        const selector = document.getElementById('bank-selector') as HTMLSelectElement | null;
        if (!selector) return;

        while (selector.options.length > 1) {
            selector.remove(1);
        }

        banks.forEach((bank) => {
            const option = document.createElement('option');
            option.value = String(bank.id);
            option.textContent = bank.name;
            selector.appendChild(option);
        });
    } catch (error) {
        console.error('Error loading banks:', error);
        showNotification('Ошибка загрузки списка банков', 'error');
    }
}

export function showCreateBankModal(): void {
    const form = document.getElementById('create-bank-form') as HTMLFormElement | null;
    form?.reset();
    const modal = document.getElementById('create-bank-modal') as HTMLDialogElement | null;
    modal?.showModal();
}

export function closeCreateBankModal(): void {
    const modal = document.getElementById('create-bank-modal') as HTMLDialogElement | null;
    modal?.close();
}

export function showDeleteBankModal(): void {
    const selector = document.getElementById('bank-selector') as HTMLSelectElement | null;
    const bankId = selector?.value;
    if (!selector || !bankId) {
        showNotification('Сначала выберите банк', 'warning');
        return;
    }

    const bankName = selector.selectedOptions[0]?.text || '';
    const nameEl = document.getElementById('delete-bank-name');
    if (nameEl) nameEl.textContent = bankName;

    const modal = document.getElementById('delete-bank-modal') as HTMLDialogElement | null;
    modal?.showModal();
}

export function closeDeleteBankModal(): void {
    const modal = document.getElementById('delete-bank-modal') as HTMLDialogElement | null;
    modal?.close();
}

export async function confirmDeleteBank(): Promise<void> {
    const selector = document.getElementById('bank-selector') as HTMLSelectElement | null;
    const bankId = selector?.value;
    if (!bankId) return;

    try {
        const response = await fetch(`/api/v1/import/banks/${bankId}`, {
            method: 'DELETE',
            credentials: 'include',
        });

        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(extractApiErrorMessage(error, 'Не удалось удалить банк'));
        }

        const result = (await response.json()) as { message: string };
        closeDeleteBankModal();

        resetWorkflowState(true);
        await loadBanks();

        if (selector) selector.value = '';
        const deleteBtn = document.getElementById('delete-bank-btn');
        if (deleteBtn) deleteBtn.style.display = 'none';
        const uploadWorkspace = document.getElementById('upload-workspace');
        if (uploadWorkspace) uploadWorkspace.style.display = 'none';
        hideStagingInfo();

        const step1 = document.getElementById('step-1-bank-selection');
        const step3 = document.getElementById('step-3-mapping');
        const step4 = document.getElementById('step-4-enrichment');
        if (step1) step1.style.display = 'block';
        if (step3) step3.style.display = 'none';
        if (step4) step4.style.display = 'none';
        updateProgressIndicator(1);

        showNotification(result.message, 'success');
    } catch (error) {
        console.error('Error deleting bank:', error);
        const msg = error instanceof Error ? error.message : String(error);
        showNotification(`Ошибка: ${msg}`, 'error');
    }
}

export async function createBank(event: Event): Promise<void> {
    event.preventDefault();

    const codeInput = document.getElementById('new-bank-code') as HTMLInputElement | null;
    const nameInput = document.getElementById('new-bank-name') as HTMLInputElement | null;
    const code = codeInput?.value.trim() || '';
    const name = nameInput?.value.trim() || '';

    if (!code || !name) {
        showNotification('Заполните все поля', 'error');
        return;
    }

    try {
        const response = await fetch('/api/v1/import/banks', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code, name }),
        });

        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(extractApiErrorMessage(error, 'Не удалось создать банк'));
        }

        const newBank = (await response.json()) as BankProvider;
        showNotification(`Банк "${newBank.name}" успешно создан`, 'success');
        closeCreateBankModal();

        await loadBanks();
        const selector = document.getElementById('bank-selector') as HTMLSelectElement | null;
        if (selector) {
            selector.value = String(newBank.id);
        }
        await onBankSelected();
    } catch (error) {
        console.error('Error creating bank:', error);
        const msg = error instanceof Error ? error.message : String(error);
        showNotification(`Ошибка: ${msg}`, 'error');
    }
}

export function hideStagingInfo(): void {
    const alertEl = document.getElementById('staging-info-alert');
    const skipBtn = document.getElementById('skip-to-enrichment-btn');
    if (alertEl) alertEl.style.display = 'none';
    if (skipBtn) skipBtn.style.display = 'none';
}

export async function onBankSelected(): Promise<void> {
    const state = getState();
    const selector = document.getElementById('bank-selector') as HTMLSelectElement | null;
    const bankId = selector?.value || '';
    const deleteBtn = document.getElementById('delete-bank-btn');
    const uploadWorkspace = document.getElementById('upload-workspace');

    invalidateInFlightRequests();

    state.uploadedFileId = null;
    state.uploadedFileParsed = false;
    state.savedMappingId = null;
    state.savedTransformations = null;
    state.savedAdditionalColumns = [];
    state.csvHeaders = [];
    state.csvSampleRows = [];
    state.csvDelimiter = null;
    state.currentMapping = {};

    const recognitionEl = document.getElementById('statement-recognition');
    if (recognitionEl) recognitionEl.textContent = '';
    const reportEl = document.getElementById('bank-parse-report');
    reportEl?.replaceChildren();

    if (bankId) {
        state.selectedBankId = parseInt(bankId, 10);
        if (deleteBtn) deleteBtn.style.display = 'inline-flex';
        if (uploadWorkspace) uploadWorkspace.style.display = 'block';
        hideStagingInfo();

        await checkStagingAndUpdateUI();
    } else {
        state.selectedBankId = null;
        if (deleteBtn) deleteBtn.style.display = 'none';
        if (uploadWorkspace) uploadWorkspace.style.display = 'none';
        hideStagingInfo();
    }
}

export async function checkStagingAndUpdateUI(): Promise<void> {
    const state = getState();
    if (!state.selectedBankId) {
        hideStagingInfo();
        return;
    }

    const targetBankId = state.selectedBankId;
    const seq = ++state.bankSelectionSeq;
    if (state.bankSelectionAbort) {
        state.bankSelectionAbort.abort();
    }
    const controller = new AbortController();
    state.bankSelectionAbort = controller;

    try {
        const response = await fetch('/api/v1/staging', {
            credentials: 'include',
            signal: controller.signal,
        });

        if (seq !== state.bankSelectionSeq || state.selectedBankId !== targetBankId) {
            return;
        }

        if (!response.ok) {
            console.error('Failed to check staging');
            hideStagingInfo();
            return;
        }

        const stagingData = (await response.json()) as StagingRecord[];
        if (seq !== state.bankSelectionSeq || state.selectedBankId !== targetBankId) {
            return;
        }

        const bankStagingData = stagingData.filter((r) => r.bank_provider_id === targetBankId);

        if (bankStagingData.length > 0) {
            const infoText = document.getElementById('staging-info-text');
            const infoAlert = document.getElementById('staging-info-alert');
            const skipBtn = document.getElementById('skip-to-enrichment-btn');
            if (infoText) {
                infoText.textContent = `Для выбранного банка в staging уже есть ${bankStagingData.length} записей.`;
            }
            if (infoAlert) infoAlert.style.display = 'flex';
            if (skipBtn) skipBtn.style.display = 'inline-flex';
        } else {
            hideStagingInfo();
        }
    } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
            return;
        }
        if (seq !== state.bankSelectionSeq) return;
        console.error('Error checking staging:', error);
        hideStagingInfo();
    } finally {
        if (state.bankSelectionAbort === controller) {
            state.bankSelectionAbort = null;
        }
    }
}

export async function skipToEnrichment(): Promise<void> {
    await loadStagingTable();
}

export async function confirmAndClearStagingByBank(): Promise<boolean> {
    const state = getState();
    if (!state.selectedBankId) return true;

    const response = await fetch('/api/v1/staging', { credentials: 'include' });
    if (!response.ok) {
        throw new Error('Не удалось проверить текущий черновик staging перед разбором');
    }

    const stagingData = (await response.json()) as StagingRecord[];
    const bankStagingData = stagingData.filter(
        (r) => r.bank_provider_id === state.selectedBankId
    );
    if (bankStagingData.length === 0) {
        return true;
    }

    const confirmed = await showConfirmDialog(
        `Для выбранного банка в staging есть ${bankStagingData.length} записей. Они будут очищены перед разбором нового файла. Продолжить?`,
        'Подтверждение'
    );
    if (!confirmed) {
        return false;
    }

    await clearStagingByBank(bankStagingData.map((r) => r.id));
    return true;
}

export async function clearStagingByBank(explicitIds: number[] | null = null): Promise<void> {
    const state = getState();
    let stagingIds = explicitIds;
    if (!Array.isArray(stagingIds)) {
        const response = await fetch('/api/v1/staging', { credentials: 'include' });
        if (!response.ok) {
            throw new Error('Не удалось загрузить текущий черновик staging для очистки');
        }
        const stagingData = (await response.json()) as StagingRecord[];
        stagingIds = stagingData
            .filter((r) => r.bank_provider_id === state.selectedBankId)
            .map((r) => r.id);
    }

    if (stagingIds.length === 0) {
        return;
    }

    const deleteResponse = await fetch('/api/v1/staging/bulk-delete', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify({ staging_ids: stagingIds }),
    });

    if (!deleteResponse.ok) {
        const errorData = await deleteResponse.json().catch(() => ({}));
        throw new Error(
            extractApiErrorMessage(
                errorData,
                'Не удалось очистить предыдущий черновик staging'
            )
        );
    }
}

export function switchUploadSource(source: UploadSource): void {
    const csvDiv = document.getElementById('upload-source-csv');
    const googleSheetsDiv = document.getElementById('upload-source-google-sheets');

    if (source === 'csv') {
        if (csvDiv) csvDiv.style.display = 'block';
        if (googleSheetsDiv) googleSheetsDiv.style.display = 'none';
    } else {
        if (csvDiv) csvDiv.style.display = 'none';
        if (googleSheetsDiv) googleSheetsDiv.style.display = 'block';
    }
}

export async function analyzeFile(fileId: number, guard?: UploadWorkflowGuard): Promise<void> {
    if (isUploadWorkflowStale(guard)) {
        return;
    }

    const state = getState();
    const loadingNotification = showNotification('Анализ файла...', 'loading');
    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, 30000);

    const onParentAbort = (): void => {
        controller.abort();
    };

    if (guard?.signal) {
        if (guard.signal.aborted) {
            clearTimeout(timeoutId);
            if (loadingNotification?.isConnected) {
                loadingNotification.remove();
            }
            return;
        }
        guard.signal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
        const response = await fetch(`/api/v1/import/files/${fileId}/analyze`, {
            credentials: 'include',
            signal: controller.signal,
        });

        if (isUploadWorkflowStale(guard) || (guard && state.uploadedFileId !== fileId)) {
            if (loadingNotification?.isConnected) {
                loadingNotification.remove();
            }
            return;
        }

        if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            throw new Error(extractApiErrorMessage(errorData, 'Failed to analyze file'));
        }

        const data = (await response.json()) as AnalyzeResponse;
        if (isUploadWorkflowStale(guard) || (guard && state.uploadedFileId !== fileId)) {
            if (loadingNotification?.isConnected) {
                loadingNotification.remove();
            }
            return;
        }

        state.csvHeaders = data.headers || [];
        state.csvSampleRows = data.sample_rows || [];
        state.csvDelimiter = data.delimiter;

        if (loadingNotification?.isConnected) {
            loadingNotification.remove();
        }

        const successNotification = showNotification('Файл успешно проанализирован', 'success');
        setTimeout(() => {
            if (successNotification?.isConnected) {
                successNotification.remove();
            }
        }, 2000);
    } catch (error) {
        if (loadingNotification?.isConnected) {
            loadingNotification.remove();
        }

        if (
            !timedOut &&
            ((error instanceof Error && error.name === 'AbortError') ||
                isUploadWorkflowStale(guard))
        ) {
            const cancelledError: NotifiedError = new Error('Upload workflow cancelled');
            cancelledError.alreadyNotified = true;
            throw cancelledError;
        }

        console.error('Analyze error:', error);

        let errorMessage: string;
        if (timedOut || (error instanceof Error && error.name === 'AbortError')) {
            errorMessage =
                'Превышено время ожидания (30 сек). Попробуйте загрузить файл меньшего размера или проверьте подключение к серверу.';
        } else if (error instanceof Error && error.message.includes('Failed to fetch')) {
            errorMessage = 'Ошибка сети. Проверьте подключение к интернету.';
        } else {
            const msg = error instanceof Error ? error.message : String(error);
            errorMessage = `Ошибка анализа: ${msg}`;
        }

        showNotification(errorMessage, 'error');
        const analyzeError: NotifiedError = new Error(errorMessage);
        analyzeError.alreadyNotified = true;
        throw analyzeError;
    } finally {
        clearTimeout(timeoutId);
        guard?.signal?.removeEventListener('abort', onParentAbort);
    }
}

export async function routeAfterFileAnalysis(guard?: UploadWorkflowGuard): Promise<void> {
    if (isUploadWorkflowStale(guard)) {
        return;
    }

    const state = getState();
    const forceMappingEl = document.getElementById(
        'force-mapping-checkbox'
    ) as HTMLInputElement | null;
    const forceMapping = Boolean(forceMappingEl?.checked);

    await loadSavedMapping(state.selectedBankId);
    if (isUploadWorkflowStale(guard)) {
        return;
    }

    const hasCompatibleSavedMapping =
        Boolean(state.savedMappingId) &&
        isDelimiterCompatible(state.savedTransformations?.delimiter, state.csvDelimiter) &&
        isMappingCompatibleWithHeaders(state.currentMapping, state.csvHeaders);

    if (!forceMapping && hasCompatibleSavedMapping) {
        await parseWithMapping(guard);
        return;
    }

    if (!state.savedMappingId) {
        showNotification('Файл загружен. Настройте маппинг колонок.', 'info');
    } else if (!forceMapping) {
        showNotification(
            'Структура колонок CSV отличается от сохранённого маппинга. Проверьте сопоставление.',
            'warning'
        );
    }

    await showMappingStep('screen1', { skipLoadSavedMapping: true });
}

export async function uploadFromGoogleSheets(event: Event): Promise<void> {
    event.preventDefault();
    const state = getState();

    if (!state.selectedBankId) {
        showNotification('Выберите банк', 'error');
        return;
    }

    const urlInput = document.getElementById('google-sheets-url') as HTMLInputElement | null;
    const url = urlInput?.value.trim() || '';

    if (!url) {
        showNotification('Введите ссылку на Google Sheets', 'error');
        return;
    }

    if (!url.includes('docs.google.com/spreadsheets')) {
        showNotification('Неверный формат ссылки. Используйте ссылку на Google Sheets', 'error');
        return;
    }

    const targetBankId = state.selectedBankId;
    const seq = ++state.uploadWorkflowSeq;
    if (state.uploadWorkflowAbort) {
        state.uploadWorkflowAbort.abort();
    }
    const controller = new AbortController();
    state.uploadWorkflowAbort = controller;
    const guard: UploadWorkflowGuard = { seq, targetBankId, signal: controller.signal };

    const btn = document.getElementById('google-sheets-btn') as HTMLButtonElement | null;
    setButtonLoadingState(btn, 'Загрузка...');

    try {
        const response = await fetch('/api/v1/import/google-sheets/upload', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            credentials: 'include',
            signal: controller.signal,
            body: JSON.stringify({
                google_sheets_url: url,
                bank_provider_id: targetBankId,
            }),
        });

        if (isUploadWorkflowStale(guard)) {
            return;
        }

        if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            throw new Error(extractApiErrorMessage(errorData, 'Ошибка загрузки'));
        }

        const result = (await response.json()) as UploadResponse;
        if (isUploadWorkflowStale(guard)) {
            return;
        }

        state.uploadedFileId = result.file_id;
        state.uploadedFileParsed = false;

        const recognitionEl = document.getElementById('statement-recognition');
        if (recognitionEl) {
            recognitionEl.textContent = priorImportNotice(result);
        }

        await analyzeFile(result.file_id, guard);
        if (isUploadWorkflowStale(guard)) {
            return;
        }
        await routeAfterFileAnalysis(guard);
    } catch (error) {
        if (
            (error instanceof Error && error.name === 'AbortError') ||
            isUploadWorkflowStale(guard)
        ) {
            return;
        }
        console.error('Google Sheets upload error:', error);
        const notifiedErr = error as NotifiedError | undefined;
        if (!notifiedErr?.alreadyNotified) {
            const msg = error instanceof Error ? error.message : String(error);
            showNotification(`Ошибка: ${msg}`, 'error');
        }
    } finally {
        const supersededByActiveUpload =
            state.uploadWorkflowAbort !== null && state.uploadWorkflowAbort !== controller;
        if (state.uploadWorkflowAbort === controller) {
            state.uploadWorkflowAbort = null;
        }
        if (!supersededByActiveUpload) {
            restoreUploadButton(btn, 'Загрузить из Google Sheets', true);
        }
    }
}

export async function uploadCSV(event: Event): Promise<void> {
    event.preventDefault();
    const state = getState();

    if (!state.selectedBankId) {
        showNotification('Выберите банк', 'error');
        return;
    }

    const fileInput = document.getElementById('csv-file') as HTMLInputElement | null;
    const file = fileInput?.files?.[0];
    if (!file) {
        showNotification('Выберите файл', 'error');
        return;
    }

    const targetBankId = state.selectedBankId;
    const seq = ++state.uploadWorkflowSeq;
    if (state.uploadWorkflowAbort) {
        state.uploadWorkflowAbort.abort();
    }
    const controller = new AbortController();
    state.uploadWorkflowAbort = controller;
    const guard: UploadWorkflowGuard = { seq, targetBankId, signal: controller.signal };

    const uploadBtn = document.getElementById('upload-btn') as HTMLButtonElement | null;
    setButtonLoadingState(uploadBtn, 'Загрузка...');

    try {
        const formData = new FormData();
        formData.append('file', file);

        const uploadUrl = `/api/v1/import/upload?bank_provider_id=${targetBankId}`;
        const response = await fetch(uploadUrl, {
            method: 'POST',
            credentials: 'include',
            signal: controller.signal,
            body: formData,
        });

        if (isUploadWorkflowStale(guard)) {
            return;
        }

        if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            throw new Error(extractApiErrorMessage(errorData, 'Upload failed'));
        }

        const result = (await response.json()) as UploadResponse;
        if (isUploadWorkflowStale(guard)) {
            return;
        }

        state.uploadedFileId = result.file_id;
        state.uploadedFileParsed = false;

        const recognitionEl = document.getElementById('statement-recognition');
        if (recognitionEl) {
            recognitionEl.textContent = priorImportNotice(result);
        }

        await analyzeFile(result.file_id, guard);
        if (isUploadWorkflowStale(guard)) {
            return;
        }
        await routeAfterFileAnalysis(guard);
    } catch (error) {
        if (
            (error instanceof Error && error.name === 'AbortError') ||
            isUploadWorkflowStale(guard)
        ) {
            return;
        }
        console.error('Upload error:', error);
        const notifiedErr = error as NotifiedError | undefined;
        if (!notifiedErr?.alreadyNotified) {
            const msg = error instanceof Error ? error.message : String(error);
            showNotification(`Ошибка загрузки: ${msg}`, 'error');
        }
    } finally {
        const supersededByActiveUpload =
            state.uploadWorkflowAbort !== null && state.uploadWorkflowAbort !== controller;
        if (state.uploadWorkflowAbort === controller) {
            state.uploadWorkflowAbort = null;
        }
        if (!supersededByActiveUpload) {
            restoreUploadButton(uploadBtn, 'Загрузить и разобрать', false);
        }
    }
}

export function resetWorkflow(): void {
    resetWorkflowState(true);

    const step1 = document.getElementById('step-1-bank-selection');
    const step3 = document.getElementById('step-3-mapping');
    const step4 = document.getElementById('step-4-enrichment');
    if (step1) step1.style.display = 'block';
    if (step3) step3.style.display = 'none';
    if (step4) step4.style.display = 'none';

    const uploadWorkspace = document.getElementById('upload-workspace');
    if (uploadWorkspace) uploadWorkspace.style.display = 'none';

    const deleteBtn = document.getElementById('delete-bank-btn');
    if (deleteBtn) deleteBtn.style.display = 'none';

    updateProgressIndicator(1);

    const selector = document.getElementById('bank-selector') as HTMLSelectElement | null;
    if (selector) selector.value = '';

    const forceMappingEl = document.getElementById(
        'force-mapping-checkbox'
    ) as HTMLInputElement | null;
    if (forceMappingEl) forceMappingEl.checked = false;

    clearAllFilters();

    const uploadForm = document.getElementById('upload-form') as HTMLFormElement | null;
    uploadForm?.reset();
    const gsForm = document.getElementById(
        'upload-form-google-sheets'
    ) as HTMLFormElement | null;
    gsForm?.reset();

    const recognitionEl = document.getElementById('statement-recognition');
    if (recognitionEl) recognitionEl.textContent = '';
    const reportEl = document.getElementById('bank-parse-report');
    reportEl?.replaceChildren();

    const csvDiv = document.getElementById('upload-source-csv');
    if (csvDiv) csvDiv.style.display = 'block';
    const gsDiv = document.getElementById('upload-source-google-sheets');
    if (gsDiv) gsDiv.style.display = 'none';

    const csvRadio = document.querySelector(
        'input[name="upload-source"][value="csv"]'
    ) as HTMLInputElement | null;
    if (csvRadio) csvRadio.checked = true;

    const csvFile = document.getElementById('csv-file') as HTMLInputElement | null;
    if (csvFile) csvFile.value = '';
    const gsUrl = document.getElementById('google-sheets-url') as HTMLInputElement | null;
    if (gsUrl) gsUrl.value = '';

    const sourceSelector = document.getElementById('upload-source-selector');
    if (sourceSelector) sourceSelector.style.display = 'block';

    const tbody = document.getElementById('staging-table-body');
    tbody?.replaceChildren();

    hideStagingInfo();

    showNotification('Workflow сброшен. Начните заново.', 'info');
}
