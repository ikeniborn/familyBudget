/**
 * Bank Import Wizard & Enrichment Workspace — Entry Point (`bankImport.min.js`)
 */

import { registerWindowExports } from './adapters/windowExports';
import { loadBanks } from './bankAndUpload';
import { bindCategoryMenuGlobalListeners } from './categoryPicker';
import { restoreFilterSidebarState } from './enrichmentTable';
import { initSpreadsheetModules } from './spreadsheet';
import { loadArticles, loadCostCenters, loadFinancialCenters } from './uiHelpers';

export * from './types';
export * from './state';
export * from './uiHelpers';
export * from './categoryPicker';
export * from './spreadsheet';
export * from './enrichmentTable';
export * from './columnMapping';
export * from './bankAndUpload';
export { registerWindowExports } from './adapters/windowExports';

registerWindowExports();

export async function initBankImportPage(): Promise<void> {
    registerWindowExports();
    bindCategoryMenuGlobalListeners();
    restoreFilterSidebarState();
    initSpreadsheetModules();

    await Promise.all([
        loadBanks(),
        loadFinancialCenters(),
        loadCostCenters(),
        loadArticles(),
    ]);
}

function autoBoot(): void {
    if (!document.getElementById('step-1-bank-selection')) {
        return;
    }
    void initBankImportPage();
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoBoot);
} else {
    autoBoot();
}
