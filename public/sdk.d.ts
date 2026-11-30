export type Stored<T> = T & { id: string; _rev: number; _createdAt: string; _updatedAt: string };

export interface ListOptions {
  where?: Record<string, string | number | boolean | Partial<Record<'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'in', string | number | boolean>>>;
  sort?: string;
  limit?: number;
  offset?: number;
  q?: string;
  fields?: string[];
}

export interface Collection<T> {
  list(options?: ListOptions): Promise<{ data: Stored<T>[]; total: number; limit: number; offset: number }>;
  get(id: string): Promise<Stored<T>>;
  create(record: T): Promise<Stored<T>>;
  createMany(records: T[]): Promise<Stored<T>[]>;
  update(id: string, changes: Partial<T>, options?: { rev?: number }): Promise<Stored<T>>;
  remove(id: string, options?: { rev?: number }): Promise<Stored<T>>;
}

export class StashError extends Error {
  status: number;
  retryAfter?: number;
}

export function createClient(config: { url: string; key?: string; fetch?: typeof fetch }): {
  collection<T = Record<string, unknown>>(name: string): Collection<T>;
  upload(file: Blob, options?: { name?: string; visibility?: 'public' | 'private' }): Promise<{ path: string; url: string; size: number; visibility: string }>;
};
