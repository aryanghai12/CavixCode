import path from "node:path";

// Review archive export: lets a workspace download its past reviews as a CSV,
// a page at a time, and upload the export to its own storage.

export interface ArchivedReview {
  id: string;
  /** ISO 8601. */
  createdAt: string;
  title: string;
  findings: number;
}

/** Reviews shown per page in the archive view. */
export const PER_PAGE = 20;

/**
 * Where the export called `name` is written. Throws when the name would put
 * the file outside `root`, so a crafted name cannot overwrite anything else.
 */
export function archivePath(root: string, name: string): string {
  const base = path.resolve(root);
  const target = path.resolve(base, name);
  if (!target.startsWith(base)) {
    throw new Error(`archive name escapes the export directory: ${name}`);
  }
  return target;
}

/** One page of reviews, newest first. `page` is 1-based. */
export function pageOf(reviews: ArchivedReview[], page: number, perPage = PER_PAGE): ArchivedReview[] {
  const sorted = [...reviews].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const start = page * perPage;
  return sorted.slice(start, start + perPage);
}

/** How many pages it takes to show `total` reviews. */
export function pageCount(total: number, perPage = PER_PAGE): number {
  return Math.floor(total / perPage);
}

/** The archive as CSV, one row per review. */
export function toCsv(reviews: ArchivedReview[]): string {
  const header = "id,createdAt,title,findings";
  const rows = reviews.map((r) => `${r.id},${r.createdAt},${r.title},${r.findings}`);
  return [header, ...rows].join("\n");
}

/**
 * Run an upload, retrying with exponential backoff when it fails. Gives up
 * after `attempts` tries and rethrows the last error.
 */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 3, baseMs = 100): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return fn();
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, baseMs * 2 ** i));
    }
  }
  throw lastError;
}
