import {
    BadRequestException,
    ConflictException,
    ForbiddenException,
    HttpException,
    HttpStatus,
    Inject,
    Injectable,
    Logger,
    NotFoundException,
    OnModuleDestroy,
    OnModuleInit,
} from '@nestjs/common';
import { AnalysisJobStatus, Prisma } from '@prisma/client';
import { EXTRACTION_CONFIG, ExtractionConfig } from '../extraction/extraction.config';
import { ExtractionJobsService } from '../extraction/extraction-jobs.service';
import { PrismaService } from '../prisma/prisma.service';
import { ANALYTICS_TYPES, AnalyticsRequestDto, AnalyticsType } from './dto/analytics.dto';
import { getMockAnalyticsResponse } from './analytics.mock';
import { startOfRiyadhDay } from './riyadh-day';

export const DEFAULT_DAILY_LIMIT = 5;
export const DEFAULT_N8N_TIMEOUT_MS = 180_000;
/** How often pending jobs are checked for having outlived the n8n timeout. */
export const SWEEP_INTERVAL_MS = 60_000;
/** Extra time after N8N_TIMEOUT_MS before the sweep treats a pending job as orphaned. */
export const SWEEP_GRACE_MS = 30_000;

/** User-facing messages; the contract (docs/analytics-n8n-contract.md §5, §7) lists the same texts. */
export const ANALYTICS_MESSAGES = {
    questionRequired: 'اكتب سؤالك قبل طلب التحليل',
    alreadyRunning: 'يوجد تحليل قيد التنفيذ حالياً، انتظر حتى ينتهي',
    dailyLimit: (limit: number) => `لقد وصلت إلى الحد اليومي المسموح به للتحليلات (${limit} تحليلات يومياً)`,
    budgetReached: 'تم الوصول إلى حد ميزانية الذكاء الاصطناعي لهذا الشهر، حاول مرة أخرى الشهر القادم',
    restarted: 'انتهت مهلة التحليل بسبب إعادة تشغيل الخدمة',
    timedOut: 'التحليل أخذ وقتاً أطول من المتوقع',
    notConfigured: 'خدمة التحليل غير مهيأة',
    upstreamFailed: 'فشل تنفيذ التحليل من الخادم',
    invalidJson: 'استجابة التحليل غير صالحة',
    invalidShape: 'تنسيق نتيجة التحليل غير صالح',
    unreachable: 'تعذر الوصول لخدمة التحليل',
    notFound: 'المهمة غير موجودة',
} as const;

export const ANALYTICS_BUDGET_REACHED = 'ANALYTICS_BUDGET_REACHED';

/** Settings are read on every request, so tests and operators can change them without a restart. */
function isMockMode(): boolean {
    return process.env.ANALYTICS_MOCK === 'true';
}

function integerFromEnv(name: string, fallback: number, minimum: number): number {
    const raw = process.env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    return Number.isInteger(value) && value >= minimum ? value : fallback;
}

export function analyticsDailyLimit(): number {
    return integerFromEnv('ANALYTICS_DAILY_LIMIT', DEFAULT_DAILY_LIMIT, 0);
}

export function n8nTimeoutMs(): number {
    return integerFromEnv('N8N_TIMEOUT_MS', DEFAULT_N8N_TIMEOUT_MS, 1);
}

interface JobToRun {
    id: string;
    userId: string;
    type: AnalyticsType;
    question: string | null;
    mock: boolean;
}

/** Fields of a terminal failure; `error` is the Arabic message shown to the user. */
function failure(error: string) {
    return { status: AnalysisJobStatus.failed, error, completedAt: new Date() };
}

/**
 * Analytics jobs (docs/analytics-n8n-contract.md). The backend loads the user's invoices and
 * posts them to one n8n workflow per type, waiting for the result in memory. The app runs as
 * a single instance, so a job still pending at startup can never finish, and a job pending
 * past the n8n timeout belongs to processing that died.
 */
