import { TableDefinition } from '../typed/program';

export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;

export interface DatabaseTable extends TableDefinition {
    /** Name in the file, with the ID of its owner. A command can never choose it. */
    physical: string;
}

export interface WhereCondition {
    column: string;
    op: 'is' | 'above' | 'below' | 'atLeast' | 'atMost' | 'in' | 'startsWith';
    value: SqlValue | SqlValue[];
}

interface OnFile {
    file: string;
    maxBytes: number;
}

export type TableOperation =
    | {
          op: 'find';
          where: WhereCondition[];
          orderBy?: string;
          descending?: boolean;
          limit: number;
      }
    | { op: 'count' | 'deleteWhere'; where: WhereCondition[] }
    | { op: 'insert' | 'save'; row: Row }
    | { op: 'update'; key: SqlValue; changes: Row }
    | { op: 'add'; key: SqlValue; amounts: Row; min?: number; max?: number }
    | { op: 'delete'; key: SqlValue }
    | { op: 'forget'; user: string }
    | { op: 'drop' };

export type DatabaseRequest =
    | { op: 'ping' }
    | (OnFile & { op: 'create'; tables: DatabaseTable[] })
    | (OnFile & { op: 'backup'; target: string })
    | (OnFile & { op: 'close' })
    | (OnFile & {
          table: DatabaseTable;
          maxRows: number;
          /** Rows that the budget still allows to read */
          maxRead: number;
      } & TableOperation);

export type DatabaseAnswer =
    | { id: number; ok: true; result: unknown; read: number; written: number }
    | { id: number; ok: false; known: boolean; budget: boolean; message: string };
