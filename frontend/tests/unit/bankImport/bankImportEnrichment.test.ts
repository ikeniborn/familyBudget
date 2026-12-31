/* global KeyboardEvent */
/**
 * Unit tests for Bank Import L2 Enrichment Workspace & C2 Shared Local Combobox (`bankImport/`).
 *
 * Covers:
 * 1. C2 `buildCategoryOptions`, `filterCategoryOptions`, `resolveArticleDisplay` (leaf-only filtering,
 *    inactive child exclusion, cyclic `parent_id` guard, multi-token parent+leaf search).
 * 2. C2 interactive cell combobox: single shared `#bank-import-category-popover`, keyboard navigation
 *    (`ArrowDown`/`ArrowUp`/`Enter`/`Escape`/`Tab`), and explicit clear (`PATCH { article_id: null }`).
 * 3. `R-08` Safari 14+ fixed-position viewport-clamped fallback (`showPopover` undefined + upward flip)
 *    and native Popover API branch (`popover="manual"`, `showPopover()` / `hidePopover()`).
 * 4. L2 workspace controls: filter/bulk panel toggles, active filter chips while collapsed,
 *    `#bulk-apply-scope` (`filtered` vs `selected`), and `#workspace-select-all` synchronization.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { server } from '../../setup/msw';
import {
    applyBulkToFiltered,
    applyFilters,
    applySpreadsheetUpdates,
    buildCategoryOptions,
    clearAllFilters,
    closeCategoryPopover,
    filterCategoryOptions,
    getState,
    initBankImportPage,
    loadStagingTable,
    openBulkCategoryPicker,
    positionCategoryPopover,
    resetWorkflowState,
    resolveArticleDisplay,
    restoreFilterPanelState,
    toggleBulkPanel,
    toggleFilterPanel,
    toggleSelectAll,
    updateBulkPanel,
} from '@web/bankImport';
import type { Article, PopoverCapableElement, StagingRecord } from '@web/bankImport';

function buildEnrichmentDomFixture(): string {
    return `
        <div class="steps">
            <div class="step step-primary" id="progress-step-1">Банк и загрузка</div>
            <div class="step" id="progress-step-3">Маппинг колонок</div>
            <div class="step" id="progress-step-4">Обогащение</div>
        </div>
        <div id="step-1-bank-selection" style="display: block;">
            <select id="bank-selector"><option value="">-- Выберите банк --</option></select>
        </div>
        <div id="step-3-mapping" style="display: none;"></div>
        <div id="step-4-enrichment" style="display: none;">
            <div id="stat-total">0</div>
            <div id="stat-filtered">0</div>
            <div id="stat-selected">0</div>
            <div id="stat-ready">0</div>

            <div id="enrichment-toolbar" class="enrichment-toolbar" role="toolbar">
                <button type="button" id="filter-toggle" aria-controls="enrichment-filters" aria-expanded="false">
                    <span>Фильтры</span>
                    <span id="active-filter-count" class="hidden">0</span>
                </button>
                <button type="button" id="bulk-edit-toggle" aria-controls="bulk-panel-filtered" aria-expanded="false">
                    ⚡ Массовое изменение
                </button>
                <span>Найдено: <strong id="filtered-count">0</strong> из <span id="total-count">0</span></span>
                <div id="active-filters-bar" class="active-filters-bar hidden">
                    <div id="active-filters"></div>
                    <button type="button" id="clear-filters-btn" style="display: none;">✕ Сбросить фильтры</button>
                </div>
            </div>

            <div id="enrichment-filters" class="enrichment-filters-panel hidden">
                <input type="text" id="filter-search" />
                <select id="filter-csv-cat"><option value="">Все категории</option></select>
                <select id="filter-status">
                    <option value="">Все статусы</option>
                    <option value="empty">○ Не заполнено</option>
                    <option value="partial">◐ Частично</option>
                    <option value="complete">● Готово</option>
                </select>
                <input type="radio" name="filter-amount" value="" checked />
                <input type="radio" name="filter-amount" value="expense" />
                <input type="radio" name="filter-amount" value="income" />
                <input type="checkbox" id="filter-empty-type" />
                <input type="checkbox" id="filter-empty-article" />
                <input type="checkbox" id="filter-empty-fc" />
            </div>

            <div id="bulk-panel-filtered" class="bulk-panel-filtered hidden">
                <select id="bulk-apply-scope">
                    <option value="filtered" selected>отфильтрованным</option>
                    <option value="selected">выбранным строкам</option>
                </select>
                <span id="bulk-filtered-count">0</span>
                <span id="bulk-selected-count" class="hidden">0</span>
                <select id="bulk-filtered-type">
                    <option value="">Тип</option>
                    <option value="expense">💸 Расход</option>
                    <option value="income">💰 Доход</option>
                </select>
                <input type="hidden" id="bulk-filtered-article" value="" />
                <button type="button" id="bulk-filtered-article-trigger" class="category-picker-trigger" aria-haspopup="listbox" aria-expanded="false">Категория</button>
                <select id="bulk-filtered-fc"><option value="">Счёт</option></select>
                <select id="bulk-filtered-cc"><option value="">МЗ</option></select>
                <select id="bulk-filtered-record-type">
                    <option value="">Тип записи</option>
                    <option value="fact">Факт</option>
                    <option value="plan">План</option>
                </select>
                <button type="button" id="bulk-apply-btn">Применить</button>
            </div>

            <div id="staging-table-scroll" class="staging-table-scroll">
                <table id="staging-table">
                    <thead>
                        <tr>
                            <th data-col="checkbox"><input type="checkbox" id="header-select-all" /></th>
                            <th data-col="status">Проверка</th>
                            <th data-col="date">Дата</th>
                            <th data-col="amount">Сумма, ₽</th>
                            <th data-col="description">Описание</th>
                            <th data-col="csv_category">Категория (CSV)</th>
                            <th data-col="comment">Комментарий</th>
                            <th data-col="type">Тип</th>
                            <th data-col="article">Категория</th>
                            <th data-col="fc">Счет</th>
                            <th data-col="cc">МЗ</th>
                            <th data-col="record_type">Тип записи</th>
                            <th data-col="actions">Действия</th>
                        </tr>
                    </thead>
                    <tbody id="staging-table-body"></tbody>
                </table>
            </div>

            <div id="enrichment-action-bar" class="enrichment-action-bar">
                <label>
                    <input type="checkbox" id="workspace-select-all" />
                    <span>Выбрать все видимые</span>
                </label>
                <div id="spreadsheet-status-bar">
                    <span id="status-selected-cells">0 ячеек</span>
                    <span id="status-filled-count">0 / 0</span>
                    <span id="status-ready-count">0</span>
                    <div id="status-last-action"></div>
                </div>
                <details id="enrichment-more-actions">
                    <summary>Другие действия</summary>
                    <div class="enrichment-more-menu">
                        <button type="button" id="delete-selected-btn" disabled>Удалить выбранные</button>
                    </div>
                </details>
                <button type="button" id="execute-import-btn" disabled>
                    <span>Импортировать (<span id="import-selection-count">0</span>)</span>
                </button>
            </div>
        </div>
        <div id="spreadsheet-context-menu" class="hidden"></div>
    `;
}

const SAMPLE_ARTICLES: Article[] = [
    { id: 1, name: 'Питание', type: 'expense', is_active: true, parent_id: null },
    { id: 2, name: 'Продукты', type: 'expense', is_active: true, parent_id: 1 },
    { id: 3, name: 'Супермаркет', type: 'expense', is_active: true, parent_id: 2 },
    { id: 4, name: 'Кофейни', type: 'expense', is_active: true, parent_id: 1 },
    { id: 5, name: 'Архивный лист', type: 'expense', is_active: false, parent_id: 4 },
    { id: 6, name: 'Зарплата', type: 'income', is_active: true, parent_id: null },
];

describe('bankImportEnrichment (L2 Full-Width Workspace & C2 Shared Local Combobox)', () => {
    beforeEach(() => {
        closeCategoryPopover(false);
        resetWorkflowState(false);
        localStorage.clear();
        document.body.innerHTML = buildEnrichmentDomFixture();

        server.use(
            http.get('*/api/v1/import/banks', () =>
                HttpResponse.json([{ id: 1, code: 'tbank', name: 'Т-Банк' }])
            ),
            http.get('*/api/v1/financial-centers', () =>
                HttpResponse.json([{ id: 10, name: 'Основная карта' }])
            ),
            http.get('*/api/v1/cost-centers', () =>
                HttpResponse.json([{ id: 20, name: 'Семья' }])
            ),
            http.get('*/api/v1/articles', () =>
                HttpResponse.json({ articles: SAMPLE_ARTICLES })
            ),
            http.get('*/api/v1/staging', () => HttpResponse.json([]))
        );
    });

    it('builds leaf-only hierarchical category options, ignores inactive children, guards parent cycles, and filters by multi-token parent+leaf path', () => {
        const cyclicArticles: Article[] = [
            ...SAMPLE_ARTICLES,
            { id: 90, name: 'Цикл А', type: 'expense', is_active: true, parent_id: 91 },
            { id: 91, name: 'Цикл Б', type: 'expense', is_active: true, parent_id: 90 },
            { id: 92, name: 'Самоцикл', type: 'expense', is_active: true, parent_id: 92 },
        ];

        const expenseOptions = buildCategoryOptions(cyclicArticles, 'expense');
        const optionIds = expenseOptions.map((o) => o.id);

        // Active parents 1 (Питание) and 2 (Продукты) are excluded; 4 (Кофейни) stays a leaf because child 5 is inactive;
        // cyclic nodes 90, 91, 92 have active children referencing them so nonLeafIds excludes them without infinite loop.
        expect(optionIds).toEqual([4, 3]);

        const supermarket = expenseOptions.find((o) => o.id === 3)!;
        expect(supermarket.parentPath).toBe('Питание › Продукты');
        expect(supermarket.fullPath).toBe('Питание › Продукты › Супермаркет');

        // Also verify resolveArticleDisplay terminates cleanly on cyclic parent_id chains
        const cycleInfo = resolveArticleDisplay(cyclicArticles, 90);
        expect(cycleInfo).not.toBeNull();
        expect(cycleInfo!.fullPath).toBe('Цикл Б › Цикл А');
        const selfCycleInfo = resolveArticleDisplay(cyclicArticles, 92);
        expect(selfCycleInfo!.fullPath).toBe('Самоцикл');

        // Multi-token case-insensitive parent + leaf query
        const matched = filterCategoryOptions(expenseOptions, '  питание   супер ');
        expect(matched.map((o) => o.id)).toEqual([3]);
        expect(filterCategoryOptions(expenseOptions, 'питание несуществующая')).toEqual([]);
        expect(filterCategoryOptions(expenseOptions, '   ')).toHaveLength(2);
    });

    it('opens shared C2 cell combobox, navigates via ArrowDown/ArrowUp/Enter, clears explicitly with null PATCH, and closes cleanly on Escape/Tab', async () => {
        const patches: Array<{ id: number; body: Record<string, unknown> }> = [];
        const records: StagingRecord[] = [
            {
                id: 101,
                bank_provider_id: 1,
                fact_date: '2026-11-20',
                amount_string: '-450',
                description: 'Лента',
                article_id: null,
                financial_center_id: 10,
            },
            {
                id: 102,
                bank_provider_id: 1,
                fact_date: '2026-11-20',
                amount_string: '-220',
                description: 'Кофе',
                article_id: null,
                financial_center_id: 10,
            },
        ];

        server.use(
            http.get('*/api/v1/staging', () => HttpResponse.json(records)),
            http.patch('*/api/v1/staging/:id', async ({ params, request }) => {
                const id = Number(params.id);
                const body = (await request.json()) as Record<string, unknown>;
                patches.push({ id, body });
                return HttpResponse.json({ message: 'Updated' });
            })
        );

        await initBankImportPage();
        getState().selectedBankId = 1;
        await loadStagingTable();

        const trigger101 = document.querySelector(
            '#article-101 .category-picker-trigger'
        ) as HTMLButtonElement;
        const trigger102 = document.querySelector(
            '#article-102 .category-picker-trigger'
        ) as HTMLButtonElement;
        expect(trigger101.textContent).toBe('Выберите категорию');

        // Open row 101 picker -> creates exactly one shared popover in document.body
        trigger101.click();
        trigger102.click();
        expect(document.querySelectorAll('#bank-import-category-popover')).toHaveLength(1);

        // Re-open row 101 picker
        trigger101.click();
        const popover = document.getElementById('bank-import-category-popover')!;
        expect(popover.classList.contains('hidden')).toBe(false);

        const searchInput = popover.querySelector('.category-combobox-search') as HTMLInputElement;
        const clearBtn = popover.querySelector('.category-combobox-clear') as HTMLButtonElement;
        // Row 101 initially has article_id = null, so clear button is hidden
        expect(clearBtn.classList.contains('hidden')).toBe(true);

        // Two options sorted alphabetically: 0 -> "Питание › Кофейни" (id=4), 1 -> "Питание › Продукты › Супермаркет" (id=3)
        expect(popover.querySelectorAll('[role="option"]')).toHaveLength(2);
        expect(searchInput.getAttribute('aria-activedescendant')).toBe('category-opt-4');

        // ArrowDown moves to index 1 (id=3), ArrowDown wraps back to index 0 (id=4), ArrowUp wraps back to index 1 (id=3)
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        expect(searchInput.getAttribute('aria-activedescendant')).toBe('category-opt-3');
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        expect(searchInput.getAttribute('aria-activedescendant')).toBe('category-opt-4');
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
        expect(searchInput.getAttribute('aria-activedescendant')).toBe('category-opt-3');

        // Enter commits id=3 ("Супермаркет")
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(popover.classList.contains('hidden')).toBe(true);
        expect(patches).toEqual([{ id: 101, body: { article_id: 3 } }]);
        expect(trigger101.textContent).toBe('Супермаркет');
        expect(trigger101.title).toBe('Питание › Продукты › Супермаркет');
        expect(
            document
                .querySelector('#staging-row-101 [data-col="article"]')!
                .classList.contains('empty-field')
        ).toBe(false);

        // Escape and Tab close without triggering extra PATCHes
        trigger101.click();
        expect(popover.classList.contains('hidden')).toBe(false);
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(popover.classList.contains('hidden')).toBe(true);

        trigger101.click();
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
        expect(popover.classList.contains('hidden')).toBe(true);
        expect(document.activeElement).toBe(trigger101);
        expect(patches).toHaveLength(1);

        // Re-open populated row 101 -> explicit clear button is visible and sends PATCH { article_id: null }
        trigger101.click();
        expect(clearBtn.classList.contains('hidden')).toBe(false);
        clearBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(patches).toEqual([
            { id: 101, body: { article_id: 3 } },
            { id: 101, body: { article_id: null } },
        ]);
        expect(trigger101.textContent).toBe('Выберите категорию');
        expect(
            document
                .querySelector('#staging-row-101 [data-col="article"]')!
                .classList.contains('empty-field')
        ).toBe(true);
    });

    it('supports Safari 14+ fixed viewport-clamped fallback when showPopover is absent and native Popover API when supported (R-08)', async () => {
        server.use(
            http.get('*/api/v1/staging', () =>
                HttpResponse.json([
                    {
                        id: 201,
                        bank_provider_id: 1,
                        fact_date: '2026-11-20',
                        amount_string: '-100',
                        article_id: null,
                        financial_center_id: 10,
                    },
                ])
            )
        );

        await initBankImportPage();
        getState().selectedBankId = 1;
        await loadStagingTable();

        const trigger = document.querySelector(
            '#article-201 .category-picker-trigger'
        ) as HTMLButtonElement;

        // 1. Safari 14+ fallback: showPopover / hidePopover are undefined in Happy-DOM
        const origInnerWidth = window.innerWidth;
        const origInnerHeight = window.innerHeight;
        Object.defineProperty(window, 'innerWidth', { value: 400, configurable: true });
        Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });
        vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
            x: 310,
            y: 540,
            left: 310,
            right: 490,
            top: 540,
            bottom: 572,
            width: 180,
            height: 32,
            toJSON: () => ({}),
        });

        try {
            trigger.click();
            const popover = document.getElementById(
                'bank-import-category-popover'
            ) as PopoverCapableElement;
            expect(popover.hasAttribute('popover')).toBe(false);
            expect(popover.style.display).toBe('flex');
            expect(popover.style.position).toBe('fixed');
            // Width is min(max(180, 250), 400 - 16) = 250; left is clamped to 400 - 250 - 8 = 142
            expect(popover.style.width).toBe('250px');
            expect(popover.style.left).toBe('142px');
            // Anchor is at y=540..572 inside vh=600 -> spaceBelow=20 < 220 & spaceAbove=532 > 20 -> flips upward
            expect(popover.dataset.placement).toBe('top');
            expect(popover.style.top).toBe('auto');
            expect(parseInt(popover.style.bottom, 10)).toBeGreaterThanOrEqual(8);

            // Reposition downward when anchor is near top
            vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
                x: 2,
                y: 40,
                left: 2,
                right: 182,
                top: 40,
                bottom: 72,
                width: 180,
                height: 32,
                toJSON: () => ({}),
            });
            positionCategoryPopover(popover, trigger);
            expect(popover.dataset.placement).toBe('bottom');
            expect(popover.style.left).toBe('8px');
            expect(popover.style.top).toBe('76px');

            closeCategoryPopover(false);
            expect(popover.style.display).toBe('none');

            // 2. Native Popover API branch when showPopover / hidePopover exist
            const showSpy = vi.fn();
            const hideSpy = vi.fn();
            popover.showPopover = showSpy;
            popover.hidePopover = hideSpy;

            trigger.click();
            expect(popover.getAttribute('popover')).toBe('manual');
            expect(showSpy).toHaveBeenCalledTimes(1);

            closeCategoryPopover(false);
            expect(hideSpy).toHaveBeenCalledTimes(1);
        } finally {
            Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true });
        }
    });

    it('toggles L2 filter and bulk panels, keeps active filter chips visible while collapsed, scopes bulk updates (filtered vs selected), and syncs workspace-select-all', async () => {
        const bulkPayloads: Array<Record<string, unknown>> = [];
        const records: StagingRecord[] = [
            {
                id: 301,
                bank_provider_id: 1,
                fact_date: '2026-11-21',
                amount_string: '-500',
                description: 'Пятёрочка у дома',
                csv_metadata: { category: 'Супермаркеты' },
                article_id: null,
                financial_center_id: 10,
            },
            {
                id: 302,
                bank_provider_id: 1,
                fact_date: '2026-11-21',
                amount_string: '-700',
                description: 'Перекрёсток',
                csv_metadata: { category: 'Супермаркеты' },
                article_id: null,
                financial_center_id: 10,
            },
            {
                id: 303,
                bank_provider_id: 1,
                fact_date: '2026-11-21',
                amount_string: '-300',
                description: 'Старбакс',
                csv_metadata: { category: 'Фастфуд' },
                article_id: null,
                financial_center_id: 10,
            },
            {
                id: 304,
                bank_provider_id: 1,
                fact_date: '2026-11-21',
                amount_string: '-500',
                description: 'Пятёрочка дубль',
                csv_metadata: { category: 'Супермаркеты' },
                article_id: null,
                financial_center_id: 10,
                matches: [{ id: 88, fact_date: '2026-11-21', amount: '500' }],
            },
        ];

        server.use(
            http.get('*/api/v1/staging', () => HttpResponse.json(records)),
            http.post('*/api/v1/staging/bulk-update', async ({ request }) => {
                const payload = (await request.json()) as Record<string, unknown>;
                bulkPayloads.push(payload);
                return HttpResponse.json({
                    updated_count: (payload.staging_ids as number[]).length,
                });
            })
        );

        await initBankImportPage();
        getState().selectedBankId = 1;
        await loadStagingTable();

        const filtersPanel = document.getElementById('enrichment-filters')!;
        const bulkPanel = document.getElementById('bulk-panel-filtered')!;
        expect(filtersPanel.classList.contains('hidden')).toBe(true);
        expect(bulkPanel.classList.contains('hidden')).toBe(true);

        // Expand filter panel & verify localStorage persistence
        toggleFilterPanel();
        expect(filtersPanel.classList.contains('hidden')).toBe(false);
        expect(localStorage.getItem('enrichmentFiltersExpanded')).toBe('true');
        filtersPanel.classList.add('hidden');
        restoreFilterPanelState();
        expect(filtersPanel.classList.contains('hidden')).toBe(false);

        // Apply CSV category + search filters -> collapse panel -> chips & count badge stay visible in toolbar
        (document.getElementById('filter-csv-cat') as HTMLSelectElement).value = 'Супермаркеты';
        (document.getElementById('filter-search') as HTMLInputElement).value = 'Пятёрочка';
        applyFilters();
        toggleFilterPanel();

        expect(filtersPanel.classList.contains('hidden')).toBe(true);
        expect(document.getElementById('filtered-count')!.textContent).toBe('2');
        expect(document.getElementById('active-filter-count')!.textContent).toBe('2');
        expect(
            document.getElementById('active-filters-bar')!.classList.contains('hidden')
        ).toBe(false);
        expect(document.querySelectorAll('#active-filters .filter-chip')).toHaveLength(2);

        // Remove just the search chip via its ✕ button -> leaves CSV category filter active (3 rows: 301, 302, 304)
        const searchChipRemove = document.querySelector(
            '#active-filters .filter-chip button'
        ) as HTMLButtonElement;
        searchChipRemove.click();
        expect(document.getElementById('filtered-count')!.textContent).toBe('3');
        expect(document.getElementById('active-filter-count')!.textContent).toBe('1');

        // #workspace-select-all syncs with #header-select-all and skips disabled duplicate row 304
        const workspaceSelectAll = document.getElementById(
            'workspace-select-all'
        ) as HTMLInputElement;
        const headerSelectAll = document.getElementById('header-select-all') as HTMLInputElement;
        const select301 = document.getElementById('select-301') as HTMLInputElement;
        const select304 = document.getElementById('select-304') as HTMLInputElement;
        expect(select304.disabled).toBe(true);

        select301.checked = true;
        select301.onchange?.(new Event('change'));
        expect(workspaceSelectAll.indeterminate).toBe(true);
        expect(headerSelectAll.indeterminate).toBe(true);
        expect(document.getElementById('import-selection-count')!.textContent).toBe('1');

        // Open bulk panel, pick category via C2 bulk picker, and test `selected` vs `filtered` scope
        toggleBulkPanel();
        expect(bulkPanel.classList.contains('hidden')).toBe(false);

        const bulkTrigger = document.getElementById(
            'bulk-filtered-article-trigger'
        ) as HTMLButtonElement;
        openBulkCategoryPicker(bulkTrigger);
        const popover = document.getElementById('bank-import-category-popover')!;
        (popover.querySelector('#category-opt-3') as HTMLButtonElement).click();
        expect((document.getElementById('bulk-filtered-article') as HTMLInputElement).value).toBe(
            '3'
        );
        expect(bulkTrigger.textContent).toBe('Супермаркет');

        const scopeSelect = document.getElementById('bulk-apply-scope') as HTMLSelectElement;
        scopeSelect.value = 'selected';
        updateBulkPanel();
        expect(
            document.getElementById('bulk-selected-count')!.classList.contains('hidden')
        ).toBe(false);
        expect(document.getElementById('bulk-selected-count')!.textContent).toBe('1');

        await applyBulkToFiltered();
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(bulkPayloads).toEqual([{ staging_ids: [301], article_id: 3 }]);
        expect((document.getElementById('select-301') as HTMLInputElement).checked).toBe(true);
        expect(document.getElementById('bulk-selected-count')!.textContent).toBe('1');
        expect((document.getElementById('execute-import-btn') as HTMLButtonElement).disabled).toBe(
            false
        );

        // Uncheck all via workspaceSelectAll -> `selected` scope warns without calling API
        workspaceSelectAll.checked = true;
        toggleSelectAll(workspaceSelectAll);
        expect(headerSelectAll.checked).toBe(true);
        expect(document.getElementById('import-selection-count')!.textContent).toBe('2');
        expect((document.getElementById('execute-import-btn') as HTMLButtonElement).disabled).toBe(
            false
        );
        expect((document.getElementById('delete-selected-btn') as HTMLButtonElement).disabled).toBe(
            false
        );

        workspaceSelectAll.checked = false;
        toggleSelectAll(workspaceSelectAll);
        expect(headerSelectAll.checked).toBe(false);
        expect((document.getElementById('execute-import-btn') as HTMLButtonElement).disabled).toBe(
            true
        );

        await applyBulkToFiltered();
        expect(bulkPayloads).toHaveLength(1);

        // Switch scope back to `filtered` -> applies to all 3 filtered rows [301, 302, 304]
        scopeSelect.value = 'filtered';
        updateBulkPanel();
        await applyBulkToFiltered();
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(bulkPayloads).toEqual([
            { staging_ids: [301], article_id: 3 },
            { staging_ids: [301, 302, 304], article_id: 3 },
        ]);

        // Clear all filters restores all 4 rows
        clearAllFilters();
        expect(document.getElementById('filtered-count')!.textContent).toBe('4');
        expect(
            document.getElementById('active-filters-bar')!.classList.contains('hidden')
        ).toBe(true);
    });

    it('preserves checked rows and acknowledged duplicates across applyBulkToFiltered and applySpreadsheetUpdates while applyFilters resets selection (RVW-04)', async () => {
        const bulkPayloads: Array<Record<string, unknown>> = [];
        const patchedRows: Array<{ id: number; body: Record<string, unknown> }> = [];
        const records: StagingRecord[] = [
            {
                id: 401,
                bank_provider_id: 1,
                fact_date: '2026-11-21',
                amount_string: '-500',
                description: 'Обычная покупка',
                article_id: null,
                financial_center_id: null,
            },
            {
                id: 402,
                bank_provider_id: 1,
                fact_date: '2026-11-21',
                amount_string: '-500',
                description: 'Подтверждённый дубль',
                article_id: null,
                financial_center_id: null,
                matches: [{ id: 99, fact_date: '2026-11-21', amount: '500' }],
            },
        ];

        server.use(
            http.get('*/api/v1/staging', () => HttpResponse.json(records)),
            http.post('*/api/v1/staging/bulk-update', async ({ request }) => {
                const payload = (await request.json()) as Record<string, unknown>;
                bulkPayloads.push(payload);
                return HttpResponse.json({
                    updated_count: (payload.staging_ids as number[]).length,
                });
            }),
            http.patch('*/api/v1/staging/:id', async ({ params, request }) => {
                const id = Number(params.id);
                const body = (await request.json()) as Record<string, unknown>;
                patchedRows.push({ id, body });
                return HttpResponse.json({ message: 'Updated' });
            })
        );

        await initBankImportPage();
        getState().selectedBankId = 1;
        await loadStagingTable();

        const check401 = document.getElementById('select-401') as HTMLInputElement;
        check401.checked = true;
        check401.onchange?.(new Event('change'));

        const ackBtn = document.querySelector(
            '#staging-row-402 [data-col="status"] button'
        ) as HTMLButtonElement;
        ackBtn.click();

        expect((document.getElementById('select-402') as HTMLInputElement).disabled).toBe(false);
        expect((document.getElementById('select-402') as HTMLInputElement).checked).toBe(true);
        expect(document.getElementById('import-selection-count')!.textContent).toBe('2');

        const scopeSelect = document.getElementById('bulk-apply-scope') as HTMLSelectElement;
        scopeSelect.value = 'selected';
        updateBulkPanel();
        (document.getElementById('bulk-filtered-fc') as HTMLSelectElement).value = '10';

        await applyBulkToFiltered();
        await new Promise((resolve) => setTimeout(resolve, 25));

        expect(bulkPayloads).toEqual([{ staging_ids: [401, 402], financial_center_id: 10 }]);
        expect((document.getElementById('select-401') as HTMLInputElement).checked).toBe(true);
        expect((document.getElementById('select-402') as HTMLInputElement).disabled).toBe(false);
        expect((document.getElementById('select-402') as HTMLInputElement).checked).toBe(true);
        expect(document.getElementById('bulk-selected-count')!.textContent).toBe('2');
        expect((document.getElementById('execute-import-btn') as HTMLButtonElement).disabled).toBe(
            false
        );

        await applySpreadsheetUpdates([{ recordId: 401, col: 'article', value: 3 }]);
        await new Promise((resolve) => setTimeout(resolve, 25));

        expect(patchedRows).toEqual([{ id: 401, body: { article_id: 3 } }]);
        expect((document.getElementById('select-401') as HTMLInputElement).checked).toBe(true);
        expect((document.getElementById('select-402') as HTMLInputElement).disabled).toBe(false);
        expect((document.getElementById('select-402') as HTMLInputElement).checked).toBe(true);
        expect(document.getElementById('import-selection-count')!.textContent).toBe('2');

        // applyFilters() must still clear checked state and re-disable unacknowledged duplicates
        applyFilters();
        expect((document.getElementById('select-401') as HTMLInputElement).checked).toBe(false);
        expect((document.getElementById('select-402') as HTMLInputElement).checked).toBe(false);
        expect((document.getElementById('select-402') as HTMLInputElement).disabled).toBe(true);
        expect(document.getElementById('import-selection-count')!.textContent).toBe('0');
    });

    it('guards import.css against vertical flex-shrinking of overflow:hidden category options', () => {
        const cssPath = resolve(
            dirname(fileURLToPath(import.meta.url)),
            '../../../web/static/css/import.css'
        );
        const css = readFileSync(cssPath, 'utf8');

        const extractRuleBody = (selector: string): string => {
            const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
            expect(match).not.toBeNull();
            return match![1];
        };

        const popoverRule = extractRuleBody('.category-combobox-popover');
        const headerRule = extractRuleBody('.category-combobox-header');
        const listRule = extractRuleBody('.category-combobox-list');
        const optionRule = extractRuleBody('.category-combobox-option');

        expect(popoverRule).toMatch(/top:\s*auto\b/);
        expect(popoverRule).toMatch(/inset:\s*auto\b/);
        expect(headerRule).toMatch(/flex-shrink:\s*0\b/);
        expect(listRule).toMatch(/display:\s*block\b/);
        expect(listRule).not.toMatch(/display:\s*flex\b/);
        expect(listRule).toMatch(/position:\s*relative\b/);
        expect(listRule).toMatch(/overflow-y:\s*auto\b/);
        expect(optionRule).toMatch(/overflow:\s*hidden\b/);
        expect(optionRule).toMatch(/flex-shrink:\s*0\b/);
        expect(optionRule).toMatch(/min-height:\s*2rem\b/);
    });

    it('syncs and resets listbox scrollTop across 20+ category options when opening deep selections, filtering, and switching to empty rows', async () => {
        const manyArticles: Article[] = [
            { id: 1, name: 'Расходы', type: 'expense', is_active: true, parent_id: null },
            ...Array.from({ length: 20 }, (_, idx) => ({
                id: 100 + idx + 1,
                name: `Категория ${String(idx + 1).padStart(2, '0')}`,
                type: 'expense',
                is_active: true,
                parent_id: 1,
            })),
        ];
        const records: StagingRecord[] = [
            {
                id: 501,
                bank_provider_id: 1,
                fact_date: '2026-11-22',
                amount_string: '-900',
                description: 'Глубокая категория',
                article_id: 118, // index 17 ("Категория 18")
                financial_center_id: 10,
            },
            {
                id: 502,
                bank_provider_id: 1,
                fact_date: '2026-11-22',
                amount_string: '-350',
                description: 'Без категории',
                article_id: null,
                financial_center_id: 10,
            },
            {
                id: 503,
                bank_provider_id: 1,
                fact_date: '2026-11-22',
                amount_string: '-420',
                description: 'Категория первого экрана',
                article_id: 103, // index 2 ("Категория 03", fits in first 200px page)
                financial_center_id: 10,
            },
        ];

        server.use(
            http.get('*/api/v1/articles', () =>
                HttpResponse.json({ articles: manyArticles })
            ),
            http.get('*/api/v1/staging', () => HttpResponse.json(records))
        );

        await initBankImportPage();
        getState().selectedBankId = 1;
        await loadStagingTable();

        const trigger501 = document.querySelector(
            '#article-501 .category-picker-trigger'
        ) as HTMLButtonElement;
        const trigger502 = document.querySelector(
            '#article-502 .category-picker-trigger'
        ) as HTMLButtonElement;
        const trigger503 = document.querySelector(
            '#article-503 .category-picker-trigger'
        ) as HTMLButtonElement;

        const origOffsetHeight = Object.getOwnPropertyDescriptor(
            HTMLElement.prototype,
            'offsetHeight'
        );
        const origOffsetTop = Object.getOwnPropertyDescriptor(
            HTMLElement.prototype,
            'offsetTop'
        );
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
            configurable: true,
            get(this: HTMLElement): number {
                if (this.getAttribute('role') === 'option') return 32;
                return origOffsetHeight?.get ? Number(origOffsetHeight.get.call(this)) : 0;
            },
        });
        Object.defineProperty(HTMLElement.prototype, 'offsetTop', {
            configurable: true,
            get(this: HTMLElement): number {
                if (this.getAttribute('role') === 'option' && this.parentElement) {
                    const siblings = Array.from(
                        this.parentElement.querySelectorAll('[role="option"]')
                    );
                    const idx = siblings.indexOf(this);
                    return idx >= 0 ? idx * 34 : 0;
                }
                return origOffsetTop?.get ? Number(origOffsetTop.get.call(this)) : 0;
            },
        });

        try {
            // First open creates the shared popover element; stub listbox clientHeight
            trigger502.click();
            const popover = document.getElementById('bank-import-category-popover')!;
            const listbox = popover.querySelector('.category-combobox-list') as HTMLElement;
            Object.defineProperty(listbox, 'clientHeight', { value: 200, configurable: true });
            closeCategoryPopover(false);

            // Re-open empty row 502 and ArrowUp wrap to last item (idx=19, top=646, bottom=678)
            trigger502.click();
            expect(listbox.querySelectorAll('[role="option"]')).toHaveLength(20);
            expect(listbox.scrollTop).toBe(0);

            const searchInput = popover.querySelector(
                '.category-combobox-search'
            ) as HTMLInputElement;
            searchInput.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })
            );
            expect(listbox.scrollTop).toBe(678 - 200);

            // Typing a filter query resets scrollTop to 0
            searchInput.value = 'Категория 1';
            searchInput.dispatchEvent(new Event('input', { bubbles: true }));
            expect(listbox.scrollTop).toBe(0);

            // Opening deep pre-selected row 501 (activeIndex=17, optTop=578, optBottom=610) scrolls immediately on open
            trigger501.click();
            expect(listbox.scrollTop).toBe(610 - 200);

            searchInput.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })
            );
            // Index 18 -> optTop=612, optBottom=644 -> scrollTop = 644 - 200 = 444
            expect(listbox.scrollTop).toBe(444);

            // Switching from deep-scrolled row 501 to first-page pre-selected row 503 (activeIndex=2, optBottom=100 <= 200) resets scrollTop to 0 (RVW-01)
            trigger503.click();
            expect(listbox.scrollTop).toBe(0);

            // Simulate manual scroll offset on row 503, then switch to empty row 502 -> resets cleanly to 0
            listbox.scrollTop = 90;
            trigger502.click();
            expect(listbox.scrollTop).toBe(0);
        } finally {
            if (origOffsetHeight) {
                Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight);
            } else {
                delete (HTMLElement.prototype as unknown as { offsetHeight?: number }).offsetHeight;
            }
            if (origOffsetTop) {
                Object.defineProperty(HTMLElement.prototype, 'offsetTop', origOffsetTop);
            } else {
                delete (HTMLElement.prototype as unknown as { offsetTop?: number }).offsetTop;
            }
        }
    });
});
