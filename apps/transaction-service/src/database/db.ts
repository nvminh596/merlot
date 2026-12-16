import { ServiceDbOptions } from '@app/common';
import { InitTransactionsSchema1797379200000 } from './migrations/1797379200000-init-transactions-schema';
import { TransactionsImportKeysetIndex1797465600000 } from './migrations/1797465600000-transactions-import-keyset-index';
import { ImportRefsCheckpoint1797552000000 } from './migrations/1797552000000-import-refs-checkpoint';

export const TRANSACTIONS_DB: ServiceDbOptions = {
  schema: 'transactions',
  migrations: [
    InitTransactionsSchema1797379200000,
    TransactionsImportKeysetIndex1797465600000,
    ImportRefsCheckpoint1797552000000,
  ],
};
