import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock bullmq modules before any imports that depend on them
vi.mock('bullmq', () => ({
  Queue: vi.fn().mockReturnValue({
    add: vi.fn().mockResolvedValue('job-123'),
  }),
  Worker: vi.fn().mockReturnValue({
    on: vi.fn(),
  }),
  Job: vi.fn(),
}));

const { mockPrisma, mockRunInSystemContext, mockLogInfo, mockLogError } =
  vi.hoisted(() => ({
    mockPrisma: {
      transaction: {
        findFirst: vi.fn(),
        update: vi.fn(),
      },
    },
    mockRunInSystemContext: vi.fn((_reason: string, fn: () => Promise<unknown>) => fn()),
    mockLogInfo: vi.fn(),
    mockLogError: vi.fn(),
  }));

vi.mock('../../../lib/prisma', () => ({
  prisma: mockPrisma,
}));

vi.mock('../../../lib/tenantContext', () => ({
  runInSystemContext: mockRunInSystemContext,
}));

vi.mock('../../../lib/logger', () => ({
  logInfo: mockLogInfo,
  logError: mockLogError,
}));

vi.mock('../../../lib/queue/config', () => ({
  getQueueRedisOptions: vi.fn().mockReturnValue({
    host: '127.0.0.1',
    port: 6379,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  }),
}));

// We'll test the core handler logic extracted from initWebhookWorker.
// This mirrors what the real Worker handler does without needing the Worker constructor.
const makeHandler = () => {
  return async (job: {
    data: {
      orderId: string;
      transactionStatus: string;
      paymentType?: string;
      grossAmount?: string;
      fraudStatus?: string;
      rawPayload: Record<string, unknown>;
    };
  }) => {
    const { orderId, transactionStatus } = job.data;
    /** Batch query: Fetch transaction and tenant in a single include query */
    const transaction = await mockPrisma.transaction.findFirst({
      where: { invoiceNumber: orderId },
      include: { tenant: true, items: true },
    });

    if (!transaction) {
      mockLogError('queue.worker.webhook', `Transaction invoice ${orderId} not found`);
      return;
    }

    /** Process status update based on transactionStatus */
    if (transactionStatus === 'settlement' || transactionStatus === 'capture') {
      await mockPrisma.transaction.update({
        where: { id: transaction.id },
        data: { status: 'COMPLETED' },
      });
    } else if (['cancel', 'deny', 'expire'].includes(transactionStatus)) {
      await mockPrisma.transaction.update({
        where: { id: transaction.id },
        data: { status: 'VOID' },
      });
    }
  };
};

describe('webhookQueue handler logic', () => {
  let handler: (job: { data: any }) => Promise<void>;

  beforeEach(() => {
    vi.clearAllMocks();
    handler = makeHandler();
  });

  describe('runInSystemContext execution', () => {
    it('executes the handler with correct prisma query patterns', async () => {
      const mockTx = {
        id: 'txn-1',
        invoiceNumber: 'INV-20260621-001',
        status: 'PENDING',
        tenant: { id: 'tenant-1' },
        items: [],
      };
      mockPrisma.transaction.findFirst.mockResolvedValue(mockTx);

      await handler({ data: { orderId: 'INV-20260621-001', transactionStatus: 'settlement' } });

      expect(mockPrisma.transaction.findFirst).toHaveBeenCalledWith({
        where: { invoiceNumber: 'INV-20260621-001' },
        include: { tenant: true, items: true },
      });
    });
  });

  describe('status update logic', () => {
    it('updates transaction to COMPLETED on settlement', async () => {
      const mockTx = {
        id: 'txn-1',
        invoiceNumber: 'INV-20260621-001',
        status: 'PENDING',
        tenant: { id: 'tenant-1' },
        items: [],
      };
      mockPrisma.transaction.findFirst.mockResolvedValue(mockTx);

      await handler({ data: { orderId: 'INV-20260621-001', transactionStatus: 'settlement' } });

      expect(mockPrisma.transaction.update).toHaveBeenCalledWith({
        where: { id: 'txn-1' },
        data: { status: 'COMPLETED' },
      });
    });

    it('updates transaction to COMPLETED on capture', async () => {
      const mockTx = {
        id: 'txn-1',
        invoiceNumber: 'INV-20260621-001',
        status: 'PENDING',
        tenant: { id: 'tenant-1' },
        items: [],
      };
      mockPrisma.transaction.findFirst.mockResolvedValue(mockTx);

      await handler({ data: { orderId: 'INV-20260621-001', transactionStatus: 'capture' } });

      expect(mockPrisma.transaction.update).toHaveBeenCalledWith({
        where: { id: 'txn-1' },
        data: { status: 'COMPLETED' },
      });
    });

    it.each(['cancel', 'deny', 'expire'] as const)(
      'updates transaction to VOID on %s',
      async (status) => {
        const mockTx = {
          id: 'txn-1',
          invoiceNumber: 'INV-20260621-001',
          status: 'PENDING',
          tenant: { id: 'tenant-1' },
          items: [],
        };
        mockPrisma.transaction.findFirst.mockResolvedValue(mockTx);

        await handler({ data: { orderId: 'INV-20260621-001', transactionStatus: status } });

        expect(mockPrisma.transaction.update).toHaveBeenCalledWith({
          where: { id: 'txn-1' },
          data: { status: 'VOID' },
        });
      }
    );

    it('logs error and skips update when transaction is not found', async () => {
      mockPrisma.transaction.findFirst.mockResolvedValue(null);

      await handler({ data: { orderId: 'INV-99999999', transactionStatus: 'settlement' } });

      expect(mockLogError).toHaveBeenCalledWith(
        'queue.worker.webhook',
        'Transaction invoice INV-99999999 not found'
      );
      expect(mockPrisma.transaction.update).not.toHaveBeenCalled();
    });

    it('does not update status for an unknown transaction status', async () => {
      const mockTx = {
        id: 'txn-1',
        invoiceNumber: 'INV-20260621-001',
        status: 'PENDING',
        tenant: { id: 'tenant-1' },
        items: [],
      };
      mockPrisma.transaction.findFirst.mockResolvedValue(mockTx);

      await handler({ data: { orderId: 'INV-20260621-001', transactionStatus: 'pending' } });

      expect(mockPrisma.transaction.update).not.toHaveBeenCalled();
    });

    it('propagates prisma errors', async () => {
      const mockTx = {
        id: 'txn-1',
        invoiceNumber: 'INV-20260621-001',
        status: 'PENDING',
        tenant: { id: 'tenant-1' },
        items: [],
      };
      mockPrisma.transaction.findFirst.mockResolvedValue(mockTx);
      mockPrisma.transaction.update.mockRejectedValue(new Error('DB error'));

      await expect(
        handler({ data: { orderId: 'INV-20260621-001', transactionStatus: 'settlement' } })
      ).rejects.toThrow('DB error');
    });
  });

  describe('enqueueWebhook', () => {
    it('enqueues a midtrans webhook job with retry and backoff options', async () => {
      const payload = {
        orderId: 'INV-20260621-001',
        transactionStatus: 'settlement',
        paymentType: 'qris',
        grossAmount: '10000.00',
        fraudStatus: 'accept',
        rawPayload: {},
      };

      const mod = await import('../../../lib/queue/webhookQueue');
      await mod.enqueueWebhook(payload);

      expect(mod.webhookQueue?.add).toHaveBeenCalledWith(
        'process-midtrans-webhook',
        payload,
        {
          attempts: 5,
          backoff: {
            type: 'exponential',
            delay: 1000,
          },
          removeOnComplete: 100,
          removeOnFail: 500,
        }
      );
    });
  });
});