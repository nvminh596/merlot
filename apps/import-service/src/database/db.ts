import { ServiceDbOptions } from '@app/common';
import { InitImportsSchema1797379200000 } from './migrations/1797379200000-init-imports-schema';

export const IMPORTS_DB: ServiceDbOptions = {
  schema: 'imports',
  migrations: [InitImportsSchema1797379200000],
};
