/**
 * Reading records through a `DataProvider`: all of them, or one, told apart from "no such record"
 * and from "could not be read".
 */

import type { FilterExpression } from '@zodal/core';
import type { DataProvider } from '@zodal/store';
import { canPushFilter } from './rule.js';

/**
 * Read every record (#60). Pages are only stable under a sort, so a provider that can sort on the id
 * field (`serverSort`) is paged sorted by id. One that cannot, but paginates server-side
 * (`serverPagination`), is paged in its natural order (#67): one unpaged read of a large remote table
 * may be too heavy, or refused, and such a server's own order is what its pages are built on. Any
 * other is read in one unpaged call; if that comes back capped (fewer rows than `total`), it is paged
 * after all. A server may cap its pages below the size asked: the size it gave is then used. One that
 * ignores the page asked for ends the read at its second page in a row with nothing new. A page that
 * cannot be read fails the whole read, unless all that is counted is already there; one the server
 * says is past the last ends it. Unsorted pages are
 * de-duplicated by id: the best an unsortable provider allows (a repeat is dropped; a skip cannot be seen).
 */
export const readAll = async <T extends Record<string, unknown>>(
  provider: DataProvider<T>,
  options: { pageSize: number; idField: string; filter?: FilterExpression },
): Promise<T[]> => (await readCounted(provider, options)).records;

/**
 * What a rejected page says. `end`: there is nothing there (416, or PostgREST's code for it). `maybe`:
 * servers answer so past the last page, but not only there (a 404 when access is lost, a 400 or a 422
 * past a window they do not page beyond). Anything else, an error without a status too: the page could
 * not be read.
 */
const refusalOf = (error: unknown): 'end' | 'maybe' | undefined => {
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown };
  if (status === 416 || code === 'PGRST103') return 'end';
  return status === 404 || status === 400 || status === 422 ? 'maybe' : undefined;
};

/**
 * {@link readAll}, and whether it gave exactly as many records as the provider counts. `toTheEnd`
 * does not take the provider's `total` for the end, but reads on to an empty or a short page.
 */
async function readCounted<T extends Record<string, unknown>>(
  provider: DataProvider<T>,
  { pageSize, idField, filter, toTheEnd = false }: { pageSize: number; idField: string; filter?: FilterExpression; toTheEnd?: boolean },
): Promise<{ records: T[]; complete: boolean }> {
  const base = filter ? { filter } : {};
  const caps = provider.getCapabilities?.();
  const sortable = caps?.serverSort === true || (Array.isArray(caps?.serverSort) && caps.serverSort.includes(idField));
  let size = pageSize;
  if (!sortable && caps?.serverPagination !== true) {
    const all = await provider.getList(base);
    if (!all.data.length || all.data.length >= all.total) return { records: all.data, complete: all.data.length === all.total };
    // Capped: page no larger than the cap, or every page would come back short and end the loop.
    size = Math.min(pageSize, all.data.length);
  }
  const params = sortable ? { ...base, sort: [{ id: idField, desc: false }] } : base;
  const out = new Map<string, T>();
  let counted: number | undefined; // not known: read on to an empty or a short page
  let repeats = 0;
  for (let page = 1; ; page++) {
    const before = out.size;
    const answer = await provider.getList({ ...params, pagination: { page, pageSize: size } }).catch((error: unknown) => {
      const refusal = page > 1 ? refusalOf(error) : undefined;
      if (refusal === 'end') return undefined;
      const notFound = (error as { status?: unknown } | null)?.status === 404;
      // All that is counted is here. Where the count is not trusted, the server must say so too.
      if (page > 1 && out.size === counted && (!toTheEnd || notFound)) return undefined;
      // Without a count: a 404, or a refusal right after a short first page. After full pages it may be
      // the server's window, with more behind it. Never proof that all was read: `complete` stays false.
      if (refusal === 'maybe' && counted === undefined && (notFound || (page === 2 && size < pageSize))) return undefined;
      throw error;
    });
    const data = answer?.data ?? [];
    counted = answer?.total ?? counted; // hand-written providers may leave it out
    if (page === 1 && data.length && data.length < size && data.length < (counted ?? Infinity)) size = data.length;
    for (const r of data) if (!out.has(String(r[idField]))) out.set(String(r[idField]), r);
    repeats = out.size === before ? repeats + 1 : 0;
    if (!data.length || data.length < size || repeats > 1 || (!toTheEnd && counted !== undefined && page * size >= counted)) {
      return { records: [...out.values()], complete: out.size === counted };
    }
  }
}

/** `{ record }`, `{ missing }`, or `{ error }` when it cannot be known. */
export type RecordRead<T> = { record: T } | { missing: true } | { error: unknown };

/**
 * Read one record. A `getOne` rejected with `NotFound` (`@zodal/store` 0.3) says missing. Any other
 * rejection is ambiguous (an older provider's missing item, or a failed read), so the records are
 * listed: by id where the provider filters, else all of them. "Missing" is said only on evidence: a
 * filter that is refused, or answered with other records, proves nothing, nor does a list that does
 * not give as many records as it counts.
 */
export async function readRecord<T extends Record<string, unknown>>(
  { provider, idField, pageSize }: { provider: DataProvider<T>; idField: string; pageSize: number },
  id: string,
): Promise<RecordRead<T>> {
  try {
    return { record: await provider.getOne(id) };
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === 'NotFound') return { missing: true };
    const hitIn = (records: readonly T[]) => records.find((r) => String(r[idField]) === id);
    // Ids are strings here; the records' own may be numbers, which a filter tells apart.
    const byId: FilterExpression =
      String(Number(id)) === id
        ? { or: [id, Number(id)].map((value) => ({ field: idField, operator: 'eq' as const, value })) }
        : { field: idField, operator: 'eq', value: id };
    if (canPushFilter(provider, byId)) {
      try {
        const { data, total } = await provider.getList({ filter: byId, pagination: { page: 1, pageSize: 1 } });
        const hit = hitIn(data);
        if (hit) return { record: hit };
        if (!data.length && total === 0) return { missing: true };
      } catch {
        // refused, or the store cannot be reached: the next read says which
      }
    }
    try {
      const { records, complete } = await readCounted(provider, { pageSize, idField, toTheEnd: true });
      const hit = hitIn(records);
      if (hit) return { record: hit };
      return complete ? { missing: true } : { error };
    } catch {
      return { error };
    }
  }
}
