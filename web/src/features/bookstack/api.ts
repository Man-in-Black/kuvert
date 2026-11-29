/** API-Zugriffe und Query-Hooks für die BookStack-Anbindung. */
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  BookStackAdminConfig,
  BookStackBook,
  BookStackBookContents,
  BookStackItemType,
  BookStackPage,
  BookStackSearchResult,
  BookStackUserConfig,
} from '@kuvert/shared';
import { api } from '@/lib/api';

export const bk = {
  all: ['bookstack'] as const,
  config: ['bookstack', 'config'] as const,
  adminConfig: ['bookstack', 'admin-config'] as const,
  books: ['bookstack', 'books'] as const,
  book: (id: number) => ['bookstack', 'book', id] as const,
  page: (id: number) => ['bookstack', 'page', id] as const,
  search: (q: string, type: BookStackItemType | undefined, page: number) => ['bookstack', 'search', q, type ?? '', page] as const,
};

export function useBookStackConfig() {
  return useQuery({ queryKey: bk.config, queryFn: () => api<BookStackUserConfig>('/bookstack/me/config'), staleTime: 60_000 });
}

export function useBookStackAdminConfig() {
  return useQuery({ queryKey: bk.adminConfig, queryFn: () => api<BookStackAdminConfig>('/bookstack/admin/config') });
}

export function useBookStackBooks(enabled: boolean) {
  return useQuery({ queryKey: bk.books, queryFn: () => api<BookStackBook[]>('/bookstack/books'), enabled, retry: false, staleTime: 5 * 60_000 });
}

export function useBookStackBook(id: number | undefined, enabled = true) {
  return useQuery({
    queryKey: bk.book(id ?? 0),
    queryFn: () => api<BookStackBookContents>(`/bookstack/books/${id}`),
    enabled: enabled && !!id,
    retry: false,
    staleTime: 60_000,
  });
}

export function useBookStackPage(id: number | undefined) {
  return useQuery({ queryKey: bk.page(id ?? 0), queryFn: () => api<BookStackPage>(`/bookstack/pages/${id}`), enabled: !!id, retry: false, staleTime: 60_000 });
}

export function useBookStackSearch(q: string, type: BookStackItemType | undefined, page: number, pageSize: number, enabled: boolean) {
  return useQuery({
    queryKey: bk.search(q, type, page),
    queryFn: () => api<BookStackSearchResult>('/bookstack/search', { query: { q, type, page, pageSize } }),
    enabled: enabled && q.length >= 2,
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 30_000,
  });
}

export const TYPE_LABEL: Record<BookStackItemType, string> = { page: 'Seite', chapter: 'Kapitel', book: 'Buch', bookshelf: 'Regal' };
