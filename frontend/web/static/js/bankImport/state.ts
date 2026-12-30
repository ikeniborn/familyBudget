/**
 * Bank Import Wizard & Enrichment Workspace — Centralized Mutable State & Stale-Response Guards
 */

import type {
    Article,
    BankImportGlobalBridge,
    ChoicesCategoryTreeInstance,
    ColumnMapping,
    CostCenter,
    FinancialCenter,
    MappingReturnTarget,
    MappingTransformations,
    PendingConfirmation,
    SpreadsheetAnchor,
    SpreadsheetClipboard,
    StagingRecord,
} from './types';

export const COLUMN_WIDTHS_KEY = 'staging-column-widths';

export const EDITABLE_COLUMNS: readonly string[] = [
    'comment',
    'type',
    'article',
    'fc',
    'cc',
    'record_type',
];

export const READONLY_COLUMNS: readonly string[] = [
    'checkbox',
    'status',
    'date',
    'amount',
    'description',
    'csv_category',
    'csv_info1',
    'csv_info2',
    'actions',
];

export interface BankImportState {
    selectedBankId: number | null;
    uploadedFileId: number | null;
    uploadedFileParsed: boolean;
    savedMappingId: number | null;
    savedTransformations: MappingTransformations | null;
    savedAdditionalColumns: string[];
    csvHeaders: string[];
    csvSampleRows: Array<Record<string, string>>;
    csvDelimiter: string | null;
    currentMapping: ColumnMapping;
    stagingRecords: StagingRecord[];
    filteredRecords: StagingRecord[];
    pendingConfirmation: PendingConfirmation | null;
    allArticles: Article[];
    financialCenters: FinancialCenter[];
    costCenters: CostCenter[];
    rowArticleTypes: Record<number, string>;
    mappingReturnTarget: MappingReturnTarget;

    // Spreadsheet state
    spreadsheetSelectedCells: HTMLElement[];
    spreadsheetAnchorCell: SpreadsheetAnchor | null;
    spreadsheetClipboard: SpreadsheetClipboard | null;
    spreadsheetHistory: StagingRecord[][];
    spreadsheetCurrentColumn: string | null;
    spreadsheetLastActionTimeout: ReturnType<typeof setTimeout> | null;

    // Column resize state
    isResizing: boolean;
    resizeStartX: number;
    resizeStartWidth: number;
    resizeColumn: HTMLElement | null;

    // Category pickers
    cellCategoryPickers: Map<number, ChoicesCategoryTreeInstance>;
    bulkFilteredCategoryTree: ChoicesCategoryTreeInstance | null;
    closeCategoryPopoverCallback: (() => void) | null;

    // Row-level local edit tracking for AI concurrent-edit guard (R-07)
    aiSessionEpoch: number;
    rowMutationSeq: Record<number, number>;

    // Listener registration guards
    boundSelectionTbodies: WeakSet<HTMLElement>;
    boundContextMenuTbodies: WeakSet<HTMLElement>;
    boundResizeTables: WeakSet<HTMLElement>;
    documentContextMenuBound: boolean;
    documentKeyboardBound: boolean;
    documentResizeBound: boolean;
    categoryRepositionBound: boolean;

    // Monotonic sequence counters & AbortControllers for stale-response guards (R-07)
    bankSelectionSeq: number;
    bankSelectionAbort: AbortController | null;
    mappingLoadSeq: number;
    csvPreviewSeq: number;
    csvPreviewAbort: AbortController | null;
    stagingLoadSeq: number;
    stagingLoadAbort: AbortController | null;
    uploadWorkflowSeq: number;
    uploadWorkflowAbort: AbortController | null;
}

const state: BankImportState = {
    selectedBankId: null,
    uploadedFileId: null,
    uploadedFileParsed: false,
    savedMappingId: null,
    savedTransformations: null,
    savedAdditionalColumns: [],
    csvHeaders: [],
    csvSampleRows: [],
    csvDelimiter: null,
    currentMapping: {},
    stagingRecords: [],
    filteredRecords: [],
    pendingConfirmation: null,
    allArticles: [],
    financialCenters: [],
    costCenters: [],
    rowArticleTypes: {},
    mappingReturnTarget: 'screen1',

    spreadsheetSelectedCells: [],
    spreadsheetAnchorCell: null,
    spreadsheetClipboard: null,
    spreadsheetHistory: [],
    spreadsheetCurrentColumn: null,
    spreadsheetLastActionTimeout: null,

    isResizing: false,
    resizeStartX: 0,
    resizeStartWidth: 0,
    resizeColumn: null,

    cellCategoryPickers: new Map<number, ChoicesCategoryTreeInstance>(),
    bulkFilteredCategoryTree: null,
    closeCategoryPopoverCallback: null,

    aiSessionEpoch: 0,
    rowMutationSeq: {},

    boundSelectionTbodies: new WeakSet<HTMLElement>(),
    boundContextMenuTbodies: new WeakSet<HTMLElement>(),
    boundResizeTables: new WeakSet<HTMLElement>(),
    documentContextMenuBound: false,
    documentKeyboardBound: false,
    documentResizeBound: false,
    categoryRepositionBound: false,

    bankSelectionSeq: 0,
    bankSelectionAbort: null,
    mappingLoadSeq: 0,
    csvPreviewSeq: 0,
    csvPreviewAbort: null,
    stagingLoadSeq: 0,
    stagingLoadAbort: null,
    uploadWorkflowSeq: 0,
    uploadWorkflowAbort: null,
};