@Injectable()
export class AnalyticsService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(AnalyticsService.name);
    private sweepTimer?: NodeJS.Timeout;

    constructor(
        private readonly prisma: PrismaService,
        private readonly extractionJobs: ExtractionJobsService,
        @Inject(EXTRACTION_CONFIG) private readonly extractionConfig: ExtractionConfig,
    ) {}

    async onModuleInit(): Promise<void> {
        try {
            const { count } = await this.prisma.analysisJob.updateMany({
                where: { status: AnalysisJobStatus.pending },
                data: failure(ANALYTICS_MESSAGES.restarted),
            });
            if (count > 0) this.logger.log(`Marked ${count} pending analysis jobs as failed on startup`);
        } catch (e: unknown) {
            this.logger.error('Failed to fail pending analysis jobs on startup', e);
        }

        this.sweepTimer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS);
        // Never keep the process (or a test run) alive just for the sweep.
        this.sweepTimer.unref();
    }

    onModuleDestroy(): void {
        if (this.sweepTimer) clearInterval(this.sweepTimer);
        this.sweepTimer = undefined;
    }

    /** Fails pending jobs older than N8N_TIMEOUT_MS + SWEEP_GRACE_MS; returns how many. */
    async failStalePendingJobs(now = new Date()): Promise<number> {
        const cutoff = new Date(now.getTime() - n8nTimeoutMs() - SWEEP_GRACE_MS);
        const { count } = await this.prisma.analysisJob.updateMany({
            where: { status: AnalysisJobStatus.pending, createdAt: { lt: cutoff } },
            data: failure(ANALYTICS_MESSAGES.timedOut),
        });
        return count;
    }

    private async sweep(): Promise<void> {
        try {
            const count = await this.failStalePendingJobs();
            if (count > 0) this.logger.warn(`Marked ${count} stale pending analysis jobs as failed`);
        } catch (e: unknown) {
            this.logger.error('Analysis job sweep failed', e);
        }
    }

    /**
     * Refusals, in order: 400 custom_question without a question; 409 a job is already pending
     * (body has its jobId); 429 daily limit (body has the limit); 403 shared AI budget reached
     * (live mode only). The checks and the insert run in one transaction holding the user row
     * lock, so two simultaneous requests cannot both pass.
     */
    async createJob(userId: string, dto: AnalyticsRequestDto): Promise<{ jobId: string }> {
        const mock = isMockMode();
        const question = dto.type === 'custom_question' ? dto.question?.trim() ?? '' : null;
        if (question === '') {
            throw new BadRequestException(ANALYTICS_MESSAGES.questionRequired);
        }

        const job = await this.prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR UPDATE`;

            const pending = await tx.analysisJob.findFirst({
                where: { userId, status: AnalysisJobStatus.pending },
                orderBy: { createdAt: 'desc' },
                select: { id: true },
            });
            if (pending) {
                throw new ConflictException({ message: ANALYTICS_MESSAGES.alreadyRunning, jobId: pending.id });
            }

            const limit = analyticsDailyLimit();
            const usedToday = await tx.analysisJob.count({
                where: {
                    userId,
                    mock,
                    // Failed jobs give the user nothing, so they don't use up the quota.
                    status: { in: [AnalysisJobStatus.pending, AnalysisJobStatus.completed] },
                    createdAt: { gte: startOfRiyadhDay(new Date()) },
                },
            });
            if (usedToday >= limit) {
                throw new HttpException(
                    { message: ANALYTICS_MESSAGES.dailyLimit(limit), limit },
                    HttpStatus.TOO_MANY_REQUESTS,
                );
            }

            if (!mock && (await this.extractionJobs.monthSpendUsd()) >= this.extractionConfig.monthlyBudgetUsd) {
                throw new ForbiddenException({ message: ANALYTICS_MESSAGES.budgetReached, code: ANALYTICS_BUDGET_REACHED });
            }

            return tx.analysisJob.create({
                data: { userId, type: dto.type, question, mock, status: AnalysisJobStatus.pending },
                select: { id: true },
            });
        });

        // Runs in the background; the frontend polls GET /analytics/jobs/:id. An unexpected error
        // (e.g. a database error) fails the job at once, so it never blocks the user with a 409
        // until the sweep. failJob never throws and only touches a job that is still pending.
        void this.processJob({ id: job.id, userId, type: dto.type, question, mock }).catch(async (err: unknown) => {
            this.logger.error(`Analysis job ${job.id} failed unexpectedly: ${errorName(err)}`);
            await this.failJob(job.id, ANALYTICS_MESSAGES.upstreamFailed);
        });

        return { jobId: job.id };
    }

    async getJob(userId: string, jobId: string) {
        const job = await this.prisma.analysisJob.findFirst({
            where: { id: jobId, userId },
            select: {
                id: true,
                type: true,
                question: true,
                status: true,
                result: true,
                error: true,
                createdAt: true,
                completedAt: true,
            },
        });
        if (!job) throw new NotFoundException(ANALYTICS_MESSAGES.notFound);
        return job;
    }

    /** Newest completed result per current type: one indexed single-row query per type. Jobs of
     *  removed types (e.g. top_suppliers) are never returned. */
    async getLatest(userId: string): Promise<Record<string, unknown>> {
        const latest = await Promise.all(
            ANALYTICS_TYPES.map((type) =>
                this.prisma.analysisJob.findFirst({
                    where: { userId, type, status: AnalysisJobStatus.completed, result: { not: Prisma.DbNull } },
                    orderBy: { createdAt: 'desc' },
                    select: { type: true, result: true },
                }),
            ),
        );
        const byType: Record<string, unknown> = {};
        for (const job of latest) {
            if (job?.result) byType[job.type] = job.result;
        }
        return byType;
    }

    private async processJob(job: JobToRun): Promise<void> {
        if (job.mock) {
            const mockResult = await getMockAnalyticsResponse(job.type, job.question ?? undefined);
            await this.finishJob(job.id, mockResult as unknown as Prisma.InputJsonObject, null);
            return;
        }

        const baseUrl = process.env.N8N_WEBHOOK_BASE_URL?.trim();
        const secret = process.env.N8N_SHARED_SECRET?.trim();
        if (!baseUrl || !secret) {
            this.logger.error(`Analysis job ${job.id} (${job.type}): n8n is not configured`);
            await this.failJob(job.id, ANALYTICS_MESSAGES.notConfigured);
            return;
        }

        // Only the 11 contract fields; never fileUrl, ids, tax or CR numbers.
        const rows = await this.prisma.invoice.findMany({
            where: { userId: job.userId, status: { not: 'processing' } },
            select: {
                vendorName: true,
                invoiceNumber: true,
                invoiceDate: true,
                dueDate: true,
                totalAmount: true,
                taxAmount: true,
                amountPaid: true,
                currency: true,
                paymentStatus: true,
                paidAt: true,
                status: true,
            },
        });
        const invoices = rows.map((inv) => ({
            vendorName: inv.vendorName,
            invoiceNumber: inv.invoiceNumber,
            invoiceDate: inv.invoiceDate?.toISOString() ?? null,
            dueDate: inv.dueDate?.toISOString() ?? null,
            totalAmount: inv.totalAmount === null ? null : inv.totalAmount.toNumber(),
            taxAmount: inv.taxAmount === null ? null : inv.taxAmount.toNumber(),
            amountPaid: inv.amountPaid === null ? null : inv.amountPaid.toNumber(),
            currency: inv.currency,
            paymentStatus: inv.paymentStatus,
            paidAt: inv.paidAt?.toISOString() ?? null,
            status: inv.status,
        }));

        const payload = {
            jobId: job.id,
            userId: job.userId,
            type: job.type,
            ...(job.question !== null && { question: job.question }),
            invoices,
        };

        // Log only ids, counts, status and timing: never the secret, the URL or invoice contents.
        const label = `Analysis job ${job.id} (${job.type}, ${invoices.length} invoices)`;
        const timeoutMs = n8nTimeoutMs();
        const started = Date.now();
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);

        try {
            const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/${job.type}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Invoi-Secret': secret },
                body: JSON.stringify(payload),
                signal: ctrl.signal,
            });
            const took = `${Date.now() - started} ms`;

            if (!res.ok) {
                this.logger.error(`${label}: n8n responded ${res.status} after ${took}`);
                await this.failJob(job.id, ANALYTICS_MESSAGES.upstreamFailed);
                return;
            }

            let data: unknown;
            try {
                data = await res.json();
            } catch {
                this.logger.error(`${label}: n8n responded ${res.status} after ${took} with a body that is not JSON`);
                await this.failJob(job.id, ANALYTICS_MESSAGES.invalidJson);
                return;
            }

            const validation = validateResponse(data, job.type);
            if (!validation.isValid) {
                this.logger.error(`${label}: n8n responded ${res.status} after ${took} with an invalid result: ${validation.reason}`);
                await this.failJob(job.id, ANALYTICS_MESSAGES.invalidShape);
                return;
            }

            const { costUsd, ...result } = data as Record<string, unknown>;
            const cost = typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : null;
            this.logger.log(`${label}: completed, n8n responded ${res.status} after ${took}`);
            await this.finishJob(job.id, result as Prisma.InputJsonObject, cost);
        } catch (err: unknown) {
            const took = `${Date.now() - started} ms`;
            if (err instanceof Error && err.name === 'AbortError') {
                this.logger.error(`${label}: timed out after ${took}`);
                await this.failJob(job.id, ANALYTICS_MESSAGES.timedOut);
                return;
            }
            this.logger.error(`${label}: could not reach n8n after ${took}: ${errorName(err)}`);
            await this.failJob(job.id, ANALYTICS_MESSAGES.unreachable);
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Completes a job that is still pending. If the sweep already failed it, the result is
     * dropped but a reported cost is still recorded, since the money was spent.
     */
    private async finishJob(jobId: string, result: Prisma.InputJsonObject, costUsd: number | null): Promise<void> {
        const { count } = await this.prisma.analysisJob.updateMany({
            where: { id: jobId, status: AnalysisJobStatus.pending },
            data: { status: AnalysisJobStatus.completed, result, costUsd, completedAt: new Date() },
        });
        if (count === 0 && costUsd !== null) {
            await this.prisma.analysisJob.update({ where: { id: jobId }, data: { costUsd } });
        }
    }

    private async failJob(jobId: string, error: string): Promise<void> {
        try {
            await this.prisma.analysisJob.updateMany({
                where: { id: jobId, status: AnalysisJobStatus.pending },
                data: failure(error),
            });
        } catch (e: unknown) {
            this.logger.error(`Failed to mark analysis job ${jobId} as failed`, e);
        }
    }
}

/** Error class and network code only; messages can contain the webhook URL. */
function errorName(err: unknown): string {
    if (!(err instanceof Error)) return 'unknown error';
    const cause = (err as Error & { cause?: { code?: unknown } }).cause;
    return typeof cause?.code === 'string' ? `${err.name} (${cause.code})` : err.name;
}

/** The response rules in docs/analytics-n8n-contract.md §5; keep both in step. */
export function validateResponse(data: unknown, requestedType: string): { isValid: boolean; reason?: string } {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return { isValid: false, reason: 'Response must be a single JSON object' };
    }

    const obj = data as Record<string, unknown>;

    if (obj.type !== requestedType) {
        return { isValid: false, reason: `Response type "${String(obj.type)}" does not match requested "${requestedType}"` };
    }

    if (typeof obj.title !== 'string' || !obj.title.trim()) {
        return { isValid: false, reason: 'Response title must be a non-empty string' };
    }

    const hasKpis = Array.isArray(obj.kpis);
    const chartObj = obj.chart && typeof obj.chart === 'object' ? (obj.chart as Record<string, unknown>) : null;
    const hasChart = chartObj && Array.isArray(chartObj.items);
    const hasReport = typeof obj.report === 'string' && obj.report.trim().length > 0;

    if (!hasKpis && !hasChart && !hasReport) {
        return { isValid: false, reason: 'Response must contain at least one of kpis, chart, or report' };
    }

    if (hasKpis) {
        for (const kpi of obj.kpis as unknown[]) {
            if (
                !kpi ||
                typeof kpi !== 'object' ||
                typeof (kpi as Record<string, unknown>).label !== 'string' ||
                (kpi as Record<string, unknown>).value === undefined
            ) {
                return { isValid: false, reason: 'Each kpi item must have a string label and a value' };
            }
        }
    }

    if (hasChart && chartObj) {
        for (const item of chartObj.items as unknown[]) {
            if (
                !item ||
                typeof item !== 'object' ||
                typeof (item as Record<string, unknown>).label !== 'string' ||
                typeof (item as Record<string, unknown>).value !== 'number'
            ) {
                return { isValid: false, reason: 'Each chart item must have a string label and a numeric value' };
            }
        }
    }

    return { isValid: true };
}
