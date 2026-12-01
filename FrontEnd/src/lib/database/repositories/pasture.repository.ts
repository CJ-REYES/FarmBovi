import type { LocalPasture } from '../schema';
import { BaseTransactionalRepository } from './base-transactional.repository';

export const PastureRepository = new BaseTransactionalRepository<LocalPasture>('pastures');
