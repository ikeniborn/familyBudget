/* global KeyboardEvent */
/**
 * Bank Import Wizard & Enrichment Workspace — Shared Local Combobox Category Picker (C2)
 *
 * Replaces per-row lazy ChoicesCategoryTree instances with a single shared
 * combobox popover backed by preloaded `state.allArticles`:
 * - Precomputed hierarchical path search (`Parent › Child › Leaf`)
 * - Keyboard navigation (`ArrowDown`, `ArrowUp`, `Enter`, `Escape`, `Tab`)
 * - Explicit clear action (`PATCH { article_id: null }`)
 * - Native Popover API when supported + Safari 14+ fixed-position viewport-clamped fallback (`R-08`)
 */

import { getState } from './state';
import type { Article, CategoryComboboxOption, PopoverCapableElement } from './types';

export interface ArticleDisplayInfo {
    id: number;
    name: string;
    type: string;
    parentPath: string;
    fullPath: string;
}

interface ActiveComboboxSession {
    anchorTrigger: HTMLButtonElement;
    type: string;
    currentArticleId: number | null;
    allowClear: boolean;
    clearLabel: string;
    onSelect: (articleId: number | null) => void;
    allOptions: CategoryComboboxOption[];
    filteredOptions: CategoryComboboxOption[];
    activeIndex: number;
}

const POPOVER_ID = 'bank-import-category-popover';
let activeSession: ActiveComboboxSession | null = null;

export function normalizeCategoryType(rawType: string | null | undefined): string {
    return rawType === 'income' ? 'income' : 'expense';
}

function buildArticleLookup(articles: Article[]): {
    byId: Map<number, Article>;
    nonLeafIds: Set<number>;
} {
    const byId = new Map<number, Article>();
    const nonLeafIds = new Set<number>();

    for (const article of articles) {
        byId.set(article.id, article);
    }
    for (const article of articles) {
        if (article.is_active !== false && article.parent_id !== null) {
            nonLeafIds.add(article.parent_id);
        }
    }

    return { byId, nonLeafIds };
}

function computeParentPath(article: Article, byId: Map<number, Article>): string {
    const ancestors: string[] = [];
    const visited = new Set<number>([article.id]);
    let currentParentId = article.parent_id;

    while (currentParentId !== null && !visited.has(currentParentId)) {
        visited.add(currentParentId);
        const parent = byId.get(currentParentId);
        if (!parent) break;
        ancestors.unshift(parent.name);
        currentParentId = parent.parent_id;
    }

    return ancestors.join(' › ');
}

export function resolveArticleDisplay(
    articles: Article[],
    articleId: number | null | undefined
): ArticleDisplayInfo | null {
    if (articleId === null || articleId === undefined) return null;
    const { byId } = buildArticleLookup(articles);
    const target = byId.get(articleId);
    if (!target) return null;

    const parentPath = computeParentPath(target, byId);
    const fullPath = parentPath ? `${parentPath} › ${target.name}` : target.name;
    return {
        id: target.id,
        name: target.name,
        type: target.type,
        parentPath,
        fullPath,
    };
}

export function buildCategoryOptions(
    articles: Article[],
    type: string
): CategoryComboboxOption[] {
    const normalizedType = normalizeCategoryType(type);
    const { byId, nonLeafIds } = buildArticleLookup(articles);
    const options: CategoryComboboxOption[] = [];

    for (const article of articles) {
        if (article.is_active === false) continue;
        if (article.type !== normalizedType) continue;
        if (nonLeafIds.has(article.id)) continue;

        const parentPath = computeParentPath(article, byId);
        const fullPath = parentPath ? `${parentPath} › ${article.name}` : article.name;
        options.push({
            id: article.id,
            name: article.name,
            type: article.type,
            parentPath,
            fullPath,
            searchText: fullPath.toLowerCase(),
        });
    }

    options.sort((a, b) => a.fullPath.localeCompare(b.fullPath, 'ru'));
    return options;
}

