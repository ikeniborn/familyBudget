/**
 * Bank Import Wizard & Enrichment Workspace — Window Exports Adapter
 *
 * Exposes public handlers required by Jinja2 template event attributes,
 * deleteButtonUtils.js, and aiImportAssist.min.js.
 */

import {
    closeCreateBankModal,
    closeDeleteBankModal,
    confirmDeleteBank,
    createBank,
    onBankSelected,
    resetWorkflow,
    showCreateBankModal,
    showDeleteBankModal,
    skipToEnrichment,
    switchUploadSource,
    uploadCSV,
    uploadFromGoogleSheets,
} from '../bankAndUpload';
import { updateBulkFilteredArticles } from '../categoryPicker';
import {
    backFromMapping,
    onDelimiterChange,
    openMappingOnDemand,
    parseWithMapping,
    saveAndParseMapping,
    saveMapping,
    showColumnMapping,
    showMappingStep,
} from '../columnMapping';
import {
    applyBulkToFiltered,
    applyFilters,
    clearAllFilters,
    deleteFilteredRecords,
    deleteSelectedRecords,
    deleteStagingRecord,
    executeImport,
    getImportAiStagingIds,
    loadStagingTable,
    loadStagingTableByBank,
    toggleFilterSidebar,
    toggleSelectAll,
    updateStagingComment,
    updateStagingField,
    updateStagingRecordType,
} from '../enrichmentTable';
import {
    spreadsheetClearSelection,
    spreadsheetCopy,
    spreadsheetFillDown,
    spreadsheetFillSelection,
    spreadsheetPaste,
    spreadsheetSelectColumn,
    spreadsheetSelectSimilar,
} from '../spreadsheet';

export function registerWindowExports(): void {
    const win = window as unknown as Record<string, unknown>;

    // Mandatory cross-bundle contracts (aiImportAssist.min.js)
    win.getImportAiStagingIds = getImportAiStagingIds;
    win.loadStagingTable = loadStagingTable;
    win.loadStagingTableByBank = loadStagingTableByBank;

    // Screen 1: Bank selection, modals & direct upload
    win.onBankSelected = onBankSelected;
    win.showCreateBankModal = showCreateBankModal;
    win.closeCreateBankModal = closeCreateBankModal;
    win.createBank = createBank;
    win.showDeleteBankModal = showDeleteBankModal;
    win.closeDeleteBankModal = closeDeleteBankModal;
    win.confirmDeleteBank = confirmDeleteBank;
    win.skipToEnrichment = skipToEnrichment;
    win.switchUploadSource = switchUploadSource;
    win.uploadCSV = uploadCSV;
    win.uploadFromGoogleSheets = uploadFromGoogleSheets;
    win.resetWorkflow = resetWorkflow;

    // On-demand Column Mapping panel
    win.onDelimiterChange = onDelimiterChange;
    win.saveMapping = saveMapping;
    win.parseWithMapping = parseWithMapping;
    win.saveAndParseMapping = saveAndParseMapping;
    win.openMappingOnDemand = openMappingOnDemand;
    win.backFromMapping = backFromMapping;
    win.showMappingStep = showMappingStep;
    win.showColumnMapping = showColumnMapping;

    // Enrichment table, filters & bulk actions
    win.toggleSelectAll = toggleSelectAll;
    win.executeImport = executeImport;
    win.toggleFilterSidebar = toggleFilterSidebar;
    win.applyFilters = applyFilters;
    win.clearAllFilters = clearAllFilters;
    win.updateBulkFilteredArticles = updateBulkFilteredArticles;
    win.applyBulkToFiltered = applyBulkToFiltered;
    win.deleteFilteredRecords = deleteFilteredRecords;
    win.deleteSelectedRecords = deleteSelectedRecords;
    win.deleteStagingRecord = deleteStagingRecord;
    win.updateStagingField = updateStagingField;
    win.updateStagingComment = updateStagingComment;
    win.updateStagingRecordType = updateStagingRecordType;

    // Spreadsheet actions
    win.spreadsheetFillDown = spreadsheetFillDown;
    win.spreadsheetFillSelection = spreadsheetFillSelection;
    win.spreadsheetCopy = spreadsheetCopy;
    win.spreadsheetPaste = spreadsheetPaste;
    win.spreadsheetClearSelection = spreadsheetClearSelection;
    win.spreadsheetSelectColumn = spreadsheetSelectColumn;
    win.spreadsheetSelectSimilar = spreadsheetSelectSimilar;
}
