import { Prisma, PrismaClient } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ExtractionAvailabilityService } from '../src/extraction/extraction-availability.service';
import { ExtractionJobsService } from '../src/extraction/extraction-jobs.service';
import { ExtractionResult } from '../src/extraction/invoice-extractor';
import { InvoicesService } from '../src/invoices/invoices.service';
import { paidAtChange } from '../src/invoices/payment-date';
import { PrismaService } from '../src/prisma/prisma.service';
import { StorageService } from '../src/storage/storage.service';

describe('paidAtChange', () => {
  const now = new Date('2026-12-02T09:00:00Z');

  it('sets the date when the status becomes paid', () => {
    expect(paidAtChange(null, 'paid', now)).toEqual({ paidAt: now });
    expect(paidAtChange('unpaid', 'paid', now)).toEqual({ paidAt: now });
    expect(paidAtChange('partially_paid', 'paid', now)).toEqual({ paidAt: now });
  });

  it('clears the date when the status stops being paid', () => {
    expect(paidAtChange('paid', 'unpaid', now)).toEqual({ paidAt: null });
    expect(paidAtChange('paid', null, now)).toEqual({ paidAt: null });
  });

  it('leaves the date alone when the status is unchanged, absent or never paid', () => {
    expect(paidAtChange('paid', 'paid', now)).toEqual({});
    expect(paidAtChange('paid', undefined, now)).toEqual({});
    expect(paidAtChange('unpaid', 'overdue', now)).toEqual({});
    expect(paidAtChange(null, undefined, now)).toEqual({});
  });
});

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDatabase = databaseUrl ? describe : describe.skip;

