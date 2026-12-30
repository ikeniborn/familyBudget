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
import { openBulkCategoryPicker, updateBulkFilteredArticles } from '../categoryPicker';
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
    isImportRowAiEligible,
    loadStagingTable,
    loadStagingTableByBank,
    toggleBulkPanel,
    toggleFilterPanel,
    toggleFilterSidebar,
    toggleSelectAll,
    updateBulkPanel,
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
import { getImportRowMutationSeq } from '../state';

export function registerWindowExports(): void {
    const win = window as unknown as Record<string, unknown>;

    // Mandatory cross-bundle contracts (aiImportAssist.min.js) + local-edit guard helpers (R-07)
    win.getImportAiStagingIds = getImportAiStagingIds;
    win.loadStagingTable = loadStagingTable;
    win.loadStagingTableByBank = loadStagingTableByBank;
    win.getImportRowMutationSeq = getImportRowMutationSeq;
    win.isImportRowAiEligible = isImportRowAiEligible;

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

    // Enrichment workspace, filters & bulk actions
    win.toggleSelectAll = toggleSelectAll;
    win.executeImport = executeImport;
    win.toggleFilterPanel = toggleFilterPanel;
    win.toggleFilterSidebar = toggleFilterSidebar;
    win.toggleBulkPanel = toggleBulkPanel;
    win.updateBulkPanel = updateBulkPanel;
    win.openBulkCategoryPicker = openBulkCategoryPicker;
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
