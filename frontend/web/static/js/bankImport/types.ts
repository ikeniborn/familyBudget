/**
 * Bank Import Wizard & Enrichment Workspace — Type Definitions
 */

export interface BankProvider {
    id: number;
    code?: string;
    name: string;
}

export interface RegistryMatch {
    id: number;
    fact_date: string;
    amount: string | number;
    account_name?: string | null;
}

export interface StagingCsvMetadata {
    category?: string;
    [key: string]: unknown;
}

export interface StagingRecord {
    id: number;
    bank_provider_id: number;
    file_upload_id?: number;
    source_row?: number;
    fact_date: string;
    amount_string: string;
    amount?: string | number;
    original_amount?: string | number | null;
    whole_amount?: string | number | null;
    amount_difference?: string | number | null;
    amount_error?: string | null;
    description?: string | null;
    user_comment?: string | null;
    article_id: number | null;
    financial_center_id: number | null;
    cost_center_id?: number | null;
    record_type?: 'fact' | 'plan' | string;
    csv_metadata?: StagingCsvMetadata | null;
    matches?: RegistryMatch[] | null;
    already_imported?: boolean;
}

export interface Article {
    id: number;
    name: string;
    type: 'expense' | 'income' | 'debit' | 'credit' | string;
    is_active?: boolean;
    parent_id: number | null;
}

export interface ArticleTreeNode extends Article {
    level: number;
    children: ArticleTreeNode[];
    isLeaf: boolean;
}

export interface FinancialCenter {
    id: number;
    name: string;
}

export interface CostCenter {
    id: number;
    name: string;
}

export interface ColumnMapping {
    fact_date?: string;
    amount?: string;
    description?: string;
    csv_category?: string;
    [key: string]: string | undefined;
}

export interface MappingTransformations {
    delimiter?: string | null;
    date_format?: string | null;
    number_format?: string | null;
    additional_description_columns?: string[];
}

export interface SavedMappingResponse {
    mapping_id: number;
    mapping: ColumnMapping;
    transformations?: MappingTransformations | null;
}

export interface UploadResponse {
    file_id: number;
    prior_imported_count?: number;
}

export interface AnalyzeResponse {
    headers: string[];
    sample_rows: Array<Record<string, string>>;
    total_rows: number;
    delimiter: string;
}

export interface ParseRejectedRow {
    source_row: number;
    reason: string;
}

export interface ParseResponse {
    success?: boolean;
    total_rows: number;
    total_inserted: number;
    rejected_rows?: ParseRejectedRow[];
    prior_imported_count?: number;
    message?: string;
}

export interface PendingConfirmation {
    signature: string;
    id: string;
}

export type MappingReturnTarget = 'screen1' | 'enrichment';

export type BulkApplyScope = 'filtered' | 'selected';

export type UploadSource = 'csv' | 'google-sheets';

export type NotificationType = 'info' | 'success' | 'warning' | 'error' | 'loading';

export interface SpreadsheetAnchor {
    recordId: number;
    col: string;
}

export interface SpreadsheetClipboard {
    col: string;
    value: string | number | null;
}

export interface SpreadsheetCellUpdate {
    recordId: number;
    col: string;
    value: string | number | null;
}

export interface SelectedCategoryInfo {
    id: number;
    name?: string;
    type?: string;
}

export interface ChoicesCategoryTreeOptions {
    type: string;
    showLeafOnly: boolean;
    mode: 'edit' | 'create';
    onCategoryChange?: (category: SelectedCategoryInfo | null) => void;
}

export interface ChoicesCategoryTreeInstance {
    choices?: {
        showDropdown: () => void;
    } | null;
    waitForReady?: () => Promise<void>;
    destroy: () => void;
    updateType: (newType: string) => void;
    setSelectedCategory?: (articleId: number) => Promise<void>;
    getSelectedCategory?: () => SelectedCategoryInfo | null;
    getValue?: () => number | null;
}

export type ChoicesCategoryTreeConstructor = new (
    selector: string,
    options: ChoicesCategoryTreeOptions
) => ChoicesCategoryTreeInstance;

export interface CategoryComboboxOption {
    id: number;
    name: string;
    type: string;
    parentPath: string;
    fullPath: string;
    searchText: string;
}

export interface PopoverCapableElement extends HTMLElement {
    showPopover?: () => void;
    hidePopover?: () => void;
}

export interface BankImportGlobalBridge {
    BudgetShared?: {
        ChoicesCategoryTree?: ChoicesCategoryTreeConstructor;
    };
    ChoicesCategoryTree?: ChoicesCategoryTreeConstructor;
    renderDeleteButtonDesktop?: (
        id: number,
        fnName: string,
        entityType?: string
    ) => string;
    debugLog?: (...args: unknown[]) => void;
    savedAdditionalColumns?: string[];
}
