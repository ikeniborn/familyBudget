/**
 * Bank Import Wizard & Enrichment Workspace — Shared UI Helpers & Reference Data Loaders
 */

import { getState } from './state';
import type {
    Article,
    ArticleTreeNode,
    CostCenter,
    FinancialCenter,
    NotificationType,
    ParseResponse,
    UploadResponse,
} from './types';

export const BANK_ROW_REASONS: Record<string, string> = {
    missing_column: 'нет обязательного столбца',
    missing_value: 'не заполнено обязательное поле',
    invalid_date: 'неверная дата',
    invalid_amount: 'неверная сумма',
    zero_after_truncation: 'после отсечения копеек сумма равна нулю',
    amount_out_of_range: 'сумма вне допустимого диапазона',
    already_imported: 'строка уже импортирована',
};

export function priorImportNotice(result: UploadResponse | ParseResponse): string {
    const count = result.prior_imported_count ?? 0;
    return count > 0
        ? `Эта выписка уже импортировалась. Ранее сохранено строк: ${count}.`
        : '';
}

export function renderParseReport(result: ParseResponse): void {
    const report = document.getElementById('bank-parse-report');
    if (!report) return;

    const rejected = result.rejected_rows || [];
    const summary = document.createElement('p');
    summary.textContent = `Принято: ${result.total_inserted} из ${result.total_rows}. Отклонено: ${rejected.length}. ${priorImportNotice(result)}`;
    report.replaceChildren(summary);

    if (rejected.length > 0) {
        const details = document.createElement('details');
        (details as HTMLElement & { open: boolean }).open = true;
        const label = document.createElement('summary');
        label.textContent = 'Отклонённые строки';
        const list = document.createElement('ul');
        list.className = 'max-h-48 overflow-auto';
        for (const { source_row, reason } of rejected) {
            const item = document.createElement('li');
            item.textContent = `Строка ${source_row}: ${BANK_ROW_REASONS[reason] || reason}`;
            list.append(item);
        }
        details.append(label, list);
        report.append(details);
    }
}

export function bankAmountLabel(
    value: string | number | null | undefined,
    signed = false
): string {
    const raw = value ?? '';
    const label = String(raw).replace('.', ',').replace(/^-/, '−');
    return signed && Number(raw) > 0 ? `+${label}` : label;
}

export function formatAmount(amount: number): string {
    return new Intl.NumberFormat('ru-RU', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    }).format(amount);
}

export function updateProgressIndicator(currentStep: number): void {
    for (let i = 1; i <= 4; i++) {
        const step = document.getElementById(`progress-step-${i}`);
        if (!step) continue;
        if (i <= currentStep) {
            step.classList.add('step-primary');
        } else {
            step.classList.remove('step-primary');
        }
    }
}

export function showNotification(
    message: string,
    type: NotificationType = 'info'
): HTMLDivElement {
    const alertClass =
        type === 'error'
            ? 'alert-error'
            : type === 'success'
              ? 'alert-success'
              : type === 'warning'
                ? 'alert-warning'
                : 'alert-info';

    const existingNotification = document.getElementById('notification-toast');
    if (existingNotification) {
        existingNotification.remove();
    }

    const toast = document.createElement('div');
    toast.id = 'notification-toast';
    toast.className = `alert ${alertClass} fixed top-4 right-4 z-[9999] max-w-md shadow-lg flex items-center gap-3`;

    if (type === 'loading') {
        const spinner = document.createElement('span');
        spinner.className = 'loading loading-spinner loading-md';
        toast.appendChild(spinner);
    }
    const messageSpan = document.createElement('span');
    messageSpan.textContent = String(message ?? '');
    toast.appendChild(messageSpan);

    document.body.appendChild(toast);

    if (type !== 'loading') {
        setTimeout(() => {
            if (toast && toast.parentNode) {
                toast.remove();
            }
        }, 5000);
    }

    return toast;
}