export function filterCategoryOptions(
    options: CategoryComboboxOption[],
    query: string
): CategoryComboboxOption[] {
    const tokens = query
        .toLowerCase()
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    if (tokens.length === 0) return options;

    return options.filter((opt) => tokens.every((token) => opt.searchText.includes(token)));
}

function supportsNativePopover(el: HTMLElement): el is PopoverCapableElement & {
    showPopover: () => void;
    hidePopover: () => void;
} {
    const candidate = el as PopoverCapableElement;
    return (
        typeof candidate.showPopover === 'function' &&
        typeof candidate.hidePopover === 'function'
    );
}

export function positionCategoryPopover(
    popover: HTMLElement,
    anchorTrigger: HTMLElement
): void {
    const anchor = anchorTrigger.getBoundingClientRect();
    const vw = Math.max(
        document.documentElement.clientWidth || 0,
        window.innerWidth || 0,
        320
    );
    const vh = Math.max(
        window.innerHeight || 0,
        document.documentElement.clientHeight || 0,
        320
    );
    const margin = 8;
    const width = Math.min(Math.max(anchor.width, 250), vw - margin * 2);
    const left = Math.max(margin, Math.min(anchor.left, vw - width - margin));

    const spaceBelow = vh - anchor.bottom - margin;
    const spaceAbove = anchor.top - margin;
    const openUpwards = spaceBelow < 220 && spaceAbove > spaceBelow;

    popover.style.position = 'fixed';
    popover.style.width = `${width}px`;
    popover.style.left = `${left}px`;
    popover.dataset.placement = openUpwards ? 'top' : 'bottom';

    if (openUpwards) {
        popover.style.top = 'auto';
        popover.style.bottom = `${Math.max(margin, vh - anchor.top + 4)}px`;
    } else {
        popover.style.bottom = 'auto';
        popover.style.top = `${Math.max(margin, anchor.bottom + 4)}px`;
    }

    const listbox = popover.querySelector('[role="listbox"]') as HTMLElement | null;
    if (listbox) {
        const available = Math.max(100, (openUpwards ? spaceAbove : spaceBelow) - 80);
        listbox.style.maxHeight = `${Math.min(260, available)}px`;
    }
}

export function positionCategoryMenu(menu: HTMLElement): void {
    if (activeSession && menu.id === POPOVER_ID) {
        positionCategoryPopover(menu, activeSession.anchorTrigger);
    }
}

function renderPopoverOptions(
    popover: HTMLElement,
    session: ActiveComboboxSession,
    scrollActiveIntoView = true
): void {
    const listbox = popover.querySelector('.category-combobox-list') as HTMLElement | null;
    const searchInput = popover.querySelector(
        '.category-combobox-search'
    ) as HTMLInputElement | null;
    const clearBtn = popover.querySelector(
        '.category-combobox-clear'
    ) as HTMLButtonElement | null;
    if (!listbox) return;

    if (clearBtn) {
        clearBtn.textContent = session.clearLabel;
        const showClear = session.allowClear && session.currentArticleId !== null;
        clearBtn.classList.toggle('hidden', !showClear);
        clearBtn.style.display = showClear ? 'inline-flex' : 'none';
    }

    listbox.replaceChildren();

    if (session.filteredOptions.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'category-combobox-empty text-xs text-base-content/60 p-2';
        empty.textContent = 'Категории не найдены';
        listbox.appendChild(empty);
        searchInput?.removeAttribute('aria-activedescendant');
        return;
    }

    if (session.activeIndex < 0 || session.activeIndex >= session.filteredOptions.length) {
        session.activeIndex = 0;
    }

    session.filteredOptions.forEach((opt, idx) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.id = `category-opt-${opt.id}`;
        item.setAttribute('role', 'option');
        item.dataset.articleId = String(opt.id);
        const isSelected = session.currentArticleId === opt.id;
        const isActive = idx === session.activeIndex;
        item.setAttribute('aria-selected', String(isSelected));
        item.className = `category-combobox-option${isActive ? ' is-active' : ''}${
            isSelected ? ' is-selected' : ''
        }`;

        if (opt.parentPath) {
            const parentSpan = document.createElement('span');
            parentSpan.className = 'category-option-parent';
            parentSpan.textContent = `${opt.parentPath} › `;
            const leafSpan = document.createElement('span');
            leafSpan.className = 'category-option-leaf';
            leafSpan.textContent = opt.name;
            item.append(parentSpan, leafSpan);
        } else {
            item.textContent = opt.name;
        }
        item.title = opt.fullPath;

        item.addEventListener('mouseenter', () => {
            if (!activeSession) return;
            activeSession.activeIndex = idx;
            updateActiveHighlight(listbox, searchInput, idx);
        });
        item.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            commitSelection(opt.id);
        });

        listbox.appendChild(item);
    });

    updateActiveHighlight(listbox, searchInput, session.activeIndex, scrollActiveIntoView);
}

