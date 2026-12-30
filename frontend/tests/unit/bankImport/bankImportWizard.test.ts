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
    getState,
    initBankImportPage,
    onBankSelected,
    openMappingOnDemand,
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
            <div id="stat-total">0</div>
            <div id="stat-filtered">0</div>
            <div id="stat-selected">0</div>
            <div id="stat-ready">0</div>

            <aside id="filter-sidebar" class="filter-sidebar collapsed">
                <input type="checkbox" id="sidebar-select-all" />
                <button type="button" id="execute-import-btn" disabled>
                    <span>Импортировать (<span id="import-selection-count">0</span>)</span>
                </button>
                <button type="button" id="filter-toggle" aria-expanded="false">Фильтры</button>
                <div id="enrichment-filters">
                    <input type="text" id="filter-search" />
                    <select id="filter-csv-cat"><option value="">Все категории</option></select>
                    <select id="filter-status"><option value="">Все записи</option></select>
                    <div id="active-filters"></div>
                    <div id="bulk-filtered-panel" style="display: none;">
                        <span id="bulk-filtered-count">0</span>
                        <select id="bulk-filtered-type">
                            <option value="">-- Не менять --</option>
                            <option value="expense">Расход</option>
                        </select>
                        <select id="bulk-filtered-article"><option value="">-- Не менять --</option></select>
                        <select id="bulk-filtered-fc"><option value="">-- Не менять --</option></select>
                        <select id="bulk-filtered-cc"><option value="">-- Не менять --</option></select>
                    </div>
                </div>
            </aside>

            <table id="staging-table">
                <thead>
                    <tr>
                        <th><input type="checkbox" id="header-select-all" /></th>
                    </tr>
                </thead>
                <tbody id="staging-table-body"></tbody>
            </table>

            <div id="spreadsheet-status-bar">
                <span id="status-selected-cells">0 ячеек</span>
                <span id="status-filled-count">0 / 0</span>
                <span id="status-ready-count">0</span>
                <div id="status-last-action"></div>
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
});
