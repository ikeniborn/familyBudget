/**
 * AI import assist (phase 4 of ai-assisted-transaction-input).
 *
 * On the import page (/admin/import) the "Подобрать категории с ИИ" button asks
 * POST /api/v1/ai/categorize-import for article suggestions covering the
 * eligible rows in the current preview, applies the high-confidence ones via
 * the normal PATCH /api/v1/staging/{id}, and reports the rest for manual
 * choice. Concurrent manual row edits made while the AI request or prior PATCHes
 * are in flight are detected and skipped (`R-07`). Import itself still goes
 * through the usual confirmation step, and a missing/failed AI never blocks it.
 */

export interface CategorySuggestion {
    staging_id: number;
    article_id: number;
    article_path: string;
    confidence: 'high' | 'low';
}

export interface CategorizeResponse {
    suggestions: CategorySuggestion[];
    processed: number;
    unmatched: number;
}

declare global {
    interface Window {
        getImportAiStagingIds(): number[];
        loadStagingTable(): Promise<void>;
        getImportRowMutationSeq?: (stagingId: number) => number;
        isImportRowAiEligible?: (stagingId: number) => boolean;
    }
}

const STATUS_URL = '/api/v1/ai/status';
const CATEGORIZE_URL = '/api/v1/ai/categorize-import';
const PENDING_STATUS_TEXT = 'Подбираю категории…';
const SESSION_EPOCH_STRIDE = 1000000;

/** Backend error envelope is {"detail": {"message": ...}} (APIException)
 *  or {"detail": "..."} (plain FastAPI); extract a human-readable string. */
function extractErrorMessage(body: unknown, status: number): string {
    if (body && typeof body === 'object') {
        const detail = (body as { detail?: unknown }).detail;
        if (detail && typeof detail === 'object') {
            const message = (detail as { message?: unknown }).message;
            if (typeof message === 'string' && message) {
                return message;
            }
        }
        if (typeof detail === 'string' && detail) {
            return detail;
        }
        const message = (body as { message?: unknown }).message;
        if (typeof message === 'string' && message) {
            return message;
        }
    }
    return `Ошибка ${status}`;
}

function setStatus(message: string, isError = false): void {
    const status = document.getElementById('ai-categorize-status');
    if (status) {
        status.textContent = message;
        status.className = isError
            ? 'text-xs text-error'
            : 'text-xs text-base-content/70';
    }
}