function scrollOptionIntoListboxView(
    listbox: HTMLElement,
    optionEl: HTMLElement
): void {
    if (listbox.clientHeight > 0 && optionEl.offsetHeight > 0) {
        const optTop = optionEl.offsetTop;
        const optBottom = optTop + optionEl.offsetHeight;
        if (optTop < listbox.scrollTop) {
            listbox.scrollTop = optTop;
        } else if (optBottom > listbox.scrollTop + listbox.clientHeight) {
            listbox.scrollTop = optBottom - listbox.clientHeight;
        }
        return;
    }

    if (typeof optionEl.scrollIntoView === 'function') {
        optionEl.scrollIntoView({ block: 'nearest' });
    }
}

function updateActiveHighlight(
    listbox: HTMLElement,
    searchInput: HTMLInputElement | null,
    activeIdx: number,
    scrollIntoView = false
): void {
    const items = Array.from(
        listbox.querySelectorAll('[role="option"]')
    ) as HTMLButtonElement[];
    items.forEach((el, idx) => {
        const active = idx === activeIdx;
        el.classList.toggle('is-active', active);
        if (active) {
            if (el.id && searchInput) {
                searchInput.setAttribute('aria-activedescendant', el.id);
            }
            if (scrollIntoView) {
                scrollOptionIntoListboxView(listbox, el);
            }
        }
    });
}

function commitSelection(articleId: number | null): void {
    const session = activeSession;
    if (!session) return;
    const { anchorTrigger, onSelect } = session;
    closeCategoryPopover(false);
    onSelect(articleId);
    if (anchorTrigger.isConnected) {
        anchorTrigger.focus({ preventScroll: true });
    }
}

function handlePopoverKeyDown(event: KeyboardEvent): void {
    const session = activeSession;
    if (!session) return;

    const popover = document.getElementById(POPOVER_ID);
    const listbox = popover?.querySelector('.category-combobox-list') as HTMLElement | null;
    const searchInput = popover?.querySelector(
        '.category-combobox-search'
    ) as HTMLInputElement | null;

    if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeCategoryPopover(true);
        return;
    }

    if (event.key === 'Tab') {
        closeCategoryPopover(true);
        return;
    }

    if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (session.filteredOptions.length === 0) return;
        session.activeIndex = (session.activeIndex + 1) % session.filteredOptions.length;
        if (listbox) {
            updateActiveHighlight(listbox, searchInput, session.activeIndex, true);
        }
        return;
    }

    if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (session.filteredOptions.length === 0) return;
        session.activeIndex =
            (session.activeIndex - 1 + session.filteredOptions.length) %
            session.filteredOptions.length;
        if (listbox) {
            updateActiveHighlight(listbox, searchInput, session.activeIndex, true);
        }
        return;
    }

    if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        if (session.filteredOptions.length === 0) return;
        const idx =
            session.activeIndex >= 0 && session.activeIndex < session.filteredOptions.length
                ? session.activeIndex
                : 0;
        const chosen = session.filteredOptions[idx];
        if (chosen) {
            commitSelection(chosen.id);
        }
    }
}