export function getState(): BankImportState {
    return state;
}

export function getGlobalBridge(): BankImportGlobalBridge {
    return window as unknown as BankImportGlobalBridge;
}

export function logImportDebug(...args: unknown[]): void {
    const bridge = getGlobalBridge();
    if (typeof bridge.debugLog === 'function') {
        bridge.debugLog(...args);
    }
}

/**
 * Increment all async sequence counters and abort active controllers so late
 * responses from an abandoned bank/file/workflow never overwrite live UI state.
 */
export function invalidateInFlightRequests(): void {
    state.aiSessionEpoch += 1;
    state.bankSelectionSeq += 1;
    if (state.bankSelectionAbort) {
        state.bankSelectionAbort.abort();
        state.bankSelectionAbort = null;
    }

    state.mappingLoadSeq += 1;

    state.csvPreviewSeq += 1;
    if (state.csvPreviewAbort) {
        state.csvPreviewAbort.abort();
        state.csvPreviewAbort = null;
    }

    state.stagingLoadSeq += 1;
    if (state.stagingLoadAbort) {
        state.stagingLoadAbort.abort();
        state.stagingLoadAbort = null;
    }

    state.uploadWorkflowSeq += 1;
    if (state.uploadWorkflowAbort) {
        state.uploadWorkflowAbort.abort();
        state.uploadWorkflowAbort = null;
    }
}

export function bumpRowMutationSeq(stagingId: number): void {
    const prev = state.rowMutationSeq[stagingId] ?? 0;
    state.rowMutationSeq[stagingId] = prev + 1;
}

export function getImportRowMutationSeq(stagingId: number): number {
    return state.aiSessionEpoch * 1000000 + (state.rowMutationSeq[stagingId] ?? 0);
}

export function destroyAllCategoryPickers(): void {
    if (state.closeCategoryPopoverCallback) {
        try {
            state.closeCategoryPopoverCallback();
        } catch {
            // Ignore popover close errors during teardown
        }
    }
    state.cellCategoryPickers.forEach((picker) => {
        try {
            picker.destroy();
        } catch {
            // Ignore detached picker cleanup errors
        }
    });
    state.cellCategoryPickers.clear();

    if (state.bulkFilteredCategoryTree) {
        try {
            state.bulkFilteredCategoryTree.destroy();
        } catch {
            // Ignore detached picker cleanup errors
        }
        state.bulkFilteredCategoryTree = null;
    }
}

export function resetWorkflowState(preserveReferenceData = true): void {
    invalidateInFlightRequests();
    destroyAllCategoryPickers();

    state.selectedBankId = null;
    state.uploadedFileId = null;
    state.uploadedFileParsed = false;
    state.savedMappingId = null;
    state.savedTransformations = null;
    state.savedAdditionalColumns = [];
    state.csvHeaders = [];
    state.csvSampleRows = [];
    state.csvDelimiter = null;
    state.currentMapping = {};
    state.stagingRecords = [];
    state.filteredRecords = [];
    state.pendingConfirmation = null;
    state.rowArticleTypes = {};
    state.rowMutationSeq = {};
    state.mappingReturnTarget = 'screen1';

    state.spreadsheetSelectedCells = [];
    state.spreadsheetAnchorCell = null;
    state.spreadsheetClipboard = null;
    state.spreadsheetHistory = [];
    state.spreadsheetCurrentColumn = null;
    if (state.spreadsheetLastActionTimeout) {
        clearTimeout(state.spreadsheetLastActionTimeout);
        state.spreadsheetLastActionTimeout = null;
    }

    if (!preserveReferenceData) {
        state.allArticles = [];
        state.financialCenters = [];
        state.costCenters = [];
    }
}
