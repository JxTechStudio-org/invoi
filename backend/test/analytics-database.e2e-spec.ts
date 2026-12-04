import { BadRequestException, ConflictException, ForbiddenException, HttpException, Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ANALYTICS_BUDGET_REACHED, ANALYTICS_MESSAGES, AnalyticsService, SWEEP_GRACE_MS, validateResponse,
} from '../src/analytics/analytics.service';
import { startOfRiyadhDay } from '../src/analytics/riyadh-day';
import { ExtractionConfig } from '../src/extraction/extraction.config';
import { ExtractionJobsService } from '../src/extraction/extraction-jobs.service';
import { PrismaService } from '../src/prisma/prisma.service';

describe('startOfRiyadhDay', () => {
  it('starts the Riyadh day at 21:00 UTC', () => {
    expect(startOfRiyadhDay(new Date('2026-12-01T20:59:00Z'))).toEqual(new Date('2026-11-30T21:00:00Z'));
    expect(startOfRiyadhDay(new Date('2026-12-01T21:00:00Z'))).toEqual(new Date('2026-12-01T21:00:00Z'));
    expect(startOfRiyadhDay(new Date('2026-12-01T21:01:00Z'))).toEqual(new Date('2026-12-01T21:00:00Z'));
  });

  it('keeps the same UTC day between Riyadh midnight and UTC midnight', () => {
    expect(startOfRiyadhDay(new Date('2026-12-02T00:30:00Z'))).toEqual(new Date('2026-12-01T21:00:00Z'));
    expect(startOfRiyadhDay(new Date('2026-12-02T20:59:59.999Z'))).toEqual(new Date('2026-12-01T21:00:00Z'));
  });

  it('handles month and year boundaries and has no daylight saving shift', () => {
    expect(startOfRiyadhDay(new Date('2027-01-01T01:00:00Z'))).toEqual(new Date('2026-12-31T21:00:00Z'));
    expect(startOfRiyadhDay(new Date('2026-03-29T12:00:00Z'))).toEqual(new Date('2026-03-28T21:00:00Z'));
    expect(startOfRiyadhDay(new Date('2026-10-25T12:00:00Z'))).toEqual(new Date('2026-10-24T21:00:00Z'));
  });
});

describe('validateResponse', () => {
  const valid = { type: 'ap_summary', title: 'Summary', generatedAt: '2026-12-02T00:00:00Z', kpis: [] };

  it('accepts the contract shape, with or without costUsd', () => {
    expect(validateResponse(valid, 'ap_summary')).toEqual({ isValid: true });
    expect(validateResponse({ ...valid, costUsd: 0.01 }, 'ap_summary')).toEqual({ isValid: true });
  });

  it('rejects arrays, a wrong type, an empty title and a string chart value', () => {
    expect(validateResponse([valid], 'ap_summary').isValid).toBe(false);
    expect(validateResponse({ ...valid, type: 'dpo_aging' }, 'ap_summary').isValid).toBe(false);
    expect(validateResponse({ ...valid, title: '  ' }, 'ap_summary').isValid).toBe(false);
    expect(validateResponse({
      type: 'ap_summary', title: 'x', chart: { kind: 'bar', items: [{ label: 'a', value: '1' }] },
    }, 'ap_summary').isValid).toBe(false);
  });
});

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDatabase = databaseUrl ? describe : describe.skip;

const ENV_KEYS = ['ANALYTICS_MOCK', 'ANALYTICS_DAILY_LIMIT', 'N8N_TIMEOUT_MS', 'N8N_WEBHOOK_BASE_URL', 'N8N_SHARED_SECRET'];
const TEST_SECRET = 'test-secret-do-not-log';
const TEST_BASE_URL = 'https://n8n.example.test/webhook/invoi';

