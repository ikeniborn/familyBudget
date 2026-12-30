/**
 * Unit tests for AI Import Assist (`frontend/web/static/js/aiImportAssist/index.ts`)
 * and its cross-bundle `R-07` concurrent manual edit guard with `bankImport`.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { http, HttpResponse } from 'msw';
import { server } from '../../setup/msw';
import {
    bumpRowMutationSeq,
    getState,
    registerWindowExports,
    resetWorkflowState,
} from '@web/bankImport';
import type { StagingRecord } from '@web/bankImport';
import { categorize, initAiImportAssist } from '@web/aiImportAssist';

function buildAiAssistFixture(): string {
    return `
        <button type="button" id="ai-categorize-btn" disabled>Подобрать категории с ИИ</button>
        <span id="ai-categorize-status">Проверяем доступность ИИ…</span>
        <a id="ai-categorize-settings" href="/admin/ai-settings" hidden>Настройки ИИ</a>
        <div id="step-1-bank-selection"></div>
        <div id="step-3-mapping"></div>
        <div id="step-4-enrichment">
            <table><tbody id="staging-table-body"></tbody></table>
        </div>
    `;
}

describe('aiImportAssist (status lifecycle & R-07 concurrent manual edit guard)', () => {
    beforeEach(() => {
        resetWorkflowState(false);
        document.body.innerHTML = buildAiAssistFixture();
        registerWindowExports();
    });

    it('disables AI button with status message and reveals settings link when AI text model is disabled, and enables button when ready', async () => {
        server.use(
            http.get('*/api/v1/ai/status', () =>
                HttpResponse.json({ enabled: false, text: false })
            )
        );

        await initAiImportAssist();

        const btn = document.getElementById('ai-categorize-btn') as HTMLButtonElement;
        const status = document.getElementById('ai-categorize-status')!;
        const settingsLink = document.getElementById('ai-categorize-settings')!;

        expect(btn.disabled).toBe(true);
        expect(status.textContent).toBe('ИИ выключен в настройках');
        expect(settingsLink.hasAttribute('hidden')).toBe(false);

        // Re-initialize when AI text model is enabled and configured
        document.body.innerHTML = buildAiAssistFixture();
        server.use(
            http.get('*/api/v1/ai/status', () =>
                HttpResponse.json({ enabled: true, text: true })
            )
        );

        await initAiImportAssist();
        const readyBtn = document.getElementById('ai-categorize-btn') as HTMLButtonElement;
        expect(readyBtn.disabled).toBe(false);
        expect(document.getElementById('ai-categorize-status')!.textContent).toBe('');
    });

    it('skips concurrently manually edited rows during sequential PATCH while applying unedited high-confidence rows and reporting low-confidence ones (R-07)', async () => {
        const rows: StagingRecord[] = [
            {
                id: 101,
                bank_provider_id: 1,
                fact_date: '2026-11-22',
                amount_string: '-450',
                description: 'Магнит',
                article_id: null,
                financial_center_id: 10,
            },
            {
                id: 102,
                bank_provider_id: 1,
                fact_date: '2026-11-22',
                amount_string: '-300',
                description: 'Яндекс Такси',
                article_id: null,
                financial_center_id: 10,
            },
            {
                id: 103,
                bank_provider_id: 1,
                fact_date: '2026-11-22',
                amount_string: '-150',
                description: 'Неизвестный ИП',
                article_id: null,
                financial_center_id: 10,
            },
        ];

        const state = getState();
        state.selectedBankId = 1;
        state.stagingRecords = rows;
        state.filteredRecords = [...rows];

        const patchedRows: Array<{ id: number; article_id: number | null }> = [];
        let stagingReloadCount = 0;

        server.use(
            http.post('*/api/v1/ai/categorize-import', () =>
                HttpResponse.json({
                    processed: 3,
                    unmatched: 0,
                    suggestions: [
                        {
                            staging_id: 101,
                            article_id: 30,
                            article_path: 'Питание › Продукты',
                            confidence: 'high',
                        },
                        {
                            staging_id: 102,
                            article_id: 31,
                            article_path: 'Транспорт › Такси',
                            confidence: 'high',
                        },
                        {
                            staging_id: 103,
                            article_id: 32,
                            article_path: 'Прочее',
                            confidence: 'low',
                        },
                    ],
                })
            ),
            http.patch('*/api/v1/staging/:id', async ({ params, request }) => {
                const id = Number(params.id);
                const body = (await request.json()) as { article_id: number | null };
                patchedRows.push({ id, article_id: body.article_id });

                const target = rows.find((r) => r.id === id);
                if (target) {
                    target.article_id = body.article_id;
                }

                // Simulate user manually picking category 99 on row 102 while row 101's AI PATCH is in flight
                if (id === 101) {
                    bumpRowMutationSeq(102);
                    rows[1].article_id = 99;
                }

                return HttpResponse.json({ message: 'Updated' });
            }),
            http.get('*/api/v1/staging', () => {
                stagingReloadCount += 1;
                return HttpResponse.json(rows);
            })
        );

        const btn = document.getElementById('ai-categorize-btn') as HTMLButtonElement;
        btn.disabled = false;

        await categorize(btn);

        // Row 101 applied; row 102 skipped due to concurrent manual edit; row 103 skipped due to low confidence
        expect(patchedRows).toEqual([{ id: 101, article_id: 30 }]);
        expect(rows[1].article_id).toBe(99);
        expect(stagingReloadCount).toBe(1);
        expect(btn.disabled).toBe(false);

        const statusText = document.getElementById('ai-categorize-status')!.textContent || '';
        expect(statusText).toContain('Рекомендации: 3 из 3');
        expect(statusText).toContain('применено: 1');
        expect(statusText).toContain('пропущено (изменено вручную): 1');
        expect(statusText).toContain('неуверенных (проверь вручную): 1');
    });

    it('exits early without network call when getImportAiStagingIds() returns no eligible rows', async () => {
        let categorizeCalls = 0;
        server.use(
            http.post('*/api/v1/ai/categorize-import', () => {
                categorizeCalls += 1;
                return HttpResponse.json({ processed: 0, unmatched: 0, suggestions: [] });
            })
        );

        const btn = document.getElementById('ai-categorize-btn') as HTMLButtonElement;
        await categorize(btn);

        expect(categorizeCalls).toBe(0);
        expect(document.getElementById('ai-categorize-status')!.textContent).toBe(
            'В текущем отборе нет строк для подбора категории'
        );
    });

    it('aborts silently without stale status or table reload when workflow session epoch changes mid-flight (RVW-05)', async () => {
        const rows: StagingRecord[] = [
            {
                id: 201,
                bank_provider_id: 1,
                fact_date: '2026-11-22',
                amount_string: '-450',
                description: 'Магнит',
                article_id: null,
                financial_center_id: 10,
            },
            {
                id: 202,
                bank_provider_id: 1,
                fact_date: '2026-11-22',
                amount_string: '-300',
                description: 'Яндекс Такси',
                article_id: null,
                financial_center_id: 10,
            },
        ];

        const state = getState();
        state.selectedBankId = 1;
        state.stagingRecords = rows;
        state.filteredRecords = [...rows];

        const patchedIds: number[] = [];
        let stagingReloadCount = 0;

        server.use(
            http.post('*/api/v1/ai/categorize-import', () =>
                HttpResponse.json({
                    processed: 2,
                    unmatched: 0,
                    suggestions: [
                        {
                            staging_id: 201,
                            article_id: 30,
                            article_path: 'Питание › Продукты',
                            confidence: 'high',
                        },
                        {
                            staging_id: 202,
                            article_id: 31,
                            article_path: 'Транспорт › Такси',
                            confidence: 'high',
                        },
                    ],
                })
            ),
            http.patch('*/api/v1/staging/:id', ({ params }) => {
                const id = Number(params.id);
                patchedIds.push(id);
                if (id === 201) {
                    // User switches bank / resets workflow while first AI PATCH is in flight
                    resetWorkflowState(true);
                }
                return HttpResponse.json({ message: 'Updated' });
            }),
            http.get('*/api/v1/staging', () => {
                stagingReloadCount += 1;
                return HttpResponse.json([]);
            })
        );

        const btn = document.getElementById('ai-categorize-btn') as HTMLButtonElement;
        btn.disabled = false;

        await categorize(btn);

        expect(patchedIds).toEqual([201]);
        expect(stagingReloadCount).toBe(0);
        expect(document.getElementById('ai-categorize-status')!.textContent).toBe('');
        expect(btn.disabled).toBe(false);
    });

    it('skips loadStagingTable step-hijack when #step-4-enrichment is hidden during AI categorization (RVW-05)', async () => {
        const rows: StagingRecord[] = [
            {
                id: 301,
                bank_provider_id: 1,
                fact_date: '2026-11-22',
                amount_string: '-450',
                description: 'Лента',
                article_id: null,
                financial_center_id: 10,
            },
        ];

        const state = getState();
        state.selectedBankId = 1;
        state.stagingRecords = rows;
        state.filteredRecords = [...rows];

        let stagingReloadCount = 0;
        const step4 = document.getElementById('step-4-enrichment') as HTMLElement;

        server.use(
            http.post('*/api/v1/ai/categorize-import', () =>
                HttpResponse.json({
                    processed: 1,
                    unmatched: 0,
                    suggestions: [
                        {
                            staging_id: 301,
                            article_id: 30,
                            article_path: 'Питание › Продукты',
                            confidence: 'high',
                        },
                    ],
                })
            ),
            http.patch('*/api/v1/staging/:id', () => {
                // User navigated to Step 3 column mapping while AI PATCH was running
                step4.style.display = 'none';
                return HttpResponse.json({ message: 'Updated' });
            }),
            http.get('*/api/v1/staging', () => {
                stagingReloadCount += 1;
                return HttpResponse.json(rows);
            })
        );

        const btn = document.getElementById('ai-categorize-btn') as HTMLButtonElement;
        btn.disabled = false;

        await categorize(btn);

        expect(stagingReloadCount).toBe(0);
        expect(step4.style.display).toBe('none');
        expect(document.getElementById('ai-categorize-status')!.textContent).toContain(
            'применено: 1'
        );
        expect(btn.disabled).toBe(false);
    });
});
