/**
 * Unit tests for the modularized Bank Import Wizard (`frontend/web/static/js/bankImport/`).
 *
 * Covers:
 * 1. Cross-bundle `window.getImportAiStagingIds()` and `window.loadStagingTable(): Promise<void>` contracts
 *    (plus null `selectedBankId` guard).
 * 2. W2 happy path: selecting a bank reveals `#upload-workspace` synchronously, and uploading a CSV
 *    with a compatible saved mapping auto-parses directly into `#step-4-enrichment`.
 * 3. Fallback 1 (404 no saved mapping) + 1-click `saveAndParseMapping()` -> `#step-4-enrichment`.
 * 4. Fallback 2 (incompatible CSV headers, including missing optional mapped column) -> `#step-3-mapping`
 *    with `backFromMapping()` returning to `'screen1'`.
 * 5. Fallback 3 (`#force-mapping-checkbox` checked) -> `#step-3-mapping` even when mapping is compatible.
 * 6. On-demand `#edit-mapping-btn` (`openMappingOnDemand('enrichment')`) from `#step-4-enrichment`
 *    without calling `/preview` after temp file cleanup, returning to `'enrichment'` on Back or Save.
 * 7. Stale-response guards (`R-07`) when switching banks while `/api/v1/staging` is still in flight.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { http, HttpResponse } from 'msw';
import { server } from '../../setup/msw';
import {
    backFromMapping,
    createBank,
    getState,
    initBankImportPage,
    onBankSelected,
    onDelimiterChange,
    openMappingOnDemand,
    resetWorkflow,
    resetWorkflowState,
    saveAndParseMapping,
    uploadCSV,
} from '@web/bankImport';
import type { StagingRecord } from '@web/bankImport';

// Polyfill <dialog> modal methods for happy-dom
HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
};
HTMLDialogElement.prototype.close = function () {
    this.open = false;
};

function buildAdminImportFixture(): string {
    return `
        <div class="steps">
            <div class="step step-primary" id="progress-step-1">Банк и загрузка</div>
            <div class="step" id="progress-step-3">Маппинг колонок</div>
            <div class="step" id="progress-step-4">Обогащение</div>
        </div>
        <p id="statement-recognition"></p>

        <div id="step-1-bank-selection" style="display: block;">
            <select id="bank-selector">
                <option value="">-- Выберите банк --</option>
            </select>
            <button type="button" id="delete-bank-btn" style="display: none;">Удалить</button>

            <div id="staging-info-alert" style="display: none;">
                <span id="staging-info-text"></span>
                <button type="button" id="skip-to-enrichment-btn" style="display: none;">Перейти к обогащению</button>
            </div>

            <div id="upload-workspace" style="display: none;">
                <div id="upload-source-selector">
                    <input type="radio" name="upload-source" value="csv" checked />
                    <input type="radio" name="upload-source" value="google-sheets" />
                </div>
                <input type="checkbox" id="force-mapping-checkbox" />
                <div id="upload-source-csv">
                    <form id="upload-form">
                        <input type="file" id="csv-file" accept=".csv" />
                        <button type="submit" id="upload-btn">Загрузить и разобрать</button>
                    </form>
                </div>
                <div id="upload-source-google-sheets" style="display: none;">
                    <form id="upload-form-google-sheets">
                        <input type="url" id="google-sheets-url" />
                        <button type="submit" id="google-sheets-btn">Загрузить из Google Sheets</button>
                    </form>
                </div>
            </div>
        </div>

        <div id="step-3-mapping" style="display: none;">
            <button type="button" id="mapping-back-btn">← Назад</button>
            <select id="mapping-delimiter">
                <option value="auto" selected>Автоопределение</option>
                <option value=";">;</option>
                <option value=",">,</option>
            </select>
            <select id="mapping-date-format"><option value="">Авто</option></select>
            <select id="mapping-number-format"><option value="">Авто</option></select>
            <div id="delimiter-preview-status"></div>
            <table id="csv-preview-table">
                <thead id="csv-preview-thead"></thead>
                <tbody id="csv-preview-tbody"></tbody>
            </table>
            <table><tbody id="mapping-table-body"></tbody></table>
            <button type="button" id="save-mapping-btn">Сохранить и разобрать</button>
            <div id="mapping-result"></div>
        </div>

        <div id="step-4-enrichment" style="display: none;">
            <section id="bank-parse-report"></section>
            <button type="button" id="edit-mapping-btn">🔗 Маппинг колонок</button>
            <button type="button" id="ai-categorize-btn" disabled>Подобрать категории с ИИ</button>
            <span id="ai-categorize-status"></span>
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

        <dialog id="confirm-dialog">
            <h3 id="confirm-dialog-title">Подтверждение</h3>
            <p id="confirm-dialog-message"></p>
            <button id="confirm-dialog-yes">Да</button>
            <button id="confirm-dialog-no">Нет</button>
            <button id="confirm-dialog-backdrop">закрыть</button>
        </dialog>
    `;
}

function attachMockCsvFile(content = 'Date;Amount;Desc\n2026-11-01;-500;Кофе'): void {
    const fileInput = document.getElementById('csv-file') as HTMLInputElement;
    const file = new File([content], 'statement.csv', { type: 'text/csv' });
    Object.defineProperty(fileInput, 'files', {
        value: [file],
        configurable: true,
    });
}

describe('bankImportWizard (W2 2-screen workflow & modular contracts)', () => {
    beforeEach(() => {
        resetWorkflowState(false);
        document.body.innerHTML = buildAdminImportFixture();

        server.use(
            http.get('*/api/v1/import/banks', () =>
                HttpResponse.json([
                    { id: 1, code: 'tbank', name: 'Т-Банк' },
                    { id: 2, code: 'sber', name: 'Сбер' },
                ])
            ),
            http.get('*/api/v1/financial-centers', () =>
                HttpResponse.json([{ id: 10, name: 'Основная карта' }])
            ),
            http.get('*/api/v1/cost-centers', () =>
                HttpResponse.json([{ id: 20, name: 'Семья' }])
            ),
            http.get('*/api/v1/articles', () =>
                HttpResponse.json({
                    articles: [
                        { id: 30, name: 'Продукты', type: 'expense', is_active: true, parent_id: null },
                    ],
                })
            ),
            http.get('*/api/v1/staging', () => HttpResponse.json([]))
        );
    });

    it('preserves window.getImportAiStagingIds() and window.loadStagingTable(): Promise<void> contracts and guards null selectedBankId', async () => {
        await initBankImportPage();

        const win = window as unknown as {
            getImportAiStagingIds?: () => number[];
            loadStagingTable?: () => Promise<void>;
        };

        expect(typeof win.getImportAiStagingIds).toBe('function');
        expect(typeof win.loadStagingTable).toBe('function');

        let stagingCalls = 0;
        const records: StagingRecord[] = [
            {
                id: 101,
                bank_provider_id: 1,
                fact_date: '2026-11-01',
                amount_string: '-350',
                article_id: null,
                financial_center_id: null,
                already_imported: false,
            },
            {
                id: 102,
                bank_provider_id: 1,
                fact_date: '2026-11-01',
                amount_string: '-400',
                article_id: 30,
                financial_center_id: 10,
                already_imported: false,
            },
            {
                id: 103,
                bank_provider_id: 1,
                fact_date: '2026-11-01',
                amount_string: '0',
                amount_error: 'zero_after_truncation',
                article_id: null,
                financial_center_id: null,
                already_imported: false,
            },
            {
                id: 104,
                bank_provider_id: 1,
                fact_date: '2026-11-01',
                amount_string: '-120',
                article_id: null,
                financial_center_id: null,
                already_imported: true,
            },
        ];

        server.use(
            http.get('*/api/v1/staging', () => {
                stagingCalls += 1;
                return HttpResponse.json(records);
            })
        );

        // Guard: null selectedBankId exits early without network fetch
        const nullPromise = win.loadStagingTable!();
        expect(nullPromise).toBeInstanceOf(Promise);
        await nullPromise;
        expect(stagingCalls).toBe(0);
        expect(getState().stagingRecords).toEqual([]);

        // Active bank loads staging records and filters eligible AI IDs
        getState().selectedBankId = 1;
        await win.loadStagingTable!();
        expect(stagingCalls).toBe(1);
        expect(win.getImportAiStagingIds!()).toEqual([101]);
    });

    it('auto-parses CSV directly into Step 4 enrichment when a compatible saved mapping exists (W2 happy path)', async () => {
        let parseBody: Record<string, unknown> | null = null;
        let parsed = false;

        server.use(
            http.post('*/api/v1/import/upload', () =>
                HttpResponse.json({ file_id: 50, prior_imported_count: 2 })
            ),
            http.get('*/api/v1/import/files/50/analyze', () =>
                HttpResponse.json({
                    headers: ['Date', 'Amount', 'Desc'],
                    sample_rows: [{ Date: '2026-11-01', Amount: '-500', Desc: 'Кофе' }],
                    total_rows: 1,
                    delimiter: ';',
                })
            ),
            http.get('*/api/v1/import/mappings/1', () =>
                HttpResponse.json({
                    mapping_id: 7,
                    mapping: { fact_date: 'Date', amount: 'Amount', description: 'Desc' },
                })
            ),
            http.post('*/api/v1/import/files/50/parse', async ({ request }) => {
                parseBody = (await request.json()) as Record<string, unknown>;
                parsed = true;
                return HttpResponse.json({
                    total_rows: 1,
                    total_inserted: 1,
                    rejected_rows: [],
                    prior_imported_count: 2,
                });
            }),
            http.get('*/api/v1/staging', () =>
                HttpResponse.json(
                    parsed
                        ? [
                              {
                                  id: 201,
                                  bank_provider_id: 1,
                                  fact_date: '2026-11-01',
                                  amount_string: '-500',
                                  description: 'Кофе',
                                  article_id: null,
                                  financial_center_id: null,
                              },
                          ]
                        : []
                )
            )
        );

        await initBankImportPage();

        const bankSelect = document.getElementById('bank-selector') as HTMLSelectElement;
        bankSelect.value = '1';
        const bankPromise = onBankSelected();
        // Upload workspace is revealed synchronously upon selecting a bank
        expect(document.getElementById('upload-workspace')!.style.display).toBe('block');
        await bankPromise;

        attachMockCsvFile();
        await uploadCSV(new Event('submit', { cancelable: true }));

        expect(parseBody).toEqual({ mapping_id: 7 });
        expect(document.getElementById('step-1-bank-selection')!.style.display).toBe('none');
        expect(document.getElementById('step-3-mapping')!.style.display).toBe('none');
        expect(document.getElementById('step-4-enrichment')!.style.display).toBe('block');
        expect(document.getElementById('statement-recognition')!.textContent).toContain('2');
        expect(document.getElementById('bank-parse-report')!.textContent).toContain('Принято: 1 из 1');
    });

    it('falls back to Step 3 mapping on 404 saved mapping and completes save + parse in 1 click', async () => {
        let savedPayload: Record<string, unknown> | null = null;
        let parsedWithId: number | null = null;
        let parsed = false;

        server.use(
            http.post('*/api/v1/import/upload', () =>
                HttpResponse.json({ file_id: 51, prior_imported_count: 0 })
            ),
            http.get('*/api/v1/import/files/51/analyze', () =>
                HttpResponse.json({
                    headers: ['Дата', 'Сумма'],
                    sample_rows: [{ Дата: '01.11.2026', Сумма: '-900' }],
                    total_rows: 1,
                    delimiter: ';',
                })
            ),
            http.get('*/api/v1/import/mappings/1', () =>
                HttpResponse.json(
                    { detail: { default_mapping: { fact_date: 'Дата', amount: 'Сумма' } } },
                    { status: 404 }
                )
            ),
            http.get('*/api/v1/import/files/51/preview', () =>
                HttpResponse.json({
                    headers: ['Дата', 'Сумма'],
                    sample_rows: [{ Дата: '01.11.2026', Сумма: '-900' }],
                    total_rows: 1,
                    delimiter: ';',
                })
            ),
            http.post('*/api/v1/import/mappings', async ({ request }) => {
                savedPayload = (await request.json()) as Record<string, unknown>;
                return HttpResponse.json({
                    mapping_id: 15,
                    mapping: savedPayload.mapping,
                    transformations: savedPayload.transformations,
                });
            }),
            http.post('*/api/v1/import/files/51/parse', async ({ request }) => {
                const body = (await request.json()) as { mapping_id: number };
                parsedWithId = body.mapping_id;
                parsed = true;
                return HttpResponse.json({
                    total_rows: 1,
                    total_inserted: 1,
                    rejected_rows: [],
                });
            }),
            http.get('*/api/v1/staging', () =>
                HttpResponse.json(
                    parsed
                        ? [
                              {
                                  id: 301,
                                  bank_provider_id: 1,
                                  fact_date: '2026-11-01',
                                  amount_string: '-900',
                                  article_id: null,
                                  financial_center_id: null,
                              },
                          ]
                        : []
                )
            )
        );

        await initBankImportPage();

        (document.getElementById('bank-selector') as HTMLSelectElement).value = '1';
        await onBankSelected();

        attachMockCsvFile('Дата;Сумма\n01.11.2026;-900');
        await uploadCSV(new Event('submit', { cancelable: true }));

        expect(parsedWithId).toBeNull();
        expect(document.getElementById('step-3-mapping')!.style.display).toBe('block');
        expect(document.getElementById('step-4-enrichment')!.style.display).toBe('none');
        expect(document.getElementById('save-mapping-btn')!.textContent).toBe(
            'Сохранить и разобрать'
        );

        // 1-click Save & Parse
        await saveAndParseMapping();

        expect(savedPayload).not.toBeNull();
        expect(parsedWithId).toBe(15);
        expect(document.getElementById('step-3-mapping')!.style.display).toBe('none');
        expect(document.getElementById('step-4-enrichment')!.style.display).toBe('block');
    });

    it('falls back to Step 3 mapping when CSV headers are incompatible or force-mapping is checked, and returns to Screen 1 on Back', async () => {
        let parseCalls = 0;

        server.use(
            http.post('*/api/v1/import/upload', () =>
                HttpResponse.json({ file_id: 52, prior_imported_count: 0 })
            ),
            http.get('*/api/v1/import/files/52/analyze', () =>
                HttpResponse.json({
                    headers: ['Date', 'Amount', 'NewDesc'],
                    sample_rows: [{ Date: '2026-11-01', Amount: '-100', NewDesc: 'Такси' }],
                    total_rows: 1,
                    delimiter: ';',
                })
            ),
            http.get('*/api/v1/import/files/52/preview', () =>
                HttpResponse.json({
                    headers: ['Date', 'Amount', 'NewDesc'],
                    sample_rows: [{ Date: '2026-11-01', Amount: '-100', NewDesc: 'Такси' }],
                    total_rows: 1,
                    delimiter: ';',
                })
            ),
            http.get('*/api/v1/import/mappings/1', () =>
                HttpResponse.json({
                    mapping_id: 8,
                    // Optional mapped column `OldDesc` is missing from uploaded CSV headers
                    mapping: { fact_date: 'Date', amount: 'Amount', description: 'OldDesc' },
                })
            ),
            http.post('*/api/v1/import/files/52/parse', () => {
                parseCalls += 1;
                return HttpResponse.json({ total_rows: 1, total_inserted: 1 });
            })
        );

        await initBankImportPage();
        (document.getElementById('bank-selector') as HTMLSelectElement).value = '1';
        await onBankSelected();

        attachMockCsvFile('Date;Amount;NewDesc\n2026-11-01;-100;Такси');
        await uploadCSV(new Event('submit', { cancelable: true }));

        expect(parseCalls).toBe(0);
        expect(document.getElementById('step-3-mapping')!.style.display).toBe('block');

        // Back from mapping opened during upload returns to Screen 1
        backFromMapping();
        expect(document.getElementById('step-3-mapping')!.style.display).toBe('none');
        expect(document.getElementById('step-1-bank-selection')!.style.display).toBe('block');
        expect(document.getElementById('upload-workspace')!.style.display).toBe('block');

        // Fallback 3: Even when saved mapping matches headers, #force-mapping-checkbox routes to Step 3
        server.use(
            http.get('*/api/v1/import/mappings/1', () =>
                HttpResponse.json({
                    mapping_id: 9,
                    mapping: { fact_date: 'Date', amount: 'Amount', description: 'NewDesc' },
                })
            )
        );
        (document.getElementById('force-mapping-checkbox') as HTMLInputElement).checked = true;

        await uploadCSV(new Event('submit', { cancelable: true }));
        expect(parseCalls).toBe(0);
        expect(document.getElementById('step-3-mapping')!.style.display).toBe('block');

        // Delimiter mismatch (saved ',' vs analyzed ';') also falls back to Step 3 with 'auto' delimiter
        backFromMapping();
        (document.getElementById('force-mapping-checkbox') as HTMLInputElement).checked = false;
        server.use(
            http.get('*/api/v1/import/mappings/1', () =>
                HttpResponse.json({
                    mapping_id: 10,
                    mapping: { fact_date: 'Date', amount: 'Amount', description: 'NewDesc' },
                    transformations: { delimiter: ',' },
                })
            )
        );

        await uploadCSV(new Event('submit', { cancelable: true }));
        expect(parseCalls).toBe(0);
        expect(document.getElementById('step-3-mapping')!.style.display).toBe('block');
        expect((document.getElementById('mapping-delimiter') as HTMLSelectElement).value).toBe(
            'auto'
        );
    });

    it('opens mapping on demand from Step 4 enrichment without hitting /preview after temp file unlink and returns to enrichment', async () => {
        let previewCalls = 0;
        let parseCalls = 0;
        let saveCalls = 0;

        server.use(
            http.post('*/api/v1/import/upload', () => HttpResponse.json({ file_id: 60 })),
            http.get('*/api/v1/import/files/60/analyze', () =>
                HttpResponse.json({
                    headers: ['Date', 'Amount'],
                    sample_rows: [{ Date: '2026-11-01', Amount: '-200' }],
                    total_rows: 1,
                    delimiter: ';',
                })
            ),
            http.get('*/api/v1/import/files/60/preview', () => {
                previewCalls += 1;
                return HttpResponse.json({ detail: 'Temp file gone' }, { status: 404 });
            }),
            http.get('*/api/v1/import/mappings/1', () =>
                HttpResponse.json({
                    mapping_id: 11,
                    mapping: { fact_date: 'Date', amount: 'Amount' },
                })
            ),
            http.post('*/api/v1/import/mappings', () => {
                saveCalls += 1;
                return HttpResponse.json({
                    mapping_id: 11,
                    mapping: { fact_date: 'Date', amount: 'Amount' },
                });
            }),
            http.post('*/api/v1/import/files/60/parse', () => {
                parseCalls += 1;
                return HttpResponse.json({ total_rows: 1, total_inserted: 1, rejected_rows: [] });
            }),
            http.get('*/api/v1/staging', () =>
                HttpResponse.json([
                    {
                        id: 401,
                        bank_provider_id: 1,
                        fact_date: '2026-11-01',
                        amount_string: '-200',
                        article_id: null,
                        financial_center_id: null,
                    },
                ])
            )
        );

        await initBankImportPage();
        (document.getElementById('bank-selector') as HTMLSelectElement).value = '1';
        await onBankSelected();

        attachMockCsvFile('Date;Amount\n2026-11-01;-200');
        await uploadCSV(new Event('submit', { cancelable: true }));
        expect(parseCalls).toBe(1);
        expect(document.getElementById('step-4-enrichment')!.style.display).toBe('block');

        // Open mapping on-demand from Step 4
        await openMappingOnDemand('enrichment');
        expect(previewCalls).toBe(0);
        expect(document.getElementById('step-3-mapping')!.style.display).toBe('block');
        expect(document.getElementById('step-4-enrichment')!.style.display).toBe('none');
        expect(document.getElementById('save-mapping-btn')!.textContent).toBe('Сохранить маппинг');

        // Back button restores Step 4 enrichment
        backFromMapping();
        expect(document.getElementById('step-3-mapping')!.style.display).toBe('none');
        expect(document.getElementById('step-4-enrichment')!.style.display).toBe('block');

        // Re-open and click Save: saves mapping without re-calling /parse and returns to Step 4
        await openMappingOnDemand('enrichment');
        await saveAndParseMapping();
        expect(saveCalls).toBe(1);
        expect(parseCalls).toBe(1);
        expect(document.getElementById('step-4-enrichment')!.style.display).toBe('block');
    });

    it('drops stale staging check responses when user switches banks rapidly (R-07)', async () => {
        await initBankImportPage();

        let resolveFirstBankStaging!: () => void;
        let stagingCallIndex = 0;

        server.use(
            http.get('*/api/v1/staging', async () => {
                stagingCallIndex += 1;
                if (stagingCallIndex === 1) {
                    await new Promise<void>((resolve) => {
                        resolveFirstBankStaging = resolve;
                    });
                    return HttpResponse.json([
                        {
                            id: 501,
                            bank_provider_id: 1,
                            fact_date: '2026-11-01',
                            amount_string: '-100',
                            article_id: null,
                            financial_center_id: null,
                        },
                    ]);
                }
                return HttpResponse.json([]);
            })
        );

        const bankSelect = document.getElementById('bank-selector') as HTMLSelectElement;
        bankSelect.value = '1';
        const firstSwitch = onBankSelected();

        // Immediately switch to Bank 2 before Bank 1's staging response arrives
        bankSelect.value = '2';
        const secondSwitch = onBankSelected();
        await secondSwitch;

        resolveFirstBankStaging?.();
        await firstSwitch;

        expect(getState().selectedBankId).toBe(2);
        expect(document.getElementById('staging-info-alert')!.style.display).toBe('none');
    });

    it('cancels and ignores stale upload/analyze responses when switching banks or resetting workflow mid-flight (RVW-01)', async () => {
        await initBankImportPage();

        let resolveAnalyze!: () => void;
        let parseCalls = 0;

        server.use(
            http.post('*/api/v1/import/upload', () =>
                HttpResponse.json({ file_id: 70, prior_imported_count: 1 })
            ),
            http.get('*/api/v1/import/files/70/analyze', async () => {
                await new Promise<void>((resolve) => {
                    resolveAnalyze = resolve;
                });
                return HttpResponse.json({
                    headers: ['Date', 'Amount'],
                    sample_rows: [{ Date: '2026-11-01', Amount: '-500' }],
                    total_rows: 1,
                    delimiter: ';',
                });
            }),
            http.get('*/api/v1/import/mappings/2', () =>
                HttpResponse.json({
                    mapping_id: 99,
                    mapping: { fact_date: 'Date', amount: 'Amount' },
                })
            ),
            http.post('*/api/v1/import/files/70/parse', () => {
                parseCalls += 1;
                return HttpResponse.json({ total_rows: 1, total_inserted: 1, rejected_rows: [] });
            })
        );

        const bankSelect = document.getElementById('bank-selector') as HTMLSelectElement;
        bankSelect.value = '1';
        await onBankSelected();

        attachMockCsvFile('Date;Amount\n2026-11-01;-500');
        const uploadPromise = uploadCSV(new Event('submit', { cancelable: true }));

        // Wait a microtask tick so /upload resolves and /analyze enters in-flight wait
        await new Promise((resolve) => setTimeout(resolve, 10));

        // Switch to Bank 2 while Bank 1's /analyze is in flight
        bankSelect.value = '2';
        await onBankSelected();

        resolveAnalyze?.();
        await uploadPromise;

        expect(getState().selectedBankId).toBe(2);
        expect(getState().uploadedFileId).toBeNull();
        expect(getState().csvHeaders).toEqual([]);
        expect(parseCalls).toBe(0);
        expect(document.getElementById('step-3-mapping')!.style.display).toBe('none');
        expect(document.getElementById('step-4-enrichment')!.style.display).toBe('none');
        // Must not display a false 30s timeout notification on workflow cancellation
        const toastText = document.getElementById('notification-toast')?.textContent || '';
        expect(toastText).not.toContain('Превышено время ожидания');

        // Also verify resetWorkflow() mid-upload does not pop open Step 3 or leave stale state
        let resolveUpload!: () => void;
        server.use(
            http.post('*/api/v1/import/upload', async () => {
                await new Promise<void>((resolve) => {
                    resolveUpload = resolve;
                });
                return HttpResponse.json({ file_id: 71, prior_imported_count: 0 });
            })
        );

        const secondUpload = uploadCSV(new Event('submit', { cancelable: true }));
        resetWorkflow();
        resolveUpload?.();
        await secondUpload;

        expect(getState().selectedBankId).toBeNull();
        expect(getState().uploadedFileId).toBeNull();
        expect(document.getElementById('step-1-bank-selection')!.style.display).toBe('block');
        expect(document.getElementById('step-3-mapping')!.style.display).toBe('none');
    });

    it('does not inject or pre-select missing saved CSV columns in Step 3 mapping table (RVW-02)', async () => {
        let parseCalls = 0;
        let savedMappingPayload: Record<string, unknown> | null = null;

        server.use(
            http.post('*/api/v1/import/upload', () =>
                HttpResponse.json({ file_id: 80, prior_imported_count: 0 })
            ),
            http.get('*/api/v1/import/files/80/analyze', () =>
                HttpResponse.json({
                    headers: ['NewDate', 'Amount', 'NewDesc'],
                    sample_rows: [{ NewDate: '2026-11-01', Amount: '-300', NewDesc: 'Обед' }],
                    total_rows: 1,
                    delimiter: ';',
                })
            ),
            http.get('*/api/v1/import/files/80/preview', () =>
                HttpResponse.json({
                    headers: ['NewDate', 'Amount', 'NewDesc'],
                    sample_rows: [{ NewDate: '2026-11-01', Amount: '-300', NewDesc: 'Обед' }],
                    total_rows: 1,
                    delimiter: ';',
                })
            ),
            http.get('*/api/v1/import/mappings/1', () =>
                HttpResponse.json({
                    mapping_id: 12,
                    mapping: {
                        fact_date: 'OldDate',
                        amount: 'Amount',
                        description: 'OldDesc',
                    },
                })
            ),
            http.post('*/api/v1/import/mappings', async ({ request }) => {
                savedMappingPayload = (await request.json()) as Record<string, unknown>;
                return HttpResponse.json({
                    mapping_id: 12,
                    mapping: savedMappingPayload.mapping,
                    transformations: savedMappingPayload.transformations,
                });
            }),
            http.post('*/api/v1/import/files/80/parse', () => {
                parseCalls += 1;
                return HttpResponse.json({ total_rows: 1, total_inserted: 1, rejected_rows: [] });
            })
        );

        await initBankImportPage();
        (document.getElementById('bank-selector') as HTMLSelectElement).value = '1';
        await onBankSelected();

        attachMockCsvFile('NewDate;Amount;NewDesc\n2026-11-01;-300;Обед');
        await uploadCSV(new Event('submit', { cancelable: true }));

        expect(document.getElementById('step-3-mapping')!.style.display).toBe('block');

        const factDateSelect = document.getElementById('mapping-fact_date') as HTMLSelectElement;
        const amountSelect = document.getElementById('mapping-amount') as HTMLSelectElement;
        const descSelect = document.getElementById('mapping-description') as HTMLSelectElement;

        const factDateOptions = Array.from(factDateSelect.options).map((o) => o.value);
        expect(factDateOptions).toEqual(['', 'NewDate', 'Amount', 'NewDesc']);
        expect(factDateSelect.value).toBe('');
        expect(amountSelect.value).toBe('Amount');
        expect(descSelect.value).toBe('');

        // Missing required fact_date blocks saveAndParseMapping() until user selects NewDate
        await saveAndParseMapping();
        expect(savedMappingPayload).toBeNull();
        expect(parseCalls).toBe(0);
        expect(document.getElementById('notification-toast')?.textContent).toContain(
            'Обязательные поля'
        );

        factDateSelect.value = 'NewDate';
        descSelect.value = 'NewDesc';
        await saveAndParseMapping();
        expect(parseCalls).toBe(1);
    });

    it('extracts live FastAPI nested 404 default_mapping and preserves compatible selections across delimiter change (RVW-02)', async () => {
        server.use(
            http.post('*/api/v1/import/upload', () =>
                HttpResponse.json({ file_id: 81, prior_imported_count: 0 })
            ),
            http.get('*/api/v1/import/files/81/analyze', () =>
                HttpResponse.json({
                    headers: ['Дата,Сумма,Комментарий'],
                    sample_rows: [{ 'Дата,Сумма,Комментарий': '01.11.2026,-450,Метро' }],
                    total_rows: 1,
                    delimiter: ';',
                })
            ),
            http.get('*/api/v1/import/mappings/1', () =>
                HttpResponse.json(
                    {
                        detail: {
                            message: {
                                message: 'No saved mapping found',
                                default_mapping: {
                                    fact_date: 'Дата',
                                    amount: 'Сумма',
                                },
                            },
                            status_code: 404,
                        },
                    },
                    { status: 404 }
                )
            ),
            http.get('*/api/v1/import/files/81/preview', ({ request }) => {
                const url = new URL(request.url);
                const delimiter = url.searchParams.get('delimiter');
                if (delimiter === ',') {
                    return HttpResponse.json({
                        headers: ['Дата', 'Сумма', 'Комментарий'],
                        sample_rows: [
                            { Дата: '01.11.2026', Сумма: '-450', Комментарий: 'Метро' },
                        ],
                        total_rows: 1,
                        delimiter: ',',
                    });
                }
                return HttpResponse.json({
                    headers: ['Дата,Сумма,Комментарий'],
                    sample_rows: [{ 'Дата,Сумма,Комментарий': '01.11.2026,-450,Метро' }],
                    total_rows: 1,
                    delimiter: ';',
                });
            })
        );

        await initBankImportPage();
        (document.getElementById('bank-selector') as HTMLSelectElement).value = '1';
        await onBankSelected();

        attachMockCsvFile('Дата,Сумма,Комментарий\n01.11.2026,-450,Метро');
        await uploadCSV(new Event('submit', { cancelable: true }));

        expect(document.getElementById('step-3-mapping')!.style.display).toBe('block');
        // Under initial wrong delimiter ';', 'Дата' and 'Сумма' are not present yet
        expect((document.getElementById('mapping-fact_date') as HTMLSelectElement).value).toBe('');
        expect((document.getElementById('mapping-amount') as HTMLSelectElement).value).toBe('');

        // Switching delimiter to ',' reveals ['Дата', 'Сумма', 'Комментарий'] and applies preserved default_mapping
        const delimiterSelect = document.getElementById('mapping-delimiter') as HTMLSelectElement;
        delimiterSelect.value = ',';
        await onDelimiterChange();

        expect((document.getElementById('mapping-fact_date') as HTMLSelectElement).value).toBe(
            'Дата'
        );
        expect((document.getElementById('mapping-amount') as HTMLSelectElement).value).toBe(
            'Сумма'
        );

        // User picks 'Комментарий' for description, then switches back to ';' -> incompatible columns drop cleanly
        (document.getElementById('mapping-description') as HTMLSelectElement).value = 'Комментарий';
        delimiterSelect.value = ';';
        await onDelimiterChange();

        expect((document.getElementById('mapping-fact_date') as HTMLSelectElement).value).toBe('');
        expect((document.getElementById('mapping-description') as HTMLSelectElement).value).toBe(
            ''
        );
    });

    it('unwraps structured backend error_handler and validation_error_handler envelopes without [object Object] (RVW-03)', async () => {
        document.body.insertAdjacentHTML(
            'beforeend',
            `<form id="create-bank-form">
                <input id="new-bank-code" value="bad" />
                <input id="new-bank-name" value="Bad Bank" />
            </form>`
        );

        server.use(
            http.post('*/api/v1/import/upload', () =>
                HttpResponse.json(
                    {
                        detail: {
                            message: 'Некорректный CSV-заголовок',
                            status_code: 400,
                        },
                    },
                    { status: 400 }
                )
            ),
            http.post('*/api/v1/import/banks', () =>
                HttpResponse.json(
                    {
                        detail: {
                            message: 'Validation error',
                            errors: [{ field: 'code', message: 'Банк с таким кодом уже существует' }],
                        },
                    },
                    { status: 422 }
                )
            )
        );

        await initBankImportPage();
        (document.getElementById('bank-selector') as HTMLSelectElement).value = '1';
        await onBankSelected();

        attachMockCsvFile('broken');
        await uploadCSV(new Event('submit', { cancelable: true }));

        const uploadToast = document.getElementById('notification-toast')?.textContent || '';
        expect(uploadToast).toContain('Некорректный CSV-заголовок');
        expect(uploadToast).not.toContain('[object Object]');

        await createBank(new Event('submit', { cancelable: true }));
        const bankToast = document.getElementById('notification-toast')?.textContent || '';
        expect(bankToast).toContain('Банк с таким кодом уже существует');
        expect(bankToast).not.toContain('[object Object]');
    });
});