function ensureCategoryPopoverElement(): HTMLElement {
    let popover = document.getElementById(POPOVER_ID);
    if (popover) return popover;

    popover = document.createElement('div');
    popover.id = POPOVER_ID;
    popover.className = 'category-combobox-popover hidden';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', 'Выбор категории');
    popover.style.display = 'none';

    const header = document.createElement('div');
    header.className = 'category-combobox-header';

    const searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'input input-bordered input-sm w-full category-combobox-search';
    searchInput.placeholder = 'Поиск по категории или группе...';
    searchInput.setAttribute('aria-label', 'Поиск категории');
    searchInput.setAttribute('autocomplete', 'off');
    searchInput.addEventListener('input', () => {
        if (!activeSession || !popover) return;
        activeSession.filteredOptions = filterCategoryOptions(
            activeSession.allOptions,
            searchInput.value
        );
        activeSession.activeIndex = 0;
        listbox.scrollTop = 0;
        renderPopoverOptions(popover, activeSession);
    });
    searchInput.addEventListener('keydown', handlePopoverKeyDown);

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className =
        'btn btn-ghost btn-xs text-error w-full justify-start category-combobox-clear hidden';
    clearBtn.textContent = '✕ Очистить категорию';
    clearBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        commitSelection(null);
    });

    header.append(searchInput, clearBtn);

    const listbox = document.createElement('div');
    listbox.className = 'category-combobox-list';
    listbox.setAttribute('role', 'listbox');
    listbox.setAttribute('aria-label', 'Категории');

    popover.append(header, listbox);
    document.body.appendChild(popover);
    return popover;
}

export function closeCategoryPopover(returnFocus = false): void {
    const session = activeSession;
    activeSession = null;

    if (session?.anchorTrigger) {
        session.anchorTrigger.setAttribute('aria-expanded', 'false');
    }

    const popover = document.getElementById(POPOVER_ID);
    if (popover) {
        if (supportsNativePopover(popover)) {
            try {
                popover.hidePopover();
            } catch {
                // Ignore InvalidStateError when popover was not in top-layer open state
            }
        }
        popover.classList.add('hidden');
        popover.style.display = 'none';
    }

    if (returnFocus && session?.anchorTrigger && session.anchorTrigger.isConnected) {
        session.anchorTrigger.focus({ preventScroll: true });
    }
}

function openSharedCategoryPopover(params: {
    anchorTrigger: HTMLButtonElement;
    type: string;
    currentArticleId: number | null;
    allowClear: boolean;
    clearLabel?: string;
    onSelect: (articleId: number | null) => void;
}): void {
    bindCategoryMenuGlobalListeners();

    if (activeSession && activeSession.anchorTrigger === params.anchorTrigger) {
        closeCategoryPopover(true);
        return;
    }

    closeCategoryPopover(false);

    const state = getState();
    const popover = ensureCategoryPopoverElement();
    const allOptions = buildCategoryOptions(state.allArticles, params.type);
    const initialIdx =
        params.currentArticleId !== null
            ? Math.max(
                  0,
                  allOptions.findIndex((o) => o.id === params.currentArticleId)
              )
            : 0;

    activeSession = {
        anchorTrigger: params.anchorTrigger,
        type: normalizeCategoryType(params.type),
        currentArticleId: params.currentArticleId,
        allowClear: params.allowClear,
        clearLabel: params.clearLabel || '✕ Очистить категорию',
        onSelect: params.onSelect,
        allOptions,
        filteredOptions: allOptions,
        activeIndex: initialIdx,
    };

    params.anchorTrigger.setAttribute('aria-expanded', 'true');

    const searchInput = popover.querySelector(
        '.category-combobox-search'
    ) as HTMLInputElement | null;
    if (searchInput) {
        searchInput.value = '';
    }

    renderPopoverOptions(popover, activeSession, false);

    popover.classList.remove('hidden');
    popover.style.display = 'flex';

    if (supportsNativePopover(popover)) {
        popover.setAttribute('popover', 'manual');
        try {
            popover.showPopover();
        } catch {
            // Fallback to fixed positioning if showPopover throws
        }
    } else {
        popover.removeAttribute('popover');
    }

    positionCategoryPopover(popover, params.anchorTrigger);

    const listbox = popover.querySelector('.category-combobox-list') as HTMLElement | null;
    if (listbox) {
        listbox.scrollTop = 0;
        updateActiveHighlight(listbox, searchInput, activeSession.activeIndex, true);
    }

    searchInput?.focus({ preventScroll: true });
}