describeDatabase('Analytics jobs (PostgreSQL)', () => {
  const schemaName = `analytics_test_${randomUUID().replaceAll('-', '')}`;
  let prisma: PrismaClient;
  let temporaryDirectory: string;
  let schemaCreated = false;
  let service: AnalyticsService;
  let savedEnv: Record<string, string | undefined>;
  let fetchMock: jest.Mock;
  const realFetch = global.fetch;
  const config = { monthlyBudgetUsd: 2 } as ExtractionConfig;
  const logged: string[] = [];

  const job = (id: string) => prisma.analysisJob.findUniqueOrThrow({ where: { id } });
  const addJob = (data: Partial<Prisma.AnalysisJobUncheckedCreateInput>) =>
    prisma.analysisJob.create({ data: { userId: 'owner', type: 'ap_summary', ...data } });

  /** Stops createJob from processing in the background (refusal tests don't need it). */
  const skipProcessing = () =>
    jest.spyOn(service as unknown as { processJob: () => Promise<void> }, 'processJob').mockResolvedValue(undefined);

  async function waitUntilSettled(id: string) {
    for (let i = 0; i < 100; i++) {
      const current = await job(id);
      if (current.status !== 'pending') return current;
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error(`job ${id} is still pending`);
  }

  function jsonResponse(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }

  const result = (type = 'ap_summary', extra: Record<string, unknown> = {}) => ({
    type, title: 'ملخص', generatedAt: '2026-12-02T08:00:00.000Z', kpis: [{ label: 'x', value: 1 }], ...extra,
  });

  function liveMode() {
    process.env.ANALYTICS_MOCK = 'false';
    process.env.N8N_WEBHOOK_BASE_URL = TEST_BASE_URL;
    process.env.N8N_SHARED_SECRET = TEST_SECRET;
  }

  async function expectRefusal<T extends HttpException>(
    promise: Promise<unknown>, type: new (...args: never[]) => T, body: Record<string, unknown>,
  ) {
    const error = await promise.then(() => null, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(type);
    expect((error as HttpException).getResponse()).toMatchObject(body);
  }

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    url.searchParams.set('schema', schemaName);
    prisma = new PrismaClient({ datasourceUrl: url.toString() });
    await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schemaName}"`);
    schemaCreated = true;

    temporaryDirectory = mkdtempSync(join(tmpdir(), 'invoi-analytics-'));
    cpSync(resolve(__dirname, '../prisma'), temporaryDirectory, { recursive: true });
    execFileSync(process.execPath, [
      require.resolve('prisma/build/index.js'), 'migrate', 'deploy',
      '--schema', join(temporaryDirectory, 'schema.prisma'),
    ], { env: { ...process.env, DATABASE_URL: url.toString() }, stdio: 'pipe', timeout: 30000 });
  }, 60000);

  beforeEach(async () => {
    savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.ANALYTICS_MOCK = 'true';

    logged.length = 0;
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      });
    }
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    await prisma.analysisJob.deleteMany();
    await prisma.extractionJob.deleteMany();
    await prisma.invoice.deleteMany();
    await prisma.user.deleteMany();
    await prisma.user.createMany({
      data: ['owner', 'other'].map(id => ({
        id, email: `${id}@example.test`, passwordHash: 'hash', businessName: 'Owner Co',
        firstName: 'Test', lastName: 'User', username: id, phone: '+966500000000',
      })),
    });
    service = new AnalyticsService(prisma as PrismaService, new ExtractionJobsService(prisma as PrismaService), config);
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.restoreAllMocks();
    global.fetch = realFetch;
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  afterAll(async () => {
    try {
      if (schemaCreated) await prisma.$executeRawUnsafe(`DROP SCHEMA "${schemaName}" CASCADE`);
    } finally {
      await prisma?.$disconnect();
      if (temporaryDirectory) rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  describe('jobs never stay pending', () => {
    it('fails every pending job on startup, however recent, and leaves finished jobs alone', async () => {
      const fresh = await addJob({ status: 'pending' });
      const old = await addJob({ status: 'pending', createdAt: new Date(Date.now() - 60 * 60_000) });
      const done = await addJob({ status: 'completed', result: result() });

      await service.onModuleInit();

      for (const id of [fresh.id, old.id]) {
        expect(await job(id)).toMatchObject({ status: 'failed', error: ANALYTICS_MESSAGES.restarted });
        expect((await job(id)).completedAt).not.toBeNull();
      }
      expect(await job(done.id)).toMatchObject({ status: 'completed', error: null });
    });

    it('sweeps pending jobs older than the n8n timeout plus the grace period', async () => {
      process.env.N8N_TIMEOUT_MS = '60000';
      const now = new Date();
      const limitMs = 60_000 + SWEEP_GRACE_MS;
      const stale = await addJob({ status: 'pending', createdAt: new Date(now.getTime() - limitMs - 1000) });
      const recent = await addJob({ status: 'pending', createdAt: new Date(now.getTime() - limitMs + 5000) });
      const done = await addJob({ status: 'completed', result: result(), createdAt: new Date(now.getTime() - 3_600_000) });

      await expect(service.failStalePendingJobs(now)).resolves.toBe(1);

      expect(await job(stale.id)).toMatchObject({ status: 'failed', error: ANALYTICS_MESSAGES.timedOut });
      expect(await job(recent.id)).toMatchObject({ status: 'pending' });
      expect(await job(done.id)).toMatchObject({ status: 'completed' });
    });

    it('starts the sweep timer without keeping the process alive, and stops it on shutdown', async () => {
      const setIntervalSpy = jest.spyOn(global, 'setInterval');
      const clearIntervalSpy = jest.spyOn(global, 'clearInterval');
      await service.onModuleInit();

      const call = setIntervalSpy.mock.calls.findIndex(([, ms]) => ms === 60_000);
      expect(call).toBeGreaterThanOrEqual(0);
      const timer = setIntervalSpy.mock.results[call].value as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(false);

      service.onModuleDestroy();
      expect(clearIntervalSpy).toHaveBeenCalledWith(timer);
    });
  });

  describe('one running job per user', () => {
    it('refuses a second job with 409 and the pending job id', async () => {
      skipProcessing();
      const pending = await addJob({ status: 'pending', mock: true });
      await expectRefusal(service.createJob('owner', { type: 'dpo_aging' }), ConflictException, {
        message: ANALYTICS_MESSAGES.alreadyRunning, jobId: pending.id,
      });
      expect(await prisma.analysisJob.count()).toBe(1);
    });

    it('lets two simultaneous requests create only one job', async () => {
      liveMode();
      let release!: (value: Response) => void;
      fetchMock.mockReturnValue(new Promise<Response>(r => { release = r; }));

      const outcomes = await Promise.allSettled([
        service.createJob('owner', { type: 'ap_summary' }),
        service.createJob('owner', { type: 'dpo_aging' }),
      ]);

      const created = outcomes.filter(o => o.status === 'fulfilled');
      const refused = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
      expect(created).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0].reason).toBeInstanceOf(ConflictException);
      const jobId = (created[0] as PromiseFulfilledResult<{ jobId: string }>).value.jobId;
      expect((refused[0].reason as ConflictException).getResponse()).toMatchObject({ jobId });
      expect(await prisma.analysisJob.count()).toBe(1);

      const { type } = await job(jobId);
      await new Promise(r => setTimeout(r, 50));
      release(jsonResponse(result(type)));
      await expect(waitUntilSettled(jobId)).resolves.toMatchObject({ status: 'completed' });
    });

    it("does not block on another user's pending job", async () => {
      skipProcessing();
      await prisma.analysisJob.create({ data: { userId: 'other', type: 'ap_summary', status: 'pending', mock: true } });
      await expect(service.createJob('owner', { type: 'ap_summary' })).resolves.toEqual({ jobId: expect.any(String) });
    });
  });

  describe('daily limit', () => {
    it('counts the day from Riyadh midnight (21:00 UTC)', async () => {
      skipProcessing();
      liveMode();
      process.env.ANALYTICS_DAILY_LIMIT = '2';
      const riyadhMidnight = startOfRiyadhDay(new Date());

      // Two jobs one minute before Riyadh midnight belong to yesterday.
      for (let i = 0; i < 2; i++) {
        await addJob({ status: 'completed', result: result(), createdAt: new Date(riyadhMidnight.getTime() - 60_000) });
      }
      const { jobId } = await service.createJob('owner', { type: 'ap_summary' });
      await prisma.analysisJob.update({ where: { id: jobId }, data: { status: 'completed', result: result() } });

      // One more just after midnight reaches today's limit of 2.
      await addJob({ status: 'completed', result: result(), createdAt: new Date(riyadhMidnight.getTime() + 1000) });
      await expectRefusal(service.createJob('owner', { type: 'ap_summary' }), HttpException, {
        message: ANALYTICS_MESSAGES.dailyLimit(2), limit: 2,
      });
    });

    it('returns 429 with the limit', async () => {
      skipProcessing();
      process.env.ANALYTICS_DAILY_LIMIT = '1';
      await addJob({ status: 'completed', result: result(), mock: true });
      const error = await service.createJob('owner', { type: 'ap_summary' }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(429);
      expect((error as HttpException).getResponse()).toEqual({ message: ANALYTICS_MESSAGES.dailyLimit(1), limit: 1 });
    });

    it('ignores mock jobs in live mode and live jobs in mock mode', async () => {
      skipProcessing();
      process.env.ANALYTICS_DAILY_LIMIT = '1';
      await addJob({ status: 'completed', result: result(), mock: true });

      liveMode();
      await expect(service.createJob('owner', { type: 'ap_summary' })).resolves.toEqual({ jobId: expect.any(String) });
      await prisma.analysisJob.updateMany({ where: { status: 'pending' }, data: { status: 'completed', result: result() } });

      // Mock mode: the live job just created doesn't count, but the earlier mock job does.
      process.env.ANALYTICS_MOCK = 'true';
      await expectRefusal(service.createJob('owner', { type: 'ap_summary' }), HttpException, { limit: 1 });
      await prisma.analysisJob.deleteMany({ where: { mock: true } });
      await expect(service.createJob('owner', { type: 'ap_summary' })).resolves.toEqual({ jobId: expect.any(String) });
    });

    it("doesn't count failed jobs or other users' jobs", async () => {
      skipProcessing();
      process.env.ANALYTICS_DAILY_LIMIT = '1';
      await addJob({ status: 'failed', error: 'x', mock: true });
      await prisma.analysisJob.create({
        data: { userId: 'other', type: 'ap_summary', status: 'completed', result: result(), mock: true },
      });
      await expect(service.createJob('owner', { type: 'ap_summary' })).resolves.toEqual({ jobId: expect.any(String) });
    });
  });

  describe('shared AI budget', () => {
    it('refuses live runs with 403 once the month spend reaches the budget', async () => {
      skipProcessing();
      liveMode();
      await prisma.extractionJob.create({ data: { costUsd: 1.5 } });
      // Last month's spend doesn't count toward this month's budget.
      const now = new Date();
      await addJob({
        status: 'failed', error: 'x', costUsd: 10,
        createdAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 60_000),
      });
      await addJob({ status: 'completed', result: result(), costUsd: 0.4, mock: true });
      await expect(service.createJob('owner', { type: 'ap_summary' })).resolves.toEqual({ jobId: expect.any(String) });
      await prisma.analysisJob.updateMany({ where: { status: 'pending' }, data: { status: 'failed', error: 'x' } });

      // Null costs count as 0; the extraction and analytics spend together reach the budget.
      await addJob({ status: 'completed', result: result(), costUsd: null });
      await addJob({ status: 'completed', result: result(), costUsd: 0.1 });

      await expectRefusal(service.createJob('owner', { type: 'ap_summary' }), ForbiddenException, {
        code: ANALYTICS_BUDGET_REACHED, message: ANALYTICS_MESSAGES.budgetReached,
      });
    });

    it('allows live runs below the budget, and mock runs at any spend', async () => {
      skipProcessing();
      await prisma.extractionJob.create({ data: { costUsd: 1.99 } });
      liveMode();
      const { jobId } = await service.createJob('owner', { type: 'ap_summary' });
      await prisma.analysisJob.update({ where: { id: jobId }, data: { status: 'completed', result: result() } });

      await prisma.extractionJob.create({ data: { costUsd: 5 } });
      process.env.ANALYTICS_MOCK = 'true';
      await expect(service.createJob('owner', { type: 'ap_summary' })).resolves.toEqual({ jobId: expect.any(String) });
    });
  });

  describe('request validation', () => {
    it('rejects custom_question without a non-empty question', async () => {
      skipProcessing();
      for (const question of [undefined, '', '   ']) {
        await expectRefusal(
          service.createJob('owner', { type: 'custom_question', question }), BadRequestException,
          { message: ANALYTICS_MESSAGES.questionRequired },
        );
      }
      expect(await prisma.analysisJob.count()).toBe(0);
    });

    it('stores a trimmed question for custom_question and drops it for other types', async () => {
      skipProcessing();
      const asked = await service.createJob('owner', { type: 'custom_question', question: '  كم المستحق؟ ' });
      expect(await job(asked.jobId)).toMatchObject({ question: 'كم المستحق؟', mock: true });
      await prisma.analysisJob.update({ where: { id: asked.jobId }, data: { status: 'completed', result: result() } });

      const preset = await service.createJob('owner', { type: 'dpo_aging', question: 'ignored' });
      expect(await job(preset.jobId)).toMatchObject({ question: null });
    });
  });

  describe('GET /analytics/latest', () => {
    it('returns the newest completed result per type, for this user only', async () => {
      const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
      await addJob({ type: 'ap_summary', status: 'completed', result: result('ap_summary', { title: 'old' }), createdAt: at(30) });
      await addJob({ type: 'ap_summary', status: 'completed', result: result('ap_summary', { title: 'new' }), createdAt: at(20) });
      await addJob({ type: 'ap_summary', status: 'failed', error: 'x', createdAt: at(10) });
      await addJob({ type: 'ap_summary', status: 'pending', createdAt: at(1) });
      await addJob({ type: 'dpo_aging', status: 'completed', result: result('dpo_aging', { title: 'dpo' }), createdAt: at(40) });
      await prisma.analysisJob.create({
        data: { userId: 'other', type: 'invoices_review', status: 'completed', result: result('invoices_review') },
      });
      // A removed type (no longer in ANALYTICS_TYPES) is ignored, even when it is the newest
      await addJob({ type: 'top_suppliers', status: 'completed', result: result('top_suppliers'), createdAt: at(0) });

      const latest = await service.getLatest('owner') as Record<string, { title: string }>;
      expect(Object.keys(latest).sort()).toEqual(['ap_summary', 'dpo_aging']);
      expect(latest.ap_summary.title).toBe('new');
      expect(latest.dpo_aging.title).toBe('dpo');
    });
  });

  describe('live processing (fetch mocked, never a real n8n)', () => {
    beforeEach(async () => {
      liveMode();
      await prisma.invoice.createMany({
        data: [
          {
            id: 'inv-1', userId: 'owner', fileUrl: 's3://invoices/invoices/1.pdf', status: 'completed',
            vendorName: 'Vendor A', invoiceNumber: 'A-1', invoiceDate: new Date('2026-10-01T00:00:00Z'),
            totalAmount: new Prisma.Decimal('115.00'), taxAmount: new Prisma.Decimal('15.00'),
            amountPaid: new Prisma.Decimal('0'), currency: 'SAR', paymentStatus: 'unpaid',
            taxNumber: '300000000000003', crNumber: '1010101010', customerName: 'Owner Co',
          },
          {
            id: 'inv-2', userId: 'owner', fileUrl: 's3://invoices/invoices/2.pdf', status: 'needs_review',
            paymentStatus: 'paid', paidAt: new Date('2026-11-05T10:00:00Z'), totalAmount: new Prisma.Decimal('50.5'),
          },
          { id: 'inv-3', userId: 'owner', fileUrl: 's3://invoices/invoices/3.pdf', status: 'processing' },
          { id: 'inv-4', userId: 'other', fileUrl: 's3://invoices/invoices/4.pdf', status: 'completed', vendorName: 'Other' },
        ],
      });
    });

    it("posts the user's invoices in the contract shape and stores the result and cost", async () => {
      fetchMock.mockResolvedValue(jsonResponse(result('ap_summary', { costUsd: 0.0042 })));
      const { jobId } = await service.createJob('owner', { type: 'ap_summary', question: 'dropped' });
      const stored = await waitUntilSettled(jobId);

      expect(stored).toMatchObject({ status: 'completed', mock: false });
      expect(stored.costUsd?.toNumber()).toBe(0.0042);
      expect(stored.result).toEqual(result('ap_summary'));

      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${TEST_BASE_URL}/ap_summary`);
      expect(init.headers).toMatchObject({ 'X-Invoi-Secret': TEST_SECRET, 'Content-Type': 'application/json' });
      const body = JSON.parse(init.body as string);
      expect(Object.keys(body).sort()).toEqual(['invoices', 'jobId', 'type', 'userId']);
      expect(body).toMatchObject({ jobId, userId: 'owner', type: 'ap_summary' });
      expect(body.invoices).toHaveLength(2);
      const first = body.invoices.find((inv: { invoiceNumber: string }) => inv.invoiceNumber === 'A-1');
      expect(first).toEqual({
        vendorName: 'Vendor A', invoiceNumber: 'A-1', invoiceDate: '2026-10-01T00:00:00.000Z', dueDate: null,
        totalAmount: 115, taxAmount: 15, amountPaid: 0, currency: 'SAR', paymentStatus: 'unpaid',
        paidAt: null, status: 'completed',
      });
      const second = body.invoices.find((inv: { paymentStatus: string }) => inv.paymentStatus === 'paid');
      expect(second).toMatchObject({ totalAmount: 50.5, taxAmount: null, paidAt: '2026-11-05T10:00:00.000Z' });
    });

    it('sends the question for custom_question', async () => {
      fetchMock.mockResolvedValue(jsonResponse(result('custom_question', { report: 'نص' })));
      const { jobId } = await service.createJob('owner', { type: 'custom_question', question: 'كم المستحق؟' });
      await waitUntilSettled(jobId);
      const body = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string);
      expect(body.question).toBe('كم المستحق؟');
    });

    it('leaves costUsd null when it is missing or not a number >= 0', async () => {
      for (const extra of [{}, { costUsd: -1 }, { costUsd: '0.1' }]) {
        fetchMock.mockResolvedValueOnce(jsonResponse(result('ap_summary', extra)));
        const { jobId } = await service.createJob('owner', { type: 'ap_summary' });
        const stored = await waitUntilSettled(jobId);
        expect(stored).toMatchObject({ status: 'completed', costUsd: null });
        expect(stored.result).not.toHaveProperty('costUsd');
      }
    });

    it('fails the job on an error status, a body that is not JSON or the wrong shape', async () => {
      const cases: [Response, string][] = [
        [jsonResponse({ message: 'no' }, 500), ANALYTICS_MESSAGES.upstreamFailed],
        [new Response('<html>', { status: 200 }), ANALYTICS_MESSAGES.invalidJson],
        [jsonResponse([result()]), ANALYTICS_MESSAGES.invalidShape],
        [jsonResponse(result('dpo_aging')), ANALYTICS_MESSAGES.invalidShape],
      ];
      for (const [response, message] of cases) {
        fetchMock.mockResolvedValueOnce(response);
        const { jobId } = await service.createJob('owner', { type: 'ap_summary' });
        expect(await waitUntilSettled(jobId)).toMatchObject({ status: 'failed', error: message });
      }
    });

    it('fails the job when n8n is unreachable or not configured', async () => {
      fetchMock.mockRejectedValueOnce(Object.assign(new TypeError(`fetch failed for ${TEST_BASE_URL}`), {
        cause: { code: 'ECONNREFUSED' },
      }));
      const unreachable = await service.createJob('owner', { type: 'ap_summary' });
      expect(await waitUntilSettled(unreachable.jobId)).toMatchObject({ error: ANALYTICS_MESSAGES.unreachable });

      delete process.env.N8N_SHARED_SECRET;
      const unconfigured = await service.createJob('owner', { type: 'ap_summary' });
      expect(await waitUntilSettled(unconfigured.jobId)).toMatchObject({ error: ANALYTICS_MESSAGES.notConfigured });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('fails the job at once on an unexpected error, so the next request is not refused', async () => {
      const dbError = Object.assign(new Error('connection to invoice table lost'), { name: 'PrismaClientUnknownRequestError' });
      const findMany = jest.spyOn(prisma.invoice, 'findMany').mockRejectedValueOnce(dbError);

      const { jobId } = await service.createJob('owner', { type: 'ap_summary' });
      const failed = await waitUntilSettled(jobId);
      expect(findMany).toHaveBeenCalledTimes(1);
      expect(failed).toMatchObject({ status: 'failed', error: ANALYTICS_MESSAGES.upstreamFailed, result: null });
      expect(failed.completedAt).not.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(logged.some(line => line.includes(`Analysis job ${jobId} failed unexpectedly: PrismaClientUnknownRequestError`)))
        .toBe(true);
      expect(logged.join(' ')).not.toContain('connection to invoice table lost');

      fetchMock.mockResolvedValue(jsonResponse(result()));
      const next = await service.createJob('owner', { type: 'ap_summary' });
      expect(next.jobId).not.toBe(jobId);
      expect(await waitUntilSettled(next.jobId)).toMatchObject({ status: 'completed' });
    });

    it('never logs the secret, the webhook URL or invoice contents', async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(result()))
        .mockResolvedValueOnce(jsonResponse({ message: 'no' }, 403))
        .mockRejectedValueOnce(Object.assign(new TypeError(`fetch failed for ${TEST_BASE_URL}`), {
          cause: { code: 'ECONNREFUSED' },
        }));
      for (let i = 0; i < 3; i++) {
        const { jobId } = await service.createJob('owner', { type: 'ap_summary' });
        await waitUntilSettled(jobId);
      }

      expect(logged.length).toBeGreaterThanOrEqual(3);
      const all = logged.join('\n');
      for (const forbidden of [TEST_SECRET, 'n8n.example.test', 'Vendor A', 'A-1', '300000000000003']) {
        expect(all).not.toContain(forbidden);
      }
      expect(all).toMatch(/\(ap_summary, 2 invoices\): completed, n8n responded 200 after \d+ ms/);
      expect(all).toMatch(/n8n responded 403 after \d+ ms/);
      expect(all).toContain('TypeError (ECONNREFUSED)');
    });

    it('fails the job when n8n takes longer than the timeout', async () => {
      process.env.N8N_TIMEOUT_MS = '50';
      fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      }));
      const { jobId } = await service.createJob('owner', { type: 'ap_summary' });
      expect(await waitUntilSettled(jobId)).toMatchObject({ status: 'failed', error: ANALYTICS_MESSAGES.timedOut });
    });

    it('keeps a job the sweep already failed, but records the cost of a late result', async () => {
      let release!: (value: Response) => void;
      fetchMock.mockReturnValue(new Promise<Response>(r => { release = r; }));
      const { jobId } = await service.createJob('owner', { type: 'ap_summary' });
      await prisma.analysisJob.update({ where: { id: jobId }, data: { status: 'failed', error: ANALYTICS_MESSAGES.timedOut } });

      release(jsonResponse(result('ap_summary', { costUsd: 0.01 })));
      for (let i = 0; i < 100 && (await job(jobId)).costUsd === null; i++) await new Promise(r => setTimeout(r, 20));
      const stored = await job(jobId);
      expect(stored).toMatchObject({ status: 'failed', result: null });
      expect(stored.costUsd?.toNumber()).toBe(0.01);
    });
  });
});
