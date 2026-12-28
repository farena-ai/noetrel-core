// Business Operations Engine for Noetrel Core:
// Structured Business Tables, Durable TaskFlow Pipelines, Hosted Forms, Clients, Invoices & Expenses.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';
import type { RegisteredTool } from './tools/registry.ts';

export interface OpsTable {
  readonly id: string;
  readonly name: string;
  readonly columns: string[];
  readonly createdAt: string;
}

export interface OpsTableRow {
  readonly id: string;
  readonly tableId: string;
  readonly data: Record<string, unknown>;
  readonly updatedAt: string;
}

export interface TaskFlowRecord {
  readonly id: string;
  readonly name: string;
  readonly steps: { name: string; status: 'pending' | 'done' | 'failed'; note?: string }[];
  readonly status: 'draft' | 'running' | 'completed' | 'failed';
  readonly updatedAt: string;
}

export interface InvoiceRecord {
  readonly id: string;
  readonly clientName: string;
  readonly number: string;
  readonly status: 'draft' | 'sent' | 'paid' | 'overdue';
  readonly items: { description: string; qty: number; unitPrice: number }[];
  readonly total: number;
  readonly dueDate: string;
  readonly createdAt: string;
}

export interface ExpenseRecord {
  readonly id: string;
  readonly vendor: string;
  readonly category: string;
  readonly amount: number;
  readonly date: string;
  readonly note: string;
}

export interface HostedForm {
  readonly id: string;
  readonly title: string;
  readonly fields: { name: string; type: 'text' | 'email' | 'number' | 'textarea'; required?: boolean }[];
  readonly submissionsCount: number;
  readonly createdAt: string;
}