export function repositionOpenCategoryMenu(event: Event): void {
    if (!activeSession) return;
    const popover = document.getElementById(POPOVER_ID);
    if (!popover || popover.classList.contains('hidden')) return;
    if (!activeSession.anchorTrigger.isConnected) {
        closeCategoryPopover(false);
        return;
    }
    if (event.target instanceof Node && popover.contains(event.target)) {
        return;
    }
    positionCategoryPopover(popover, activeSession.anchorTrigger);
}

function onDocumentPointerDown(event: MouseEvent): void {
    if (!activeSession) return;
    const popover = document.getElementById(POPOVER_ID);
    const target = event.target as Node | null;
    if (!target) return;
    if (popover && popover.contains(target)) return;
    if (activeSession.anchorTrigger.contains(target)) return;
    closeCategoryPopover(false);
}

export function bindCategoryMenuGlobalListeners(): void {
    const state = getState();
    state.closeCategoryPopoverCallback = () => closeCategoryPopover(false);
    if (state.categoryRepositionBound) return;

    document.addEventListener('scroll', repositionOpenCategoryMenu, true);
    window.addEventListener('resize', repositionOpenCategoryMenu);
    document.addEventListener('mousedown', onDocumentPointerDown);
    state.categoryRepositionBound = true;
}

export function applyTriggerLabelForArticle(
    trigger: HTMLButtonElement,
    articleId: number | null,
    emptyText = 'Выберите категорию'
): void {
    const state = getState();
    if (articleId !== null && articleId !== undefined) {
        const display = resolveArticleDisplay(state.allArticles, articleId);
        const label = display ? display.name : `Категория #${articleId}`;
        trigger.textContent = label;
        trigger.title = display ? display.fullPath : label;
        trigger.dataset.articleId = String(articleId);
    } else {
        trigger.textContent = emptyText;
        trigger.title = emptyText;
        trigger.dataset.articleId = '';
    }
}

export function refreshCellCategoryTrigger(recordId: number): void {
    const state = getState();
    const trigger = document.querySelector(
        `#article-${recordId} .category-picker-trigger`
    ) as HTMLButtonElement | null;
    if (!trigger) return;
    const record = state.stagingRecords.find((r) => r.id === recordId);
    applyTriggerLabelForArticle(trigger, record?.article_id ?? null, 'Выберите категорию');
}

export function openCellCategoryPicker(
    recordId: number,
    trigger: HTMLButtonElement,
    onArticleChange: (recordId: number, articleId: number | null) => void
): void {
    const state = getState();
    const record = state.stagingRecords.find((r) => r.id === recordId);
    const rowType = state.rowArticleTypes[recordId] || 'expense';
    const currentArticleId = record?.article_id ?? null;

    openSharedCategoryPopover({
        anchorTrigger: trigger,
        type: rowType,
        currentArticleId,
        allowClear: true,
        clearLabel: '✕ Очистить категорию',
        onSelect: (nextArticleId) => {
            if (nextArticleId === currentArticleId) return;
            applyTriggerLabelForArticle(trigger, nextArticleId, 'Выберите категорию');
            onArticleChange(recordId, nextArticleId);
        },
    });
}

