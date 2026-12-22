/**
 * api.js — all OpenAlex fetch logic.
 * No UI, no state, no computation beyond what is needed to make API calls.
 * All exports are async functions. Callers pass AbortSignal where cancellation is needed.
 */

import {
  OPENALEX_BASE,
  OPENALEX_API_KEY,
  SOURCE_IDS,
  SOURCE_NAME_MATCH,
  SOURCE_LABELS,
  SELECTS,
  RESULTS_CAP,
  DISAMBIGUATION_LIMIT,
  API_DELAY_MS,
  MAX_REQUEST_URL_LENGTH,
} from './constants.js';
import { sanitizeTitlePhrase } from './utils.js';

// ─── Runtime API key ──────────────────────────────────────────────────────────
// Seeded from build-time env (local .env.local only). Public Pages builds leave
// VITE_OPENALEX_API_KEY unset — visitors paste their own key via setRuntimeApiKey.
// Precedence: user-entered key > build-time env key > no key.

let runtimeApiKey = OPENALEX_API_KEY;

/**
 * Sets the OpenAlex API key used by all subsequent apiFetch calls.
 * Pass empty string / null for key-less mode (does not re-seed from build-time env).
 * @param {string|null|undefined} key
 */
export function setRuntimeApiKey(key) {
  runtimeApiKey = (key ?? '').trim();
}

/**
 * Validates an OpenAlex API key via GET /rate-limit.
 * @param {string} key
 * @param {AbortSignal|undefined} signal
 * @returns {Promise<{ valid: boolean, creditsRemaining: number|null, remainingUsd: number|null }>}
 */
