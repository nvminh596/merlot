import { ServiceDbOptions } from '@app/common';
import { InitAuthSchema1797379200000 } from './migrations/1797379200000-init-auth-schema';

export const AUTH_DB: ServiceDbOptions = {
  schema: 'auth',
  migrations: [InitAuthSchema1797379200000],
};