export function updateCellCategoryType(recordId: number, _newType: string): void {
    if (activeSession) {
        const wrapper = document.getElementById(`article-${recordId}`);
        if (wrapper && wrapper.contains(activeSession.anchorTrigger)) {
            closeCategoryPopover(false);
        }
    }
    refreshCellCategoryTrigger(recordId);
}

export function openBulkCategoryPicker(trigger?: HTMLButtonElement | null): void {
    const state = getState();
    const btn =
        trigger ||
        (document.getElementById('bulk-filtered-article-trigger') as HTMLButtonElement | null);
    if (!btn) return;

    const typeEl = document.getElementById('bulk-filtered-type') as HTMLSelectElement | null;
    const hiddenInput = document.getElementById(
        'bulk-filtered-article'
    ) as HTMLInputElement | HTMLSelectElement | null;
    const currentVal = hiddenInput?.value ? parseInt(hiddenInput.value, 10) : null;
    const currentArticleId =
        currentVal !== null && !Number.isNaN(currentVal) ? currentVal : null;
    const bulkType = normalizeCategoryType(typeEl?.value || 'expense');

    openSharedCategoryPopover({
        anchorTrigger: btn,
        type: bulkType,
        currentArticleId,
        allowClear: true,
        clearLabel: '✕ Сбросить выбор категории',
        onSelect: (nextArticleId) => {
            if (hiddenInput) {
                if (hiddenInput.tagName === 'SELECT') {
                    const selectEl = hiddenInput as HTMLSelectElement;
                    if (nextArticleId !== null) {
                        let opt = Array.from(selectEl.options).find(
                            (o) => o.value === String(nextArticleId)
                        );
                        if (!opt) {
                            opt = document.createElement('option');
                            opt.value = String(nextArticleId);
                            const info = resolveArticleDisplay(state.allArticles, nextArticleId);
                            opt.textContent = info?.name || String(nextArticleId);
                            selectEl.appendChild(opt);
                        }
                        selectEl.value = String(nextArticleId);
                    } else {
                        selectEl.value = '';
                    }
                } else {
                    hiddenInput.value = nextArticleId !== null ? String(nextArticleId) : '';
                }
            }
            applyTriggerLabelForArticle(btn, nextArticleId, 'Категория');
        },
    });
}

export function initBulkFilteredCategoryTree(forceReinit = false): void {
    const hiddenInput = document.getElementById(
        'bulk-filtered-article'
    ) as HTMLInputElement | HTMLSelectElement | null;
    const trigger = document.getElementById(
        'bulk-filtered-article-trigger'
    ) as HTMLButtonElement | null;

    if (forceReinit && hiddenInput) {
        hiddenInput.value = '';
    }

    if (trigger) {
        const currentId = getBulkFilteredArticleId();
        applyTriggerLabelForArticle(trigger, currentId, 'Категория');
    }
}

export function updateBulkFilteredArticles(): void {
    const state = getState();
    const typeEl = document.getElementById('bulk-filtered-type') as HTMLSelectElement | null;
    const selectedType = typeEl?.value;
    const currentId = getBulkFilteredArticleId();

    if (selectedType && currentId !== null) {
        const article = state.allArticles.find((a) => a.id === currentId);
        if (article && article.type !== selectedType) {
            const hiddenInput = document.getElementById(
                'bulk-filtered-article'
            ) as HTMLInputElement | HTMLSelectElement | null;
            if (hiddenInput) hiddenInput.value = '';
            const trigger = document.getElementById(
                'bulk-filtered-article-trigger'
            ) as HTMLButtonElement | null;
            if (trigger) {
                applyTriggerLabelForArticle(trigger, null, 'Категория');
            }
        }
    }
}

export function getBulkFilteredArticleId(): number | null {
    const el = document.getElementById('bulk-filtered-article') as
        | HTMLInputElement
        | HTMLSelectElement
        | null;
    const raw = el?.value?.trim();
    if (!raw) return null;
    const parsed = parseInt(raw, 10);
    return Number.isNaN(parsed) ? null : parsed;
}