describeDatabase('paidAt follows paymentStatus (PostgreSQL)', () => {
  const schemaName = `payment_date_test_${randomUUID().replaceAll('-', '')}`;
  let prisma: PrismaClient;
  let temporaryDirectory: string;
  let schemaCreated = false;
  let invoices: InvoicesService;
  let jobs: ExtractionJobsService;
  const earlier = new Date('2026-10-01T08:00:00Z');

  const invoice = (id: string) => prisma.invoice.findUniqueOrThrow({ where: { id } });
  async function addInvoice(id: string, data: Partial<Prisma.InvoiceUncheckedCreateInput> = {}) {
    await prisma.invoice.create({
      data: {
        id, userId: 'owner', fileUrl: `s3://invoices/invoices/${id}.pdf`, status: 'needs_review',
        vendorName: 'Vendor', totalAmount: new Prisma.Decimal('115.00'), ...data,
      },
    });
  }

  function extractionResult(fields: ExtractionResult['fields']): ExtractionResult {
    return { fields, confidence: {}, model: 'test-model', costUsd: 0 };
  }

  async function completeExtraction(id: string, fields: ExtractionResult['fields']) {
    const job = await prisma.extractionJob.create({ data: { invoiceId: id, state: 'running', attempts: 1 } });
    await jobs.complete({ id: job.id, invoiceId: id, attempts: 1 }, extractionResult(fields), 10);
  }

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    url.searchParams.set('schema', schemaName);
    prisma = new PrismaClient({ datasourceUrl: url.toString() });
    await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schemaName}"`);
    schemaCreated = true;

    temporaryDirectory = mkdtempSync(join(tmpdir(), 'invoi-payment-date-'));
    cpSync(resolve(__dirname, '../prisma'), temporaryDirectory, { recursive: true });
    execFileSync(process.execPath, [
      require.resolve('prisma/build/index.js'), 'migrate', 'deploy',
      '--schema', join(temporaryDirectory, 'schema.prisma'),
    ], { env: { ...process.env, DATABASE_URL: url.toString() }, stdio: 'pipe', timeout: 30000 });

    jobs = new ExtractionJobsService(prisma as PrismaService);
    invoices = new InvoicesService(
      prisma as PrismaService, {} as StorageService, {} as ExtractionAvailabilityService,
    );
  }, 60000);

  beforeEach(async () => {
    await prisma.extractionJob.deleteMany();
    await prisma.invoice.deleteMany();
    await prisma.user.deleteMany();
    await prisma.user.create({
      data: {
        id: 'owner', email: 'owner@example.test', passwordHash: 'hash', businessName: 'Owner Co',
        firstName: 'Test', lastName: 'User', username: 'owner', phone: '+966500000000',
      },
    });
  });

  afterAll(async () => {
    try {
      if (schemaCreated) await prisma.$executeRawUnsafe(`DROP SCHEMA "${schemaName}" CASCADE`);
    } finally {
      await prisma?.$disconnect();
      if (temporaryDirectory) rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  describe('hand edit (PUT)', () => {
    it('sets paidAt to now when the status changes to paid', async () => {
      await addInvoice('a', { paymentStatus: 'unpaid' });
      const before = Date.now();
      await invoices.update('a', { paymentStatus: 'paid' }, 'owner');
      const { paidAt } = await invoice('a');
      expect(paidAt).not.toBeNull();
      expect(paidAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect(paidAt!.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    });

    it('clears paidAt when the status changes away from paid', async () => {
      await addInvoice('a', { paymentStatus: 'paid', paidAt: earlier });
      await invoices.update('a', { paymentStatus: 'partially_paid' }, 'owner');
      expect((await invoice('a')).paidAt).toBeNull();
    });

    it('clears paidAt when the status is cleared', async () => {
      await addInvoice('a', { paymentStatus: 'paid', paidAt: earlier });
      await invoices.update('a', { paymentStatus: null }, 'owner');
      expect((await invoice('a')).paidAt).toBeNull();
    });

    it('keeps an existing date on unrelated edits and when paid is sent again', async () => {
      await addInvoice('a', { paymentStatus: 'paid', paidAt: earlier });
      await invoices.update('a', { vendorName: 'Other Vendor' }, 'owner');
      expect((await invoice('a')).paidAt).toEqual(earlier);
      await invoices.update('a', { paymentStatus: 'paid', amountPaid: '115.00' }, 'owner');
      expect((await invoice('a')).paidAt).toEqual(earlier);
    });

    it('does not set a date for invoices marked paid before the rule (no backfill)', async () => {
      await addInvoice('a', { paymentStatus: 'paid', paidAt: null });
      await invoices.update('a', { vendorName: 'Other Vendor' }, 'owner');
      expect((await invoice('a')).paidAt).toBeNull();
    });

    it('does not touch paidAt between unpaid statuses', async () => {
      await addInvoice('a', { paymentStatus: 'unpaid' });
      await invoices.update('a', { paymentStatus: 'overdue' }, 'owner');
      expect((await invoice('a')).paidAt).toBeNull();
    });
  });

  describe('extraction result', () => {
    it('sets paidAt when extraction reads the invoice as paid', async () => {
      await addInvoice('a', { status: 'processing', paymentStatus: null });
      await completeExtraction('a', { paymentStatus: 'paid' });
      const stored = await invoice('a');
      expect(stored.paymentStatus).toBe('paid');
      expect(stored.paidAt).not.toBeNull();
    });

    it('clears paidAt when a re-extract reads the invoice as no longer paid', async () => {
      await addInvoice('a', { status: 'processing', paymentStatus: 'paid', paidAt: earlier });
      await completeExtraction('a', { paymentStatus: 'unpaid' });
      expect((await invoice('a')).paidAt).toBeNull();
    });

    it('keeps the date when extraction leaves the status out or reads it as paid again', async () => {
      await addInvoice('a', { status: 'processing', paymentStatus: 'paid', paidAt: earlier });
      await completeExtraction('a', { vendorName: 'Vendor' });
      expect((await invoice('a')).paidAt).toEqual(earlier);

      await prisma.invoice.update({ where: { id: 'a' }, data: { status: 'processing' } });
      await completeExtraction('a', { paymentStatus: 'paid' });
      expect((await invoice('a')).paidAt).toEqual(earlier);
    });

    it('keeps a hand-edited status and its date', async () => {
      await addInvoice('a', {
        status: 'processing', paymentStatus: 'paid', paidAt: earlier, editedFields: ['paymentStatus'],
      });
      await completeExtraction('a', { paymentStatus: 'unpaid' });
      const stored = await invoice('a');
      expect(stored.paymentStatus).toBe('paid');
      expect(stored.paidAt).toEqual(earlier);
    });
  });
});