export async function checkApiKey(key, signal) {
  const url =
    `${OPENALEX_BASE}/rate-limit` +
    `?api_key=${encodeURIComponent(key)}`;
  // Bypass withApiKey — we pass the candidate key explicitly, not the runtime one.
  const res = await fetch(url, { signal });
  if (!res.ok) return { valid: false, creditsRemaining: null, remainingUsd: null };
  const data = await res.json();
  const rl = data?.rate_limit ?? {};
  return {
    valid: true,
    creditsRemaining: typeof rl.credits_remaining === 'number' ? rl.credits_remaining : null,
    remainingUsd: typeof rl.daily_remaining_usd === 'number' ? rl.daily_remaining_usd : null,
  };
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Appends api_key when a runtime or build-time key is set. */
function withApiKey(url) {
  if (!runtimeApiKey) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}api_key=${encodeURIComponent(runtimeApiKey)}`;
}

/**
 * Core fetch wrapper. Throws on non-2xx. Passes signal through.
 * @param {string} url
 * @param {AbortSignal|undefined} signal
 * @returns {Promise<Object>}
 */
async function apiFetch(url, signal) {
  const response = await fetch(withApiKey(url), { signal });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`OpenAlex ${response.status}: ${text.slice(0, 200)}`);
  }
  return response.json();
}

/**
 * Builds the filter string for a /works query.
 * All parameters are optional — omit to skip that filter clause.
 *
 * @param {{ sourceIds?: string[], topicIds?: string[], authorIds?: string[], fromDate?: string }} opts
 * @returns {string}  Comma-separated OpenAlex filter string
 */
/**
 * Returns true if an OpenAlex ID belongs to a subfield
 * (URI contains "/subfields/", e.g. "https://openalex.org/subfields/2202").
 */
function isSubfieldId(id) {
  return typeof id === 'string' && id.includes('/subfields/');
}

/**
 * @param {'OR'|'AND'} topicBooleanMode
 *   OR  — works matching ANY selected topic (default; uses | within filter key)
 *   AND — works matching ALL selected topics (each topic is a separate filter condition)
 */
function buildWorksFilter({
  sourceIds,
  topicIds,
  topicBooleanMode = 'OR',
  authorIds,
  fromDate,
  titlePhrases,
  titleBooleanMode = 'OR',
}) {
  const parts = [];

  if (sourceIds?.length) {
    parts.push(`primary_location.source.id:${sourceIds.join('|')}`);
  }

  if (topicIds?.length) {
    if (topicBooleanMode === 'AND') {
      // Each topic becomes its own filter clause — OpenAlex treats commas as AND
      for (const id of topicIds) {
        if (isSubfieldId(id)) parts.push(`primary_topic.subfield.id:${id}`);
        else                  parts.push(`topics.id:${id}`);
      }
    } else {
      // OR: pipe-separate within each filter key
      const leafIds = topicIds.filter(id => !isSubfieldId(id));
      const sfIds   = topicIds.filter(id =>  isSubfieldId(id));
      if (leafIds.length) parts.push(`topics.id:${leafIds.join('|')}`);
      if (sfIds.length)   parts.push(`primary_topic.subfield.id:${sfIds.join('|')}`);
    }
  }

  if (authorIds?.length) {
    parts.push(`authorships.author.id:${authorIds.join('|')}`);
  }
  if (fromDate) {
    parts.push(`from_publication_date:${fromDate}`);
  }

  if (titlePhrases?.length) {
    const quoted = titlePhrases.map(p => `"${sanitizeTitlePhrase(p)}"`);
    if (titleBooleanMode === 'AND') {
      for (const p of quoted) parts.push(`title.search:${p}`);
    } else {
      parts.push(`title.search:${quoted.join('|')}`);
    }
  }

  // Repository preprints are type:preprint in OpenAlex — not type:article.
  // Apply only when filtering by source; author-only queries omit this so
  // "All works" can return journal articles as well as preprints.
  if (sourceIds?.length) {
    parts.push('type:preprint');
  }

  return parts.join(',');
}

/**
 * Builds the longest /works request URL (full works select + sort + page).
 * Throws a user-facing Error if the encoded URL exceeds MAX_REQUEST_URL_LENGTH.
 */
function buildWorksRequestUrl(filter, { perPage = 200, page = 1, select = SELECTS.works } = {}) {
  const url =
    `${OPENALEX_BASE}/works` +
    `?filter=${encodeURIComponent(filter)}` +
    `&per_page=${perPage}` +
    `&page=${page}` +
    `&select=${select}` +
    `&sort=publication_date:desc`;

  if (url.length > MAX_REQUEST_URL_LENGTH) {
    throw new Error(
      'Title phrases are too long to search; shorten or remove some'
    );
  }
  return url;
}

// ─── Startup verification ─────────────────────────────────────────────────────

/**
 * Verifies that hardcoded source IDs still resolve to the expected display_name
 * values. Prefers one batched /sources request; falls back to per-ID lookups.
 * Non-blocking — callers show a warning banner. Never throws.
 *
 * @returns {Promise<string|null>}  Warning string, or null if all IDs are valid.
 */
export async function verifySourceIds() {
  const entries = Object.entries(SOURCE_IDS);
  let results = null;
  try {
    // Batch: filter=openalex:S1|S2|… (tested live; plain filter=id: is rejected)
    const ids = entries.map(([, id]) => id).join('|');
    const data = await apiFetch(
      `${OPENALEX_BASE}/sources?filter=openalex:${ids}&select=id,display_name&per_page=${entries.length}`
    );
    results = data.results ?? [];
  } catch {
    // Batch rejected or failed — fall back to individual lookups below
    results = null;
  }

  const warnings = [];

  if (results) {
    const found = new Map();
    for (const src of results) {
      const shortId = (src.id ?? '').replace('https://openalex.org/', '');
      found.set(shortId, src);
    }
    for (const [key, id] of entries) {
      const src = found.get(id);
      if (!src) {
        warnings.push(
          `Could not verify ${SOURCE_LABELS[key] ?? key} source ID (${id})`
        );
        continue;
      }
      const nameOk = src.display_name?.toLowerCase().includes(SOURCE_NAME_MATCH[key]);
      if (!nameOk) {
        warnings.push(
          `${SOURCE_LABELS[key] ?? key} source ID may have changed (got "${src.display_name}")`
        );
      }
    }
  } else {
    for (const [key, id] of entries) {
      try {
        const data = await apiFetch(
          `${OPENALEX_BASE}/sources/${id}?select=id,display_name`
        );
        const nameOk = data.display_name?.toLowerCase().includes(SOURCE_NAME_MATCH[key]);
        if (!nameOk) {
          warnings.push(
            `${SOURCE_LABELS[key] ?? key} source ID may have changed (got "${data.display_name}")`
          );
        }
      } catch {
        warnings.push(
          `Could not verify ${SOURCE_LABELS[key] ?? key} source ID (${id})`
        );
      }
    }
  }

  return warnings.length ? `Source ID warning: ${warnings.join(' · ')}` : null;
}

// ─── Topic autofill ───────────────────────────────────────────────────────────

/**
 * Searches OpenAlex for topics AND subfields in parallel, merges the results.
 *
 * /topics  → leaf-level topics (~4,500). Objects have a `subfield` parent property.
 * /subfields → subfields (~254). Objects have only `field` + `domain` parents.
 *
 * Subfields are shown first (they match broader searches like "Aerospace Engineering").
 * Combined result is capped at 10.
 *
 * @param {string} query
 * @param {AbortSignal|undefined} signal
 * @returns {Promise<Object[]>}
 */
export async function searchTopics(query, signal) {
  const enc = encodeURIComponent(query);

  const [topicsData, subfieldsData] = await Promise.all([
    apiFetch(
      `${OPENALEX_BASE}/topics?search=${enc}&per_page=7&select=${SELECTS.topicAutofill}`,
      signal
    ),
    apiFetch(
      `${OPENALEX_BASE}/subfields?search=${enc}&per_page=5&select=${SELECTS.subfieldAutofill}`,
      signal
    ).catch(() => ({ results: [] })), // /subfields is best-effort
  ]);

  const topics    = topicsData.results    ?? [];
  const subfields = subfieldsData.results ?? [];

  // Subfields appear first; deduplicate by id in case of overlap
  const seen = new Set();
  const merged = [];
  for (const item of [...subfields, ...topics]) {
    if (!seen.has(item.id)) { seen.add(item.id); merged.push(item); }
  }
  return merged.slice(0, 10);
}

// ─── Pre-flight count check ───────────────────────────────────────────────────

/**
 * Fetches only meta.count for a given filter — used before every topic/import
 * fetch to warn the user if the result set is too large or empty.
 *
 * NOT used in Author mode (naturally bounded by author ID).
 *
 * @param {{ sourceIds: string[], topicIds?: string[], authorIds?: string[], fromDate: string }} opts
 * @param {AbortSignal|undefined} signal
 * @returns {Promise<number>}
 */
export async function preflightCount(
  { sourceIds, topicIds, topicBooleanMode, authorIds, fromDate, titlePhrases, titleBooleanMode },
  signal
) {
  const filter = buildWorksFilter({
    sourceIds, topicIds, topicBooleanMode, authorIds, fromDate, titlePhrases, titleBooleanMode,
  });
  // Guard against the longest works URL (not the short preflight one) so typed
  // and loaded phrases both fail before any request that would 414.
  buildWorksRequestUrl(filter);
  const url = buildWorksRequestUrl(filter, {
    perPage: 1,
    page: 1,
    select: SELECTS.preflightCount,
  });

  const data = await apiFetch(url, signal);
  return data.meta?.count ?? 0;
}

// ─── Works fetch ──────────────────────────────────────────────────────────────

/**
 * Fetches works with the given filter, paginating until RESULTS_CAP is reached
 * or there are no more results. Slices to RESULTS_CAP before returning —
 * never truncates mid-page.
 *
 * Calls onProgress(fetched, total) after each page.
 *
 * @param {{
 *   sourceIds?: string[],
 *   topicIds?:  string[],
 *   authorIds?: string[],
 *   fromDate:   string,
 *   onProgress?: (fetched: number, total: number) => void,
 *   signal?:    AbortSignal
 * }} opts
 * @returns {Promise<Object[]>}  Work objects
 */
export async function fetchWorks({
  sourceIds,
  topicIds,
  topicBooleanMode,
  authorIds,
  fromDate,
  titlePhrases,
  titleBooleanMode,
  onProgress,
  signal,
}) {
  const filter = buildWorksFilter({
    sourceIds, topicIds, topicBooleanMode, authorIds, fromDate, titlePhrases, titleBooleanMode,
  });
  const results = [];
  let page = 1;
  let reportedTotal = null;

  while (true) {
    if (signal?.aborted) {
      throw new DOMException('Fetch cancelled', 'AbortError');
    }

    const url = buildWorksRequestUrl(filter, { perPage: 200, page });

    const data = await apiFetch(url, signal);

    if (reportedTotal === null) reportedTotal = data.meta?.count ?? 0;

    const pageWorks = data.results ?? [];
    results.push(...pageWorks);

    if (onProgress) onProgress(results.length, reportedTotal);

    // Stop if: partial page (last page), cap reached, or no results
    const done =
      pageWorks.length < 200 ||
      results.length >= RESULTS_CAP ||
      pageWorks.length === 0;

    if (done) break;

    page++;
    await delay(API_DELAY_MS);
  }

  return results.slice(0, RESULTS_CAP);
}

// ─── Author disambiguation ────────────────────────────────────────────────────

/**
 * Searches for authors by name. Returns up to DISAMBIGUATION_LIMIT candidates
 * for the disambiguation card.
 *
 * @param {string} query
 * @param {AbortSignal|undefined} signal
 * @returns {Promise<Object[]>}
 */
export async function searchAuthors(query, signal) {
  const url =
    `${OPENALEX_BASE}/authors` +
    `?search=${encodeURIComponent(query)}` +
    `&per_page=${DISAMBIGUATION_LIMIT}` +
    `&select=${SELECTS.authors}`;

  const data = await apiFetch(url, signal);
  return data.results ?? [];
}

/**
 * Resolves a single author by ORCID, bypassing name search.
 * Returns the author object or null if not found.
 *
 * @param {string} orcid  e.g. "0000-0000-0000-0000"
 * @param {AbortSignal|undefined} signal
 * @returns {Promise<Object|null>}
 */
export async function searchAuthorByOrcid(orcid, signal) {
  const url =
    `${OPENALEX_BASE}/authors` +
    `?filter=orcid:${encodeURIComponent(orcid)}` +
    `&select=${SELECTS.authors}`;

  const data = await apiFetch(url, signal);
  return data.results?.[0] ?? null;
}

// ─── Author profile — on-demand calls ────────────────────────────────────────
// These are triggered per result card, never preloaded for the full list.

/**
 * Fetches career summary for an author (profile call 1).
 *
 * @param {string} authorId  OpenAlex author ID (full URI or short ID)
 * @param {AbortSignal|undefined} signal
 * @returns {Promise<Object>}  Author object
 */
export async function fetchAuthorCareer(authorId, signal) {
  const id = normaliseId(authorId);
  const url = `${OPENALEX_BASE}/authors/${id}?select=${SELECTS.authorCareer}`;
  return apiFetch(url, signal);
}

/**
 * Fetches the author's earliest work to derive "Publishing since YYYY" (profile call 2).
 *
 * @param {string} authorId
 * @param {AbortSignal|undefined} signal
 * @returns {Promise<Object|null>}  Earliest work object, or null
 */
export async function fetchAuthorEarliestWork(authorId, signal) {
  const id = normaliseId(authorId);
  const url =
    `${OPENALEX_BASE}/works` +
    `?filter=authorships.author.id:${id}` +
    `&sort=publication_date:asc` +
    `&per_page=1` +
    `&select=${SELECTS.authorEarliest}`;

  const data = await apiFetch(url, signal);
  return data.results?.[0] ?? null;
}

/**
 * Fetches the author's 10 most recent works to derive "Usually publishes in: ..."
 * (profile call 3).
 *
 * @param {string} authorId
 * @param {AbortSignal|undefined} signal
 * @returns {Promise<Object[]>}  Up to 10 recent work objects
 */
export async function fetchAuthorRecentVenues(authorId, signal) {
  const id = normaliseId(authorId);
  const url =
    `${OPENALEX_BASE}/works` +
    `?filter=authorships.author.id:${id}` +
    `&sort=publication_date:desc` +
    `&per_page=10` +
    `&select=${SELECTS.authorRecentVenues}`;

  const data = await apiFetch(url, signal);
  return data.results ?? [];
}

// ─── Utilities ────────────────────────────────────────────────────────────────

/**
 * Strips the OpenAlex base URI prefix from an ID if present.
 * e.g. "https://openalex.org/A5023888391" → "A5023888391"
 */
function normaliseId(id) {
  return id?.replace('https://openalex.org/', '') ?? id;
}