async function applySuggestion(suggestion: CategorySuggestion): Promise<boolean> {
    try {
        const response = await fetch(`/api/v1/staging/${suggestion.staging_id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ article_id: suggestion.article_id }),
        });
        return response.ok;
    } catch {
        return false;
    }
}

function readRowMutationSeq(stagingId: number): number {
    if (typeof window.getImportRowMutationSeq === 'function') {
        return window.getImportRowMutationSeq(stagingId);
    }
    return 0;
}

function readSessionEpoch(anchorStagingId: number): number {
    return Math.floor(readRowMutationSeq(anchorStagingId) / SESSION_EPOCH_STRIDE);
}

function clearPendingStatusIfStale(): void {
    const status = document.getElementById('ai-categorize-status');
    if (status && status.textContent === PENDING_STATUS_TEXT) {
        status.textContent = '';
        status.className = 'text-xs text-base-content/70';
    }
}

function isStep4EnrichmentHidden(): boolean {
    const step4 = document.getElementById('step-4-enrichment');
    return (
        step4 !== null &&
        (step4.style.display === 'none' || step4.classList.contains('hidden'))
    );
}

function isRowStillEligible(stagingId: number, baselineSeq: Map<number, number>): boolean {
    if (!baselineSeq.has(stagingId)) {
        return false;
    }
    const expectedSeq = baselineSeq.get(stagingId);
    if (readRowMutationSeq(stagingId) !== expectedSeq) {
        return false;
    }
    if (typeof window.isImportRowAiEligible === 'function') {
        return window.isImportRowAiEligible(stagingId);
    }
    return true;
}

export async function categorize(button: HTMLButtonElement): Promise<void> {
    const stagingIds = window.getImportAiStagingIds();
    if (stagingIds.length === 0) {
        setStatus('В текущем отборе нет строк для подбора категории');
        return;
    }

    const anchorStagingId = stagingIds[0];
    const initialEpoch = readSessionEpoch(anchorStagingId);
    const isSessionStale = (): boolean => readSessionEpoch(anchorStagingId) !== initialEpoch;

    const baselineSeq = new Map<number, number>();
    for (const id of stagingIds) {
        baselineSeq.set(id, readRowMutationSeq(id));
    }

    button.disabled = true;
    setStatus(PENDING_STATUS_TEXT);
    try {
        const response = await fetch(CATEGORIZE_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ staging_ids: stagingIds }),
        });
        if (isSessionStale()) {
            clearPendingStatusIfStale();
            return;
        }
        if (!response.ok) {
            const body: unknown = await response.json().catch(() => ({}));
            if (isSessionStale()) {
                clearPendingStatusIfStale();
                return;
            }
            setStatus(extractErrorMessage(body, response.status), true);
            return;
        }
        const data = (await response.json()) as CategorizeResponse;
        if (isSessionStale()) {
            clearPendingStatusIfStale();
            return;
        }
        if (data.processed === 0) {
            setStatus('Нет строк без категории');
            return;
        }

        const high = data.suggestions.filter((s) => s.confidence === 'high');
        const low = data.suggestions.length - high.length;
        let applied = 0;
        let skippedManual = 0;

        for (const suggestion of high) {
            if (isSessionStale()) {
                clearPendingStatusIfStale();
                return;
            }
            if (!isRowStillEligible(suggestion.staging_id, baselineSeq)) {
                skippedManual += 1;
                continue;
            }
            const ok = await applySuggestion(suggestion);
            if (isSessionStale()) {
                clearPendingStatusIfStale();
                return;
            }
            if (ok) {
                applied += 1;
            }
        }

        const failedCount = high.length - applied - skippedManual;
        const parts = [
            `Рекомендации: ${data.suggestions.length} из ${data.processed}`,
            `применено: ${applied}`,
        ];
        if (skippedManual > 0) {
            parts.push(`пропущено (изменено вручную): ${skippedManual}`);
        }
        if (failedCount > 0) {
            parts.push(`не удалось сохранить: ${failedCount}`);
        }
        if (low > 0) {
            parts.push(`неуверенных (проверь вручную): ${low}`);
        }
        if (data.unmatched > 0) {
            parts.push(`не распознано: ${data.unmatched}`);
        }
        setStatus(parts.join(' · '));

        if (applied > 0 && !isSessionStale() && !isStep4EnrichmentHidden()) {
            await window.loadStagingTable();
        }
    } catch {
        if (isSessionStale()) {
            clearPendingStatusIfStale();
        } else {
            setStatus('Сеть недоступна — попробуйте позже', true);
        }
    } finally {
        button.disabled = false;
    }
}

export async function initAiImportAssist(): Promise<void> {
    const button = document.getElementById('ai-categorize-btn') as
        | HTMLButtonElement
        | null;
    if (!button) {
        return;
    }
    try {
        const response = await fetch(STATUS_URL);
        if (!response.ok) throw new Error('Status unavailable');
        const status = (await response.json()) as { enabled: boolean; text: boolean };
        if (!status.text) {
            setStatus(status.enabled ? 'Текстовая модель не настроена' : 'ИИ выключен в настройках');
            document.getElementById('ai-categorize-settings')?.removeAttribute('hidden');
            return;
        }
        button.disabled = false;
        setStatus('');
        button.addEventListener('click', () => {
            void categorize(button);
        });
    } catch {
        setStatus('Не удалось проверить доступность ИИ', true);
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
        void initAiImportAssist();
    });
} else {
    void initAiImportAssist();
}