export function showConfirmDialog(
    message: string,
    title = 'Подтверждение'
): Promise<boolean> {
    return new Promise((resolve) => {
        const modal = document.getElementById('confirm-dialog') as HTMLDialogElement | null;
        const titleEl = document.getElementById('confirm-dialog-title');
        const messageEl = document.getElementById('confirm-dialog-message');
        const yesBtn = document.getElementById('confirm-dialog-yes');
        const noBtn = document.getElementById('confirm-dialog-no');
        const backdrop = document.getElementById('confirm-dialog-backdrop');

        if (!modal || !titleEl || !messageEl || !yesBtn || !noBtn || !backdrop) {
            resolve(confirm(message));
            return;
        }

        titleEl.textContent = title;
        messageEl.textContent = message;

        const newYesBtn = yesBtn.cloneNode(true) as HTMLButtonElement;
        const newNoBtn = noBtn.cloneNode(true) as HTMLButtonElement;
        const newBackdrop = backdrop.cloneNode(true) as HTMLButtonElement;
        yesBtn.parentNode?.replaceChild(newYesBtn, yesBtn);
        noBtn.parentNode?.replaceChild(newNoBtn, noBtn);
        backdrop.parentNode?.replaceChild(newBackdrop, backdrop);

        newYesBtn.addEventListener('click', () => {
            modal.close();
            resolve(true);
        });

        newNoBtn.addEventListener('click', () => {
            modal.close();
            resolve(false);
        });

        newBackdrop.addEventListener('click', () => {
            modal.close();
            resolve(false);
        });

        modal.showModal();
    });
}

export function extractApiErrorMessage(payload: unknown, fallback: string): string {
    if (!payload || typeof payload !== 'object') {
        return fallback;
    }

    const rawDetail = (payload as { detail?: unknown }).detail;
    if (typeof rawDetail === 'string' && rawDetail.trim()) {
        return rawDetail;
    }

    if (Array.isArray(rawDetail)) {
        const messages = rawDetail
            .map((item) => {
                if (!item || typeof item !== 'object') return '';
                const msg =
                    (item as { msg?: unknown; message?: unknown }).msg ??
                    (item as { message?: unknown }).message;
                return typeof msg === 'string' ? msg.trim() : '';
            })
            .filter(Boolean);
        if (messages.length > 0) {
            return messages.join('; ');
        }
    }

    if (rawDetail && typeof rawDetail === 'object') {
        const detailObj = rawDetail as {
            message?: unknown;
            msg?: unknown;
            errors?: unknown;
        };

        if (Array.isArray(detailObj.errors)) {
            const fieldMessages = detailObj.errors
                .map((item) => {
                    if (!item || typeof item !== 'object') return '';
                    const msg =
                        (item as { message?: unknown; msg?: unknown }).message ??
                        (item as { msg?: unknown }).msg;
                    return typeof msg === 'string' ? msg.trim() : '';
                })
                .filter(Boolean);
            if (fieldMessages.length > 0) {
                return fieldMessages.join('; ');
            }
        }

        if (typeof detailObj.message === 'string' && detailObj.message.trim()) {
            return detailObj.message;
        }

        if (detailObj.message && typeof detailObj.message === 'object') {
            const nestedMsg = (detailObj.message as { message?: unknown }).message;
            if (typeof nestedMsg === 'string' && nestedMsg.trim()) {
                return nestedMsg;
            }
        }

        if (typeof detailObj.msg === 'string' && detailObj.msg.trim()) {
            return detailObj.msg;
        }
    }

    const topMessage = (payload as { message?: unknown }).message;
    if (typeof topMessage === 'string' && topMessage.trim()) {
        return topMessage;
    }

    return fallback;
}

