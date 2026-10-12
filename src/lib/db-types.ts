export interface QueryResult<Row> {
  rows: Row[];
}

export interface Queryable {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<Row>>;
}

export interface TransactionClient extends Queryable {
  release(): void;
}

export interface Database extends Queryable {
  connect(): Promise<TransactionClient>;
}