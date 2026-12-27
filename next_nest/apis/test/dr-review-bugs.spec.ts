import 'src/config/pg-types';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import {
  ArgumentsHost,
  CanActivate,
  ExecutionContext,
  HttpException,
  INestApplication,
  Injectable,
} from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Request } from 'express';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AdjustmentsModule } from 'src/adjustments/adjustments.module';
import { AuditLogsModule } from 'src/audit-logs/audit-logs.module';
import { Role } from 'src/auth/enums/role.enum';
import { RoleGuard } from 'src/auth/guards/role/role.guard';
import type { CurrentUser } from 'src/auth/types/current-user';
import { RentCycleService } from 'src/billing/rent-cycle.service';
import { mapPgError } from 'src/common/database/pg-error.util';
import { AppException } from 'src/common/exceptions/app.exception';
import { HttpExceptionFilter } from 'src/common/filters/http-exception.filter';
import { TransformInterceptor } from 'src/common/interceptors/transform.interceptor';
import { requestIdMiddleware } from 'src/common/middleware/request-id.middleware';
import { createValidationPipe } from 'src/common/pipes/validation.pipe';
import { UserRole } from 'src/entities/user-role.entity';
import { User } from 'src/entities/user.entity';
import { IdempotencyModule } from 'src/idempotency/idempotency.module';
import { RefundsModule } from 'src/refunds/refunds.module';
import { ReportsModule } from 'src/reports/reports.module';
import { TenantPortalModule } from 'src/tenant-portal/tenant-portal.module';
import { UserStatus } from 'src/users/enums/user-status.enum';

@Injectable()
class TestAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const userId = req.header('x-test-user-id');
    const rolesHeader = req.header('x-test-roles');
    if (!userId || !rolesHeader) throw new AppException('UNAUTHENTICATED');
    const user: CurrentUser = {
      id: userId,
      username: req.header('x-test-username') ?? 'testuser',
      fullName: 'Người dùng thử',
      roles: rolesHeader.split(',').map((r) => r.trim() as Role),
      status: UserStatus.ACTIVE,
      mustChangePassword: false,
      tenant: null,
      sessionId: '00000000-0000-4000-8000-000000000099',
    };
    req.user = user;
    return true;
  }
}

class DiagnosticFilter extends HttpExceptionFilter {
  override catch(exception: unknown, host: ArgumentsHost) {
    if (!(exception instanceof HttpException) && !mapPgError(exception)) {
      console.error('[dr-review-bugs] Unexpected error:', exception);
    }
    super.catch(exception, host);
  }
}

const IDS = {
  owner: '00000000-0000-4000-8000-000000000001',
  manager: '00000000-0000-4000-8000-000000000002',
  accountant: '00000000-0000-4000-8000-000000000003',
  room101: '00000000-0000-4000-8000-000000000011',
  room102: '00000000-0000-4000-8000-000000000012',
  room103: '00000000-0000-4000-8000-000000000013',
  wifi: '00000000-0000-4000-8000-000000000051',
};

const TODAY = '2026-06-05';
const at = (date: string) => new Date(`${date}T03:00:00Z`);

const as = (userId: string, username: string, ...roles: Role[]) => ({
  'x-test-user-id': userId,
  'x-test-username': username,
  'x-test-roles': roles.join(','),
});
const OWNER = as(IDS.owner, 'chunha01', Role.OWNER);
const MANAGER = as(IDS.manager, 'quanly01', Role.MANAGER);
const ACCOUNTANT = as(IDS.accountant, 'ketoan01', Role.ACCOUNTANT);

