/**
 * Bank Import Wizard & Enrichment Workspace — Inline & Bulk Category Pickers
 */

import { getGlobalBridge, getState } from './state';
import type {
    ChoicesCategoryTreeConstructor,
    PopoverCapableElement,
    StagingRecord,
} from './types';
import { showNotification } from './uiHelpers';

function resolveChoicesCategoryTree(): ChoicesCategoryTreeConstructor | null {
    const bridge = getGlobalBridge();
    return bridge.BudgetShared?.ChoicesCategoryTree ?? bridge.ChoicesCategoryTree ?? null;
}

export function positionCategoryMenu(menu: HTMLElement): void {
    const choicesRoot = menu.closest('.choices');
    if (!choicesRoot) return;

    const anchor = choicesRoot.getBoundingClientRect();
    const below = window.innerHeight - anchor.bottom;
    const above = anchor.top;
    const upwards = below < 260 && above > below;
    const width = Math.min(Math.max(anchor.width, 180), document.documentElement.clientWidth);

    menu.style.width = `${width}px`;
    menu.style.left = `${Math.max(0, Math.min(anchor.left, document.documentElement.clientWidth - width))}px`;
    menu.style.top = upwards ? 'auto' : `${anchor.bottom}px`;
    menu.style.bottom = upwards ? `${window.innerHeight - anchor.top}px` : 'auto';

    const searchInput = menu.querySelector('input') as HTMLElement | null;
    const searchHeight = searchInput?.offsetHeight || 0;
    const listbox = menu.querySelector('[role=listbox]') as HTMLElement | null;
    if (listbox) {
        const availableSpace = upwards ? above : below;
        listbox.style.maxHeight = `${Math.max(0, Math.min(260, availableSpace - searchHeight - 4))}px`;
    }
}

export function repositionOpenCategoryMenu(event: Event): void {
    const menu = document.querySelector(
        '.article-cell-picker .is-open .choices__list--dropdown'
    ) as HTMLElement | null;
    if (menu && !(event.target instanceof Node && menu.contains(event.target))) {
        positionCategoryMenu(menu);
    }
}

export function bindCategoryMenuGlobalListeners(): void {
    const state = getState();
    if (state.categoryRepositionBound) return;

    document.addEventListener('scroll', repositionOpenCategoryMenu, true);
    window.addEventListener('resize', repositionOpenCategoryMenu);
    state.categoryRepositionBound = true;
}

export async function initCellCategoryPicker(
    record: StagingRecord,
    trigger: HTMLButtonElement,
    onArticleSelected?: (recordId: number, articleId: number) => void
): Promise<void> {
    const state = getState();
    const recordId = record.id;
    const TreeCtor = resolveChoicesCategoryTree();

    if (!TreeCtor) {
        showNotification('Не удалось открыть список категорий', 'error');
        return;
    }

    const select = document.createElement('select');
    select.id = `article-select-${recordId}`;
    select.setAttribute('aria-label', 'Категория');
    trigger.before(select);
    trigger.onclick = null;

    const picker = new TreeCtor(`#article-select-${recordId}`, {
        type: state.rowArticleTypes[recordId] || 'expense',
        showLeafOnly: true,
        mode: 'edit',
        onCategoryChange: (category) => {
            if (category && onArticleSelected) {
                onArticleSelected(recordId, category.id);
            }
        },
    });

    state.cellCategoryPickers.set(recordId, picker);
    if (typeof picker.waitForReady === 'function') {
        await picker.waitForReady();
    }

    if (!select.isConnected) {
        picker.destroy();
        state.cellCategoryPickers.delete(recordId);
        return;
    }

    if (!picker.choices) {
        select.remove();
        state.cellCategoryPickers.delete(recordId);
        trigger.onclick = () => {
            void initCellCategoryPicker(record, trigger, onArticleSelected);
        };
        showNotification('Не удалось открыть список категорий', 'error');
        return;
    }

    const shouldOpen =
        document.activeElement === trigger || document.activeElement === document.body;
    trigger.remove();

    if (record.article_id && typeof picker.setSelectedCategory === 'function') {
        await picker.setSelectedCategory(record.article_id);
    }
    if (!select.isConnected) return;

    const choicesRoot = select.closest('.choices');
    const menu = choicesRoot?.querySelector(
        '.choices__list--dropdown'
    ) as PopoverCapableElement | null;

    if (menu) {
        if (typeof menu.showPopover === 'function') {
            menu.setAttribute('popover', 'manual');
        }
        select.addEventListener('showDropdown', () => {
            if (!menu.isConnected) return;
            if (typeof menu.showPopover === 'function') {
                menu.showPopover();
            }
            positionCategoryMenu(menu);
            const searchInput = menu.querySelector('input') as HTMLInputElement | null;
            searchInput?.focus({ preventScroll: true });
        });
        select.addEventListener('hideDropdown', () => {
            if (typeof menu.hidePopover === 'function') {
                menu.hidePopover();
            }
        });
    }

    if (shouldOpen) {
        picker.choices.showDropdown();
    }
}

export function updateCellCategoryType(recordId: number, newType: string): void {
    const picker = getState().cellCategoryPickers.get(recordId);
    if (picker) {
        picker.updateType(newType);
    } else {
        const trigger = document.querySelector(
            `#article-${recordId} button`
        ) as HTMLButtonElement | null;
        if (trigger) {
            trigger.textContent = 'Выберите категорию';
        }
    }
}

export function initBulkFilteredCategoryTree(forceReinit = false): void {
    const state = getState();
    if (state.bulkFilteredCategoryTree && !forceReinit) return;

    const TreeCtor = resolveChoicesCategoryTree();
    if (!TreeCtor) return;

    if (state.bulkFilteredCategoryTree) {
        try {
            state.bulkFilteredCategoryTree.destroy();
        } catch {
            // Ignore detached element cleanup errors
        }
        state.bulkFilteredCategoryTree = null;
    }

    const selectEl = document.getElementById('bulk-filtered-article') as HTMLSelectElement | null;
    if (!selectEl) return;
    selectEl.replaceChildren();

    const typeEl = document.getElementById('bulk-filtered-type') as HTMLSelectElement | null;
    const type = typeEl?.value || 'expense';

    state.bulkFilteredCategoryTree = new TreeCtor('#bulk-filtered-article', {
        type,
        showLeafOnly: true,
        mode: 'create',
        onCategoryChange: () => {
            // Selected category is read on bulk apply
        },
    });
}

export function updateBulkFilteredArticles(): void {
    const state = getState();
    const typeEl = document.getElementById('bulk-filtered-type') as HTMLSelectElement | null;
    const type = typeEl?.value;

    if (state.bulkFilteredCategoryTree && type) {
        state.bulkFilteredCategoryTree.updateType(type);
    } else if (!state.bulkFilteredCategoryTree) {
        initBulkFilteredCategoryTree();
    }
}

export function getBulkFilteredArticleId(): number | string | null {
    const state = getState();
    if (state.bulkFilteredCategoryTree) {
        if (typeof state.bulkFilteredCategoryTree.getSelectedCategory === 'function') {
            const category = state.bulkFilteredCategoryTree.getSelectedCategory();
            if (category) return category.id;
        } else if (typeof state.bulkFilteredCategoryTree.getValue === 'function') {
            const val = state.bulkFilteredCategoryTree.getValue();
            if (val !== null) return val;
        }
    }
    const selectEl = document.getElementById('bulk-filtered-article') as HTMLSelectElement | null;
    const val = selectEl?.value;
    return val && val !== '' ? val : null;
}