export function translateImportError(message: string): string {
    const assignBothMatch = message.match(/Assign category and account to staging record (\d+)/);
    if (assignBothMatch) {
        return `Запись #${assignBothMatch[1]}: не выбраны категория и счёт. Назначьте категорию и счёт перед импортом.`;
    }

    const articleMatch = message.match(/Staging record (\d+) missing article_id/);
    if (articleMatch) {
        return `Запись #${articleMatch[1]}: не выбрана категория. Назначьте категорию перед импортом.`;
    }

    const fcMatch = message.match(/Staging record (\d+) missing financial_center_id/);
    if (fcMatch) {
        return `Запись #${fcMatch[1]}: не выбран счет. Назначьте счет перед импортом.`;
    }

    const amountMatch = message.match(/Invalid amount format '([^']+)' in record (\d+)/);
    if (amountMatch) {
        return `Запись #${amountMatch[2]}: неверный формат суммы "${amountMatch[1]}".`;
    }

    const notFoundMatch = message.match(
        /Some staging records not found\. Requested: (\d+), Found: (\d+)/
    );
    if (notFoundMatch) {
        return `Некоторые записи не найдены. Запрошено: ${notFoundMatch[1]}, найдено: ${notFoundMatch[2]}. Обновите страницу.`;
    }

    if (message.includes('Selected staging records not found')) {
        return 'Выбранные записи не найдены. Обновите таблицу.';
    }
    if (message.includes('Select distinct staging rows')) {
        return 'Выберите уникальные строки для импорта.';
    }
    if (message.includes('Acknowledgment refers to an unselected row')) {
        return 'Подтверждение совпадения относится к невыбранной строке. Обновите таблицу.';
    }
    if (message.includes('No staging records found')) {
        return 'Записи для импорта не найдены. Обновите страницу.';
    }
    if (message.includes('staging_ids cannot be empty')) {
        return 'Не выбраны записи для импорта.';
    }

    return message;
}

export async function loadArticles(): Promise<void> {
    try {
        const response = await fetch('/api/v1/articles?limit=1000', { credentials: 'include' });
        if (response.ok) {
            const data = (await response.json()) as { articles?: Article[] };
            getState().allArticles = data.articles || [];
        }
    } catch (error) {
        console.error('Error loading articles:', error);
    }
}

export async function loadFinancialCenters(): Promise<void> {
    try {
        const response = await fetch('/api/v1/financial-centers', { credentials: 'include' });
        if (response.ok) {
            const data: unknown = await response.json();
            const fcArray =
                data && typeof data === 'object' && 'financial_centers' in data
                    ? (data as { financial_centers?: unknown }).financial_centers
                    : data;

            if (!Array.isArray(fcArray)) {
                console.error('Financial centers API returned invalid data:', data);
                return;
            }
            getState().financialCenters = fcArray as FinancialCenter[];
        }
    } catch (error) {
        console.error('Error loading financial centers:', error);
    }
}

export async function loadCostCenters(): Promise<void> {
    try {
        const response = await fetch('/api/v1/cost-centers', { credentials: 'include' });
        if (response.ok) {
            const data: unknown = await response.json();
            const ccArray =
                data && typeof data === 'object' && 'cost_centers' in data
                    ? (data as { cost_centers?: unknown }).cost_centers
                    : data;

            if (!Array.isArray(ccArray)) {
                console.error('Cost centers API returned invalid data:', data);
                return;
            }
            getState().costCenters = ccArray as CostCenter[];
        }
    } catch (error) {
        console.error('Error loading cost centers:', error);
    }
}

export function buildArticleTree(articles: Article[]): ArticleTreeNode[] {
    const sortedArticles = [...articles].sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    const roots = sortedArticles.filter((a) => !a.parent_id);

    function buildNode(article: Article, level = 0): ArticleTreeNode {
        const children = sortedArticles
            .filter((a) => a.parent_id === article.id)
            .map((child) => buildNode(child, level + 1));

        return {
            ...article,
            level,
            children,
            isLeaf: children.length === 0,
        };
    }

    return roots.map((root) => buildNode(root));
}

export function flattenArticleTree(nodes: ArticleTreeNode[]): ArticleTreeNode[] {
    const result: ArticleTreeNode[] = [];

    function traverse(node: ArticleTreeNode): void {
        result.push(node);
        if (node.children && node.children.length > 0) {
            node.children.forEach(traverse);
        }
    }

    nodes.forEach(traverse);
    return result;
}

export function getArticleTypeColorStyle(type: string): string {
    const colorMap: Record<string, string> = {
        expense: 'rgb(239, 68, 68)',
        income: 'rgb(34, 197, 94)',
        debit: 'rgb(59, 130, 246)',
        credit: 'rgb(251, 146, 60)',
    };
    return colorMap[type] || '';
}