describe('DR Review Bugs (BUG-NEW-01 L3 & BUG-NEW-05 L2)', () => {
  let db: PGlite;
  let socketServer: PGLiteSocketServer;
  let app: INestApplication;
  let rentCycles: RentCycleService;
  let dataSource: DataSource;

  beforeAll(async () => {
    db = await PGlite.create({ extensions: { btree_gist } });
    await db.exec(`
      create role anon nologin;
      create role authenticated nologin;
      grant usage on schema public to anon, authenticated;
    `);
    const migrationsDir = path.resolve(__dirname, '../../supabase/migrations');
    for (const file of fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      await db.exec(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
    }
    await db.exec(`
      insert into public.users (id, username, password_hash, full_name, status, must_change_password)
      values ('${IDS.owner}', 'chunha01', 'fixture', 'Chủ nhà', 'ACTIVE', false),
             ('${IDS.manager}', 'quanly01', 'fixture', 'Quản lý', 'ACTIVE', false),
             ('${IDS.accountant}', 'ketoan01', 'fixture', 'Kế toán', 'ACTIVE', false);
      insert into public.user_roles (user_id, role)
      values ('${IDS.owner}', 'OWNER'), ('${IDS.manager}', 'MANAGER'), ('${IDS.accountant}', 'ACCOUNTANT');
      insert into public.rooms (id, code, floor, area_m2, listed_price, is_under_maintenance)
      values ('${IDS.room101}', 'P101', 1, 25, 3000000, false),
             ('${IDS.room102}', 'P102', 1, 25, 3000000, false),
             ('${IDS.room103}', 'P103', 1, 25, 3000000, false);
      insert into public.charge_types (id, name, calculation_method, unit, is_mandatory)
      values ('${IDS.wifi}', 'Wifi', 'PER_ROOM', 'tháng', true);
      insert into public.charge_prices (charge_type_id, unit_price, effective_from, created_by)
      values ('${IDS.wifi}', 100000, '2026-01-01', '${IDS.manager}');
    `);

    socketServer = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1', maxConnections: 1 });
    await socketServer.start();
    const moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          url: `postgresql://postgres:postgres@${socketServer.getServerConn()}/postgres`,
          autoLoadEntities: true,
          extra: { max: 1 },
        }),
        TypeOrmModule.forFeature([User, UserRole]),
        AuditLogsModule,
        IdempotencyModule,
        TenantPortalModule,
        AdjustmentsModule,
        RefundsModule,
        ReportsModule,
      ],
      providers: [
        { provide: APP_GUARD, useClass: TestAuthGuard },
        { provide: APP_GUARD, useFactory: (reflector: Reflector) => new RoleGuard(reflector), inject: [Reflector] },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.use(requestIdMiddleware);
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalFilters(new DiagnosticFilter());
    app.useGlobalInterceptors(new TransformInterceptor());
    await app.init();
    rentCycles = app.get(RentCycleService);
    dataSource = app.get(DataSource);

    jest.useFakeTimers({
      now: at(TODAY),
      advanceTimers: true,
      doNotFake: [
        'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate',
        'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout',
      ],
    });
  });

  afterEach(() => jest.setSystemTime(at(TODAY)));

  afterAll(async () => {
    jest.useRealTimers();
    await app?.close();
    await socketServer?.stop();
    await db?.close();
  });

  const http = () => request(app.getHttpServer());

  it('BUG-NEW-01 (L3): gia hạn giữa tháng từ chu kỳ 1 lên 3 không làm mất nửa tháng tiền phòng', async () => {
    const created = await http()
      .post('/api/v1/contracts')
      .set(MANAGER)
      .set('Idempotency-Key', randomUUID())
      .send({
        contractNumber: 'HD-DR-01',
        roomId: IDS.room101,
        signedOn: '2025-12-28',
        startDate: '2026-01-01',
        endDate: '2026-06-15',
        deposit: 3000000,
        monthlyRent: 3000000,
        rentCycleMonths: 1,
        primaryTenant: { fullName: 'Nguyễn Văn Một', dateOfBirth: '1995-01-01', hometown: 'Hà Nội', idNumber: '001095000101' },
        tenantUsername: 'tenant_dr_p101',
      })
      .expect(201);
    const contractId = created.body.data.contract.id as string;

    // Gia hạn trước khi phát hành hóa đơn tháng 2026-06: đoạn 2 bắt đầu 2026-06-16 với chu kỳ 3 tháng, giá 3.600.000
    jest.setSystemTime(at('2026-05-20'));
    await http()
      .post(`/api/v1/contracts/${contractId}/renew`)
      .set(MANAGER)
      .send({
        newEndDate: '2026-12-15',
        signedOn: '2026-05-20',
        newMonthlyRent: 3600000,
        newRentCycleMonths: 3,
      })
      .expect(200);

    // Phát hành hóa đơn tháng 2026-06: chỉ tính 15 ngày đầu (01/06 -> 15/06) của đoạn 1
    jest.setSystemTime(at('2026-06-05'));
    const period = await http()
      .post('/api/v1/billing-periods')
      .set(ACCOUNTANT)
      .send({ period: '2026-06', billingDate: '2026-06-05', dueDate: '2026-06-15' })
      .expect(201);
    await http()
      .post(`/api/v1/billing-periods/${period.body.data.id}/issue`)
      .set(MANAGER)
      .set('Idempotency-Key', randomUUID())
      .send({})
      .expect(200);

    const monthlyLine = (
      await db.query<{ days_charged: number | null; days_in_period: number | null; amount: number }>(
        `select l.days_charged, l.days_in_period, l.amount::int
           from public.invoice_lines l
           join public.invoices i on i.id = l.invoice_id
          where i.contract_id = $1 and i.invoice_type = 'MONTHLY' and l.calculation_method = 'CONTRACT_RENT'`,
        [contractId],
      )
    ).rows[0];
    expect(monthlyLine).toEqual({ days_charged: 15, days_in_period: 30, amount: 1500000 });

    // Phát hành hóa đơn chu kỳ 3 tháng (2026-06-16 -> 2026-08-31): PHẢI tính đủ 15 ngày cuối tháng 6 + tháng 7 + tháng 8
    await rentCycles.issueDue('2026-06-11');
    const cycleInv = (
      await db.query<{ id: string; code: string; total_amount: number }>(
        `select id, code, total_amount::int from public.invoices where contract_id = $1 and invoice_type = 'RENT_CYCLE'`,
        [contractId],
      )
    ).rows[0];
    expect(cycleInv.total_amount).toBe(9000000);

    const cycleLines = (
      await db.query<{ days_charged: number | null; days_in_period: number | null; amount: number }>(
        `select days_charged, days_in_period, amount::int from public.invoice_lines where invoice_id = $1 order by description`,
        [cycleInv.id],
      )
    ).rows;
    expect(cycleLines).toHaveLength(3);
    expect(cycleLines[0]).toEqual({ days_charged: 15, days_in_period: 30, amount: 1800000 });

    // Kiểm tra thêm unusedPrepaidRent nếu thanh lý ngày 2026-06-20 (còn 10 ngày cuối tháng 6 = 1.200.000 + T7 + T8 = 8.400.000)
    const unused = await rentCycles.unusedPrepaidRent(dataSource.manager, contractId, '2026-06-20');
    expect(unused?.amount).toBe(8400000);
  });

  it('BUG-NEW-01 Guard: gia hạn sau khi đã phát hành trọn tháng 6 thì không tính trùng tháng 6', async () => {
    const created = await http()
      .post('/api/v1/contracts')
      .set(MANAGER)
      .set('Idempotency-Key', randomUUID())
      .send({
        contractNumber: 'HD-DR-02',
        roomId: IDS.room102,
        signedOn: '2025-12-28',
        startDate: '2026-01-01',
        endDate: '2026-06-15',
        deposit: 3000000,
        monthlyRent: 3000000,
        rentCycleMonths: 1,
        primaryTenant: { fullName: 'Trần Thị Hai', dateOfBirth: '1995-02-02', hometown: 'Hà Nội', idNumber: '001095000102' },
        tenantUsername: 'tenant_dr_p102',
      })
      .expect(201);
    const contractId = created.body.data.contract.id as string;

    // Kỳ 2026-06 đã tồn tại từ test trước; phát hành hóa đơn cho P102 TRƯỚC khi ghi gia hạn -> trọn tháng 6 (3.000.000)
    const periodRow = (
      await db.query<{ id: string }>(`select id from public.billing_periods where period = '2026-06'`)
    ).rows[0];
    await http()
      .post(`/api/v1/billing-periods/${periodRow.id}/issue`)
      .set(MANAGER)
      .set('Idempotency-Key', randomUUID())
      .send({ roomIds: [IDS.room102] })
      .expect(200);

    const monthlyLine = (
      await db.query<{ days_charged: number | null; amount: number }>(
        `select l.days_charged, l.amount::int
           from public.invoice_lines l
           join public.invoices i on i.id = l.invoice_id
          where i.contract_id = $1 and i.invoice_type = 'MONTHLY' and l.calculation_method = 'CONTRACT_RENT'`,
        [contractId],
      )
    ).rows[0];
    expect(monthlyLine).toEqual({ days_charged: null, amount: 3000000 });

    // Ghi gia hạn SAU khi đã thu trọn tháng 6
    await http()
      .post(`/api/v1/contracts/${contractId}/renew`)
      .set(MANAGER)
      .send({
        newEndDate: '2026-12-15',
        signedOn: '2026-06-05',
        newMonthlyRent: 3600000,
        newRentCycleMonths: 3,
      })
      .expect(200);

    await rentCycles.issueDue('2026-06-11');
    const cycleInv = (
      await db.query<{ id: string; total_amount: number }>(
        `select id, total_amount::int from public.invoices where contract_id = $1 and invoice_type = 'RENT_CYCLE'`,
        [contractId],
      )
    ).rows[0];
    // Chỉ tính tháng 7 và tháng 8, KHÔNG tính trùng tháng 6
    expect(cycleInv.total_amount).toBe(7200000);
  });

  it('BUG-NEW-05 (L2): báo cáo doanh thu không cộng thanh toán CREDIT đã hủy vào cancelledAmount', async () => {
    jest.setSystemTime(at('2026-11-12'));
    const created = await http()
      .post('/api/v1/contracts')
      .set(MANAGER)
      .set('Idempotency-Key', randomUUID())
      .send({
        contractNumber: 'HD-DR-03',
        roomId: IDS.room103,
        signedOn: '2026-10-25',
        startDate: '2026-11-01',
        endDate: '2027-10-31',
        deposit: 2000000,
        monthlyRent: 2000000,
        rentCycleMonths: 1,
        primaryTenant: { fullName: 'Lê Văn Ba', dateOfBirth: '1995-03-03', hometown: 'Hà Nội', idNumber: '001095000103' },
        tenantUsername: 'tenant_dr_p103',
      })
      .expect(201);
    const contractId = created.body.data.contract.id as string;

    // Tạo 2 hóa đơn tháng 2026-10 và 2026-11 (hoặc dùng 1 MONTHLY + 1 SETTLEMENT/RENT_CYCLE đơn giản qua SQL để tập trung test báo cáo doanh thu)
    const periodOct = await http()
      .post('/api/v1/billing-periods')
      .set(ACCOUNTANT)
      .send({ period: '2026-11', billingDate: '2026-11-05', dueDate: '2026-11-15' })
      .expect(201);
    await http()
      .post(`/api/v1/billing-periods/${periodOct.body.data.id}/issue`)
      .set(MANAGER)
      .set('Idempotency-Key', randomUUID())
      .send({ roomIds: [IDS.room103] })
      .expect(200);
    const invA = (
      await db.query<{ id: string; total_amount: number }>(
        `select id, total_amount::int from public.invoices where contract_id = $1 and invoice_type = 'MONTHLY'`,
        [contractId],
      )
    ).rows[0];

    // Chèn hóa đơn B (RENT_CYCLE 1.000.000) cùng hợp đồng để cấn trừ
    const invBId = randomUUID();
    await db.query(
      `insert into public.invoices (id, code, invoice_type, room_id, contract_id, primary_tenant_name,
         billing_date, due_date, coverage_from, coverage_to, subtotal, rounding_amount, total_amount, issued_by)
       values ($1, 'TP-20261101-P103', 'RENT_CYCLE', $2, $3, 'Lê Văn Ba',
         '2026-11-05', '2026-11-15', '2026-12-01', '2026-12-31', 1000000, 0, 1000000, $4)`,
      [invBId, IDS.room103, contractId, IDS.manager],
    );

    // Thanh toán đủ hóa đơn A bằng tiền mặt ngày 2026-11-05
    await http()
      .post('/api/v1/payments')
      .set(ACCOUNTANT)
      .set('Idempotency-Key', randomUUID())
      .send({
        invoiceId: invA.id,
        amount: invA.total_amount,
        method: 'CASH',
        payerName: 'Lê Văn Ba',
        paidOn: '2026-11-05',
      })
      .expect(201);

    // Điều chỉnh giảm 500.000 và duyệt -> hóa đơn A trả thừa 500.000
    const adj = await http()
      .post(`/api/v1/invoices/${invA.id}/adjustments`)
      .set(ACCOUNTANT)
      .send({ amount: -500000, reason: 'Giảm tiền theo thỏa thuận' })
      .expect(201);
    await http()
      .post(`/api/v1/adjustments/${adj.body.data.id}/approve`)
      .set(MANAGER)
      .send({ note: 'Đồng ý giảm' })
      .expect(200);

    // Lập phiếu hoàn tiền OFFSET 500.000 sang hóa đơn B (tạo thanh toán CREDIT nội bộ)
    const refund = await http()
      .post(`/api/v1/invoices/${invA.id}/refunds`)
      .set(ACCOUNTANT)
      .set('Idempotency-Key', randomUUID())
      .send({
        amount: 500000,
        method: 'OFFSET',
        targetInvoiceId: invBId,
        refundedOn: '2026-11-10',
        note: 'Cấn trừ sang kỳ sau',
      })
      .expect(201);

    // Gửi và duyệt yêu cầu hủy phiếu hoàn tiền OFFSET -> thanh toán CREDIT đi kèm chuyển CANCELLED
    const cancelReq = await http()
      .post(`/api/v1/refunds/${refund.body.data.refund.id}/cancellation-requests`)
      .set(ACCOUNTANT)
      .send({ reason: 'Cấn trừ nhầm hóa đơn' })
      .expect(201);
    await http()
      .post(`/api/v1/refund-cancellation-requests/${cancelReq.body.data.id}/approve`)
      .set(MANAGER)
      .send({ note: 'Duyệt hủy' })
      .expect(200);

    const rev = await http()
      .get('/api/v1/reports/revenue')
      .set(OWNER)
      .query({ fromMonth: '2026-11', toMonth: '2026-11' })
      .expect(200);

    expect(rev.body.data[0]).toMatchObject({
      month: '2026-11',
      totalCollected: invA.total_amount,
      refundedAmount: 0,
      cancelledAmount: 0,
    });
  });
});
