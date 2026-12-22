import React, { useState, useEffect, useRef } from 'react';
import { COLORS, FONTS, SOURCE_IDS, SOURCE_LABELS, RESULTS_CAP } from './constants.js';
import {
  verifySourceIds,
  preflightCount as apiFetchPreflightCount,
  fetchWorks,
  searchTopics,
  setRuntimeApiKey,
  checkApiKey,
} from './api.js';
import { getFromDate, normaliseImportId } from './utils.js';
import SearchPanel from './components/SearchPanel.jsx';
import ResultList from './components/ResultList.jsx';
import ApiKeySettings from './components/ApiKeySettings.jsx';

const API_KEY_STORAGE = 'gem_finder_openalex_api_key';
const KEY_VALIDATE_DEBOUNCE_MS = 500;

function isAuthOrBudgetError(msg) {
  if (!msg) return false;
  return /\b(401|403|429)\b/.test(msg) ||
    /rate limit|insufficient budget|unauthorized|invalid.*key|api.?key/i.test(msg);
}

export default function App() {
  // ─── Search configuration ──────────────────────────────────────────────────
  const [searchMode, setSearchMode]     = useState('topic');   // 'topic'|'author'|'import'|'title'
  // Default: arXiv + chemRxiv (bioRxiv/medRxiv off until the user opts in)
  const [repositories, setRepositories] = useState(() =>
    Object.fromEntries(Object.keys(SOURCE_IDS).map(k => [k, k === 'arxiv' || k === 'chemrxiv']))
  );
  const [timeWindow, setTimeWindow]     = useState('2w');      // '1w'|'2w'|'1m'|'3m'|'custom'
  const [customFrom, setCustomFrom]     = useState(null);      // ISO string | null

  // ─── Topic mode ───────────────────────────────────────────────────────────
  const [selectedTopics, setSelectedTopics]       = useState([]);   // [{ id, display_name, level, parentField }]
  const [topicBooleanMode, setTopicBooleanMode]   = useState('OR'); // 'OR' | 'AND'

  // ─── Title phrase filter (standalone mode + refinement) ───────────────────
  const [titlePhrases, setTitlePhrases]         = useState([]);   // string[]
  const [titleBooleanMode, setTitleBooleanMode] = useState('OR'); // 'OR' | 'AND'

  // ─── Author mode (Phase 4) ────────────────────────────────────────────────
  const [authorQuery, setAuthorQuery]         = useState('');
  const [confirmedAuthor, setConfirmedAuthor] = useState(null);
  const [authorAllWorks, setAuthorAllWorks]   = useState(false);

  // ─── Import mode (Phase 5) ───────────────────────────────────────────────
  const [importedItems,     setImportedItems]     = useState([]);        // [{ type, openalex_id, display_name, notes, orcid }] — full list
  const [activeImportIds,   setActiveImportIds]   = useState(new Set()); // Set<"type:openalex_id"> — selected for search (≤25)
  const [importAuthorScope, setImportAuthorScope] = useState('all');     // 'all' | 'repository'

  // ─── Fetch state ──────────────────────────────────────────────────────────
  const [phase, setPhase]                   = useState('idle'); // 'idle'|'preflight'|'running'|'done'|'error'
  const [preflightCount, setPreflightCount] = useState(null);
  const [logLine, setLogLine]               = useState('');
  const [errorMsg, setErrorMsg]             = useState('');
  const [results, setResults]               = useState([]);
  const [fetchProgress, setFetchProgress]   = useState({ fetched: 0, total: 0 });

  // ─── Results UI ───────────────────────────────────────────────────────────
  const [expandedCards, setExpandedCards]         = useState(new Set());        // Set<work_id>
  const [loadedProfiles, setLoadedProfiles]       = useState(new Map());        // Map<author_id, ProfileObject>
  const [selectedForExport, setSelectedForExport] = useState(new Set());        // Set<work_id>
  const [sortKey, setSortKey]                     = useState('date');           // 'date'|'citations'|'likelihood'
  const [contextNote, setContextNote]             = useState('');               // optional info tip shown above results
  const [importMatchMap, setImportMatchMap]       = useState(new Map());        // Map<work_id, string> — matched criterion label per work
  const [exampleLoading, setExampleLoading]       = useState(null);             // query string of in-flight example click

  // ─── OpenAlex API key (bring-your-own) ─────────────────────────────────────
  const [userApiKey, setUserApiKey] = useState(
    () => localStorage.getItem(API_KEY_STORAGE) || ''
  );
  const [keyStatus, setKeyStatus]             = useState(null); // null | 'checking' | 'valid' | 'invalid'
  const [keyCredits, setKeyCredits]           = useState(null);
  const [keyRemainingUsd, setKeyRemainingUsd] = useState(null);
  const keyValidateAbortRef = useRef(null);
  const keyValidateTimerRef = useRef(null);

  // ─── Startup warning ──────────────────────────────────────────────────────
  const [sourceWarning, setSourceWarning] = useState(null);

  // ─── Abort controller ─────────────────────────────────────────────────────
  const abortRef = useRef(null);

  // ─── API key: persist + validate (debounced) ───────────────────────────────
  useEffect(() => {
    const trimmed = userApiKey.trim();

    if (keyValidateTimerRef.current) clearTimeout(keyValidateTimerRef.current);
    keyValidateAbortRef.current?.abort();

    if (!trimmed) {
      localStorage.removeItem(API_KEY_STORAGE);
      setRuntimeApiKey('');
      setKeyStatus(null);
      setKeyCredits(null);
      setKeyRemainingUsd(null);
      return;
    }

    localStorage.setItem(API_KEY_STORAGE, trimmed);
    // Optimistic attach — revoked immediately if validation fails, so a bad key
    // never sits silently ready for a real search.
    setRuntimeApiKey(trimmed);
    setKeyStatus('checking');

    keyValidateTimerRef.current = setTimeout(async () => {
      keyValidateAbortRef.current = new AbortController();
      try {
        const result = await checkApiKey(trimmed, keyValidateAbortRef.current.signal);
        if (result.valid) {
          setRuntimeApiKey(trimmed);
          setKeyStatus('valid');
          setKeyCredits(result.creditsRemaining);
          setKeyRemainingUsd(result.remainingUsd);
        } else {
          setRuntimeApiKey('');
          setKeyStatus('invalid');
          setKeyCredits(null);
          setKeyRemainingUsd(null);
        }
      } catch (err) {
        if (err.name === 'AbortError') return;
        setRuntimeApiKey('');
        setKeyStatus('invalid');
        setKeyCredits(null);
        setKeyRemainingUsd(null);
      }
    }, KEY_VALIDATE_DEBOUNCE_MS);

    return () => {
      if (keyValidateTimerRef.current) clearTimeout(keyValidateTimerRef.current);
      keyValidateAbortRef.current?.abort();
    };
  }, [userApiKey]);

  function clearApiKey() {
    setUserApiKey('');
  }

  // ─── Startup — verify source IDs (non-blocking) ───────────────────────────
  useEffect(() => {
    verifySourceIds().then(warning => {
      if (warning) setSourceWarning(warning);
    });
  }, []);

  // ─── Search orchestration ─────────────────────────────────────────────────
  async function handleSearch() {
    // Build source ID list from repository selection
    const sourceIds = Object.entries(repositories)
      .filter(([, enabled]) => enabled)
      .map(([key]) => SOURCE_IDS[key]);

    // Repo selection is only required for modes that filter by source.
    // Author mode fetches from all sources; import-author-only is the same.
    const activeImportItems = importedItems.filter(
      item => activeImportIds.has(`${item.type}:${item.openalex_id}`)
    );
    const needsSourceIds =
      searchMode === 'topic' ||
      searchMode === 'title' ||
      (searchMode === 'import' &&
        activeImportItems.some(i => i.type === 'topic' || i.type === 'subfield'));

    if (needsSourceIds && sourceIds.length === 0) {
      setErrorMsg('Select at least one repository.');
      setPhase('error');
      return;
    }

    if (searchMode === 'title' && titlePhrases.length === 0) {
      setErrorMsg('Enter at least one title phrase.');
      setPhase('error');
      return;
    }

    let fromDate;
    try {
      fromDate = getFromDate(timeWindow, customFrom);
    } catch (err) {
      setErrorMsg(err.message);
      setPhase('error');
      return;
    }

    // Fresh abort controller for this search
    abortRef.current?.abort();
    abortRef.current = new AbortController();
    const signal = abortRef.current.signal;

    // Reset results state
    setResults([]);
    setSelectedForExport(new Set());
    setExpandedCards(new Set());
    setPreflightCount(null);
    setErrorMsg('');
    setFetchProgress({ fetched: 0, total: 0 });
    setContextNote('');
    setImportMatchMap(new Map());

    try {
      if (searchMode === 'topic') {
        await runTopicSearch({ sourceIds, fromDate, topicBooleanMode, signal });
      } else if (searchMode === 'title') {
        await runTitleSearch({ sourceIds, fromDate, signal });
      } else if (searchMode === 'author') {
        await runAuthorSearch({ fromDate, signal });
      } else if (searchMode === 'import') {
        await runImportSearch({ sourceIds, fromDate, signal });
      }
    } catch (err) {
      if (err.name === 'AbortError') {
        setPhase('idle');
        setLogLine('');
      } else {
        setPhase('error');
        const hasUserKey = Boolean(userApiKey.trim()) && keyStatus === 'valid';
        if (hasUserKey && isAuthOrBudgetError(err.message)) {
          setErrorMsg(
            'Your API key may be invalid or its daily budget is used up. ' +
            'Remove it in Settings to fall back to the shared free tier, or ' +
            'check it at openalex.org/settings/api.'
          );
        } else {
          setErrorMsg(err.message);
        }
      }
    }
  }

  async function runTopicSearch({ sourceIds, fromDate, topicBooleanMode, signal }) {
    const topicIds = selectedTopics.map(t => t.id);

    // ── Preflight ──
    setPhase('preflight');
    setLogLine('Checking result count…');

    const count = await apiFetchPreflightCount(
      { sourceIds, topicIds, topicBooleanMode, titlePhrases, titleBooleanMode, fromDate },
      signal
    );
    setPreflightCount(count);

    if (count === 0) {
      setPhase('done');
      setLogLine('');
      setResults([]);
      return;
    }

    // ── Fetch ──
    setPhase('running');
    setLogLine(`Fetching results… 0 of ${Math.min(count, RESULTS_CAP)}`);

    const works = await fetchWorks({
      sourceIds,
      topicIds,
      topicBooleanMode,
      titlePhrases,
      titleBooleanMode,
      fromDate,
      signal,
      onProgress: (fetched, total) => {
        setFetchProgress({ fetched, total });
        setLogLine(`Fetching results… ${fetched} of ${Math.min(total, RESULTS_CAP)}`);
      },
    });

    setResults(works);
    setPhase('done');
    setLogLine('');
  }

  async function runTitleSearch({ sourceIds, fromDate, signal }) {
    setPhase('preflight');
    setLogLine('Checking result count…');

    const count = await apiFetchPreflightCount(
      { sourceIds, titlePhrases, titleBooleanMode, fromDate },
      signal
    );
    setPreflightCount(count);

    if (count === 0) {
      setPhase('done');
      setLogLine('');
      setResults([]);
      return;
    }

    setPhase('running');
    setLogLine(`Fetching results… 0 of ${Math.min(count, RESULTS_CAP)}`);

    const works = await fetchWorks({
      sourceIds,
      titlePhrases,
      titleBooleanMode,
      fromDate,
      signal,
      onProgress: (fetched, total) => {
        setFetchProgress({ fetched, total });
        setLogLine(`Fetching results… ${fetched} of ${Math.min(total, RESULTS_CAP)}`);
      },
    });

    setResults(works);
    setPhase('done');
    setLogLine('');
  }

  async function runAuthorSearch({ fromDate, signal }) {
    // No pre-flight — author fetch is naturally bounded
    setPhase('running');
    setLogLine('Fetching author works…');

    const works = await fetchWorks({
      authorIds: [confirmedAuthor.id],
      titlePhrases,
      titleBooleanMode,
      fromDate,
      signal,
      onProgress: (fetched, total) => {
        setFetchProgress({ fetched, total });
        setLogLine(`Fetching results… ${fetched} of ${Math.min(total, RESULTS_CAP)}`);
      },
    });

    // Repository-only: client-side filter (guards against incomplete metadata)
    const filtered = authorAllWorks
      ? works
      : works.filter(w => w.primary_location?.source?.type === 'repository');

    setResults(filtered);
    setPhase('done');
    setLogLine('');

    // Contextual suggestions based on result count
    if (filtered.length === 0 && !authorAllWorks) {
      setContextNote(
        'No preprints found. Switch to \u2018All works\u2019 to see all this author\u2019s publications, or extend the time window.'
      );
    } else if (authorAllWorks && filtered.length < 5 && ['1w', '2w', '1m'].includes(timeWindow)) {
      setContextNote(
        'Few results found. Try extending to Last 3 months to see more of this author\u2019s recent output.'
      );
    }
  }

  async function runImportSearch({ sourceIds, fromDate, signal }) {
    const activeItems   = importedItems.filter(
      item => activeImportIds.has(`${item.type}:${item.openalex_id}`)
    );
    const importTopics  = activeItems.filter(i => i.type === 'topic' || i.type === 'subfield');
    const importAuthors = activeItems.filter(i => i.type === 'author');

    // workMap accumulates results: work_id → { work, criteria: Set<displayName> }
    const workMap = new Map();

    // Helper: merge a fetched work into workMap with its matched criterion labels
    function addWorks(works, getCriteria) {
      for (const work of works) {
        const criteria = getCriteria(work);
        if (!workMap.has(work.id)) {
          workMap.set(work.id, { work, criteria: new Set(criteria) });
        } else {
          for (const c of criteria) workMap.get(work.id).criteria.add(c);
        }
      }
    }

    // ── Topics fetch ──
    if (importTopics.length > 0) {
      const topicIds = importTopics.map(t => normaliseImportId(t.type, t.openalex_id));

      setPhase('preflight');
      setLogLine('Checking result count…');
      const count = await apiFetchPreflightCount({
        sourceIds, topicIds, topicBooleanMode: 'OR', titlePhrases, titleBooleanMode, fromDate,
      }, signal);
      setPreflightCount(count);

      if (count > 0) {
        setPhase('running');
        setLogLine(`Fetching topic results… 0 of ${Math.min(count, RESULTS_CAP)}`);
        const works = await fetchWorks({
          sourceIds,
          topicIds,
          topicBooleanMode: 'OR',
          titlePhrases,
          titleBooleanMode,
          fromDate,
          signal,
          onProgress: (fetched, total) => {
            setFetchProgress({ fetched, total });
            setLogLine(`Fetching topic results… ${fetched} of ${Math.min(total, RESULTS_CAP)}`);
          },
        });

        // Match each work to which imported topics it belongs to
        addWorks(works, work => {
          const workTopicUris = new Set([
            ...(work.topics ?? []).map(t => t.id),
            work.primary_topic?.subfield?.id,
          ].filter(Boolean));
          return importTopics
            .filter(t => workTopicUris.has(normaliseImportId(t.type, t.openalex_id)))
            .map(t => t.display_name);
        });
      }
    }

    // ── Authors fetch ──
    if (importAuthors.length > 0) {
      const authorIds = importAuthors.map(a => normaliseImportId('author', a.openalex_id));

      setPhase('running');
      setLogLine('Fetching author results…');
      let authorWorks = await fetchWorks({
        authorIds,
        titlePhrases,
        titleBooleanMode,
        fromDate,
        signal,
        onProgress: (fetched, total) => {
          setFetchProgress({ fetched, total });
          setLogLine(`Fetching author results… ${fetched} of ${Math.min(total, RESULTS_CAP)}`);
        },
      });

      if (importAuthorScope === 'repository') {
        authorWorks = authorWorks.filter(
          w => w.primary_location?.source?.type === 'repository'
        );
      }

      const works = authorWorks;

      // Match each work to which imported authors it contains
      addWorks(works, work => {
        const workAuthorUris = new Set(
          (work.authorships ?? []).map(a => a.author?.id).filter(Boolean)
        );
        return importAuthors
          .filter(a => workAuthorUris.has(normaliseImportId('author', a.openalex_id)))
          .map(a => a.display_name);
      });
    }

    // Merge and sort by date desc, cap at RESULTS_CAP
    const merged = [...workMap.values()]
      .sort((a, b) => new Date(b.work.publication_date) - new Date(a.work.publication_date))
      .slice(0, RESULTS_CAP);

    const matchMap = new Map(merged.map(({ work, criteria }) => [work.id, [...criteria].join(', ')]));
    const finalWorks = merged.map(({ work }) => work);

    setResults(finalWorks);
    setImportMatchMap(matchMap);
    setPhase('done');
    setLogLine('');
  }

  // ─── Landing page — example topic click ──────────────────────────────────
  async function handleExampleClick(queryText) {
    if (exampleLoading) return;
    setExampleLoading(queryText);
    try {
      const results = await searchTopics(queryText);
      if (results.length > 0) {
        const t      = results[0];
        const isSf   = t.id?.includes('/subfields/');
        const parent = isSf
          ? (t.field?.display_name ?? '')
          : (t.subfield?.display_name ?? t.field?.display_name ?? '');
        setSelectedTopics([{
          id:           t.id,
          display_name: t.display_name,
          level:        isSf ? 'Subfield' : 'Topic',
          parentField:  parent,
        }]);
        setSearchMode('topic');
      }
    } catch {
      // silent — example clicks don't surface errors
    } finally {
      setExampleLoading(null);
    }
  }

  function handleCancel() {
    abortRef.current?.abort();
    setPhase('idle');
    setLogLine('');
  }

  // ─── Styles ───────────────────────────────────────────────────────────────
  const s = {
    app: {
      height: '100vh',
      display: 'flex',
      flexDirection: 'column',
      backgroundColor: COLORS.bg,
      color: COLORS.textPrimary,
      fontFamily: FONTS.mono,
      overflow: 'hidden',
    },
    warningBanner: {
      padding: '7px 24px',
      backgroundColor: `${COLORS.amber}18`,
      borderBottom: `1px solid ${COLORS.amber}55`,
      fontSize: '12px',
      color: COLORS.amberLight,
      fontFamily: FONTS.sans,
    },
    header: {
      flexShrink: 0,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      padding: '8px 24px',
      backgroundColor: COLORS.surface1,
      borderBottom: `1px solid ${COLORS.border}`,
    },
    headerLeft: {
      display: 'flex',
      flexDirection: 'column',
      gap: 1,
    },
    headerSuper: {
      fontSize: '10px',
      fontWeight: 400,
      color: COLORS.textMuted,
      fontFamily: FONTS.sans,
      letterSpacing: '0.06em',
      textTransform: 'uppercase',
    },
    headerTitle: {
      fontFamily: FONTS.mono,
      fontSize: '15px',
      fontWeight: 600,
      color: COLORS.textPrimary,
      letterSpacing: '0.03em',
    },
    headerMeta: {
      fontSize: '12px',
      color: COLORS.textMuted,
      fontFamily: FONTS.sans,
    },
    headerRight: {
      display: 'flex',
      alignItems: 'center',
      gap: 12,
    },
    keyBanner: {
      padding: '7px 24px',
      backgroundColor: `${COLORS.green}12`,
      borderBottom: `1px solid ${COLORS.green}40`,
      fontSize: '12px',
      color: COLORS.green,
      fontFamily: FONTS.sans,
    },
    body: {
      display: 'flex',
      flex: 1,
      overflow: 'hidden',
    },
    footer: {
      flexShrink: 0,
      padding: '8px 24px',
      backgroundColor: COLORS.surface1,
      borderTop: `1px solid ${COLORS.border}`,
      fontSize: '11px',
      color: COLORS.textMuted,
      fontFamily: FONTS.sans,
      textAlign: 'center',
    },
    footerLink: {
      color: COLORS.blue,
    },
  };

  return (
    <div style={s.app}>
      {sourceWarning && (
        <div style={s.warningBanner}>{sourceWarning}</div>
      )}
      {keyStatus === 'valid' && (
        <div style={s.keyBanner}>Using your OpenAlex key</div>
      )}

      <header style={s.header}>
        <div style={s.headerLeft}>
          <span style={s.headerSuper}>OpenAlex · Preprint Finder</span>
          <span style={s.headerTitle}>Gem Finder</span>
        </div>
        <div style={s.headerRight}>
          <span style={s.headerMeta}>
            {Object.keys(SOURCE_IDS).map(k => SOURCE_LABELS[k]).join(' · ')}
          </span>
          <ApiKeySettings
            userApiKey={userApiKey}
            setUserApiKey={setUserApiKey}
            keyStatus={keyStatus}
            keyCredits={keyCredits}
            keyRemainingUsd={keyRemainingUsd}
            onClear={clearApiKey}
          />
        </div>
      </header>

      <div style={s.body}>
        <SearchPanel
          searchMode={searchMode}
          setSearchMode={setSearchMode}
          repositories={repositories}
          setRepositories={setRepositories}
          timeWindow={timeWindow}
          setTimeWindow={setTimeWindow}
          customFrom={customFrom}
          setCustomFrom={setCustomFrom}
          selectedTopics={selectedTopics}
          setSelectedTopics={setSelectedTopics}
          topicBooleanMode={topicBooleanMode}
          setTopicBooleanMode={setTopicBooleanMode}
          titlePhrases={titlePhrases}
          setTitlePhrases={setTitlePhrases}
          titleBooleanMode={titleBooleanMode}
          setTitleBooleanMode={setTitleBooleanMode}
          authorQuery={authorQuery}         setAuthorQuery={setAuthorQuery}
          confirmedAuthor={confirmedAuthor}  setConfirmedAuthor={setConfirmedAuthor}
          authorAllWorks={authorAllWorks}    setAuthorAllWorks={setAuthorAllWorks}
          importedItems={importedItems}
          setImportedItems={setImportedItems}
          activeImportIds={activeImportIds}
          setActiveImportIds={setActiveImportIds}
          importAuthorScope={importAuthorScope}
          setImportAuthorScope={setImportAuthorScope}
          phase={phase}
          onSearch={handleSearch}
          onCancel={handleCancel}
        />
        <ResultList
          results={results}
          phase={phase}
          logLine={logLine}
          preflightCount={preflightCount}
          errorMsg={errorMsg}
          sortKey={sortKey}
          setSortKey={setSortKey}
          expandedCards={expandedCards}
          setExpandedCards={setExpandedCards}
          loadedProfiles={loadedProfiles}
          setLoadedProfiles={setLoadedProfiles}
          selectedForExport={selectedForExport}
          setSelectedForExport={setSelectedForExport}
          fetchProgress={fetchProgress}
          contextNote={contextNote}
          importMatchMap={importMatchMap}
          searchMode={searchMode}
          authorAllWorks={authorAllWorks}
          titlePhrases={titlePhrases}
          onExampleClick={handleExampleClick}
          exampleLoading={exampleLoading}
        />
      </div>

      <footer style={s.footer}>
        Created by{' '}
        <a
          href="https://github.com/teowaits"
          target="_blank"
          rel="noreferrer"
          style={s.footerLink}
        >
          teowaits
        </a>
        {' '}· Data from{' '}
        <a
          href="https://openalex.org"
          target="_blank"
          rel="noreferrer"
          style={s.footerLink}
        >
          OpenAlex API
        </a>
        {' '}(CC0) · MIT License
      </footer>
    </div>
  );
}