const BIZ_SCHEMA = defineSchema('core.business_ops', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ops_tables (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      columns_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ops_table_rows (
      id TEXT PRIMARY KEY,
      table_id TEXT NOT NULL,
      data_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (table_id) REFERENCES ops_tables(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS taskflows (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      steps_json TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS biz_invoices (
      id TEXT PRIMARY KEY,
      client_name TEXT NOT NULL,
      number TEXT NOT NULL,
      status TEXT NOT NULL,
      items_json TEXT NOT NULL,
      total REAL NOT NULL,
      due_date TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS biz_expenses (
      id TEXT PRIMARY KEY,
      vendor TEXT NOT NULL,
      category TEXT NOT NULL,
      amount REAL NOT NULL,
      date TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS hosted_forms (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      fields_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS hosted_form_submissions (
      id TEXT PRIMARY KEY,
      form_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (form_id) REFERENCES hosted_forms(id) ON DELETE CASCADE
    );
  `);
});

export class BusinessOpsStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, BIZ_SCHEMA);
  }

  // --- Ops Tables ---
  createTable(name: string, columns: string[]): OpsTable {
    const rec: OpsTable = {
      id: randomUUID(),
      name: name.trim(),
      columns: columns.map((c) => c.trim()).filter(Boolean),
      createdAt: new Date().toISOString(),
    };
    this.#db
      .prepare('INSERT INTO ops_tables (id, name, columns_json, created_at) VALUES (?, ?, ?, ?)')
      .run(rec.id, rec.name, JSON.stringify(rec.columns), rec.createdAt);
    return rec;
  }

  listTables(): OpsTable[] {
    const rows = this.#db.prepare('SELECT * FROM ops_tables ORDER BY created_at DESC').all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      columns: JSON.parse(String(r.columns_json)) as string[],
      createdAt: String(r.created_at),
    }));
  }

  addTableRow(tableId: string, data: Record<string, unknown>): OpsTableRow {
    const row: OpsTableRow = { id: randomUUID(), tableId, data, updatedAt: new Date().toISOString() };
    this.#db
      .prepare('INSERT INTO ops_table_rows (id, table_id, data_json, updated_at) VALUES (?, ?, ?, ?)')
      .run(row.id, row.tableId, JSON.stringify(row.data), row.updatedAt);
    return row;
  }

  listTableRows(tableId: string): OpsTableRow[] {
    const rows = this.#db
      .prepare('SELECT * FROM ops_table_rows WHERE table_id = ? ORDER BY updated_at DESC')
      .all(tableId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      tableId: String(r.table_id),
      data: JSON.parse(String(r.data_json)) as Record<string, unknown>,
      updatedAt: String(r.updated_at),
    }));
  }

  // --- TaskFlow ---
  createTaskFlow(name: string, stepNames: string[]): TaskFlowRecord {
    const rec: TaskFlowRecord = {
      id: randomUUID(),
      name: name.trim(),
      steps: stepNames.map((s) => ({ name: s.trim(), status: 'pending' })),
      status: 'draft',
      updatedAt: new Date().toISOString(),
    };
    this.#db
      .prepare('INSERT INTO taskflows (id, name, steps_json, status, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(rec.id, rec.name, JSON.stringify(rec.steps), rec.status, rec.updatedAt);
    return rec;
  }

  advanceTaskFlow(id: string, stepIndex: number, status: 'done' | 'failed', note?: string): TaskFlowRecord | undefined {
    const existing = this.listTaskFlows().find((t) => t.id === id);
    if (!existing || !existing.steps[stepIndex]) return undefined;
    const steps = existing.steps.map((s, idx) => (idx === stepIndex ? { ...s, status, ...(note ? { note } : {}) } : s));
    const flowStatus: TaskFlowRecord['status'] = steps.some((s) => s.status === 'failed')
      ? 'failed'
      : steps.every((s) => s.status === 'done')
        ? 'completed'
        : 'running';
    const updatedAt = new Date().toISOString();
    this.#db
      .prepare('UPDATE taskflows SET steps_json = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(steps), flowStatus, updatedAt, id);
    return { ...existing, steps, status: flowStatus, updatedAt };
  }

  listTaskFlows(): TaskFlowRecord[] {
    const rows = this.#db.prepare('SELECT * FROM taskflows ORDER BY updated_at DESC').all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      steps: JSON.parse(String(r.steps_json)) as TaskFlowRecord['steps'],
      status: String(r.status) as TaskFlowRecord['status'],
      updatedAt: String(r.updated_at),
    }));
  }

  // --- Invoices & Expenses ---
  createInvoice(input: {
    clientName: string;
    number?: string;
    dueDate: string;
    items: { description: string; qty: number; unitPrice: number }[];
  }): InvoiceRecord {
    const total = Number(
      input.items.reduce((acc, it) => acc + Number(it.qty) * Number(it.unitPrice), 0).toFixed(2),
    );
    const rec: InvoiceRecord = {
      id: randomUUID(),
      clientName: input.clientName.trim(),
      number: input.number?.trim() || `INV-${Date.now().toString().slice(-6)}`,
      status: 'draft',
      items: input.items,
      total,
      dueDate: input.dueDate,
      createdAt: new Date().toISOString(),
    };
    this.#db
      .prepare(
        'INSERT INTO biz_invoices (id, client_name, number, status, items_json, total, due_date, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(rec.id, rec.clientName, rec.number, rec.status, JSON.stringify(rec.items), rec.total, rec.dueDate, rec.createdAt);
    return rec;
  }

  updateInvoiceStatus(id: string, status: InvoiceRecord['status']): boolean {
    const r = this.#db.prepare('UPDATE biz_invoices SET status = ? WHERE id = ?').run(status, id);
    return Number(r.changes) > 0;
  }

  listInvoices(): InvoiceRecord[] {
    const rows = this.#db.prepare('SELECT * FROM biz_invoices ORDER BY created_at DESC').all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      clientName: String(r.client_name),
      number: String(r.number),
      status: String(r.status) as InvoiceRecord['status'],
      items: JSON.parse(String(r.items_json)) as InvoiceRecord['items'],
      total: Number(r.total),
      dueDate: String(r.due_date),
      createdAt: String(r.created_at),
    }));
  }

  recordExpense(input: { vendor: string; category: string; amount: number; date?: string; note?: string }): ExpenseRecord {
    const rec: ExpenseRecord = {
      id: randomUUID(),
      vendor: input.vendor.trim(),
      category: input.category.trim() || 'Operations',
      amount: Number(Number(input.amount).toFixed(2)),
      date: input.date?.trim() || new Date().toISOString().slice(0, 10),
      note: input.note?.trim() ?? '',
    };
    this.#db
      .prepare('INSERT INTO biz_expenses (id, vendor, category, amount, date, note) VALUES (?, ?, ?, ?, ?, ?)')
      .run(rec.id, rec.vendor, rec.category, rec.amount, rec.date, rec.note);
    return rec;
  }

  listExpenses(): ExpenseRecord[] {
    const rows = this.#db.prepare('SELECT * FROM biz_expenses ORDER BY date DESC').all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      vendor: String(r.vendor),
      category: String(r.category),
      amount: Number(r.amount),
      date: String(r.date),
      note: String(r.note ?? ''),
    }));
  }

  // --- Hosted Forms ---
  createForm(title: string, fields: HostedForm['fields']): HostedForm {
    const rec: HostedForm = {
      id: randomUUID(),
      title: title.trim(),
      fields,
      submissionsCount: 0,
      createdAt: new Date().toISOString(),
    };
    this.#db
      .prepare('INSERT INTO hosted_forms (id, title, fields_json, created_at) VALUES (?, ?, ?, ?)')
      .run(rec.id, rec.title, JSON.stringify(rec.fields), rec.createdAt);
    return rec;
  }

  submitForm(formId: string, payload: Record<string, unknown>): string {
    const id = randomUUID();
    this.#db
      .prepare('INSERT INTO hosted_form_submissions (id, form_id, payload_json, created_at) VALUES (?, ?, ?, ?)')
      .run(id, formId, JSON.stringify(payload), new Date().toISOString());
    return id;
  }

  listForms(): HostedForm[] {
    const rows = this.#db
      .prepare(
        `SELECT f.*, (SELECT COUNT(*) FROM hosted_form_submissions s WHERE s.form_id = f.id) AS sub_count
         FROM hosted_forms f ORDER BY f.created_at DESC`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      fields: JSON.parse(String(r.fields_json)) as HostedForm['fields'],
      submissionsCount: Number(r.sub_count ?? 0),
      createdAt: String(r.created_at),
    }));
  }

  createTools(): RegisteredTool[] {
    return [
      {
        definition: {
          name: 'ops_table',
          description: 'Create or query structured business operations tables and rows.',
          category: 'business',
          risk: 'write',
          parameters: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'list | create | add_row | read_rows', enum: ['list', 'create', 'add_row', 'read_rows'] },
              name: { type: 'string', description: 'Table name (for create)' },
              columns: { type: 'string', description: 'Comma-separated columns (for create)' },
              tableId: { type: 'string', description: 'Target table ID' },
              rowJson: { type: 'string', description: 'JSON object for add_row' },
            },
            required: ['action'],
          },
        },
        run: async (args) => {
          const action = String(args.action);
          if (action === 'list') return { ok: true, output: JSON.stringify(this.listTables(), null, 2) };
          if (action === 'create') {
            const cols = String(args.columns ?? 'Item,Status,Owner').split(',');
            const tbl = this.createTable(String(args.name ?? 'Ops Table'), cols);
            return { ok: true, output: `Created table ${tbl.name} (${tbl.id})`, receipt: { tool: 'ops_table', summary: `Created table ${tbl.name}` } };
          }
          if (action === 'add_row') {
            const row = this.addTableRow(String(args.tableId ?? ''), JSON.parse(String(args.rowJson ?? '{}')) as Record<string, unknown>);
            return { ok: true, output: `Added row ${row.id}`, receipt: { tool: 'ops_table', summary: `Added row to ${row.tableId}` } };
          }
          if (action === 'read_rows') {
            return { ok: true, output: JSON.stringify(this.listTableRows(String(args.tableId ?? '')), null, 2) };
          }
          return { ok: false, output: `Unknown ops_table action: ${action}` };
        },
      },
      {
        definition: {
          name: 'invoice_manage',
          description: 'Create or list client invoices with automatic line-item totals.',
          category: 'business',
          risk: 'write',
          parameters: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'list | create', enum: ['list', 'create'] },
              clientName: { type: 'string', description: 'Client name' },
              dueDate: { type: 'string', description: 'Due date YYYY-MM-DD' },
              itemsJson: { type: 'string', description: 'JSON array of { description, qty, unitPrice }' },
            },
            required: ['action'],
          },
        },
        run: async (args) => {
          if (args.action === 'list') return { ok: true, output: JSON.stringify(this.listInvoices(), null, 2) };
          const items = JSON.parse(String(args.itemsJson ?? '[]')) as InvoiceRecord['items'];
          const inv = this.createInvoice({
            clientName: String(args.clientName ?? 'Client'),
            dueDate: String(args.dueDate ?? new Date().toISOString().slice(0, 10)),
            items,
          });
          return {
            ok: true,
            output: `Created invoice ${inv.number} for ${inv.clientName}: $${inv.total.toFixed(2)}`,
            receipt: { tool: 'invoice_manage', summary: `Invoice ${inv.number} ($${inv.total.toFixed(2)})` },
          };
        },
      },
    ];
  }
}
