import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Loader2, AlertCircle, RefreshCw } from 'lucide-react';
import { Header } from './components/Header';
import { InputSection } from './components/InputSection';
import { StatusStrip } from './components/StatusStrip';
import { ProgressBar } from './components/ProgressBar';
import { BlockedWarning } from './components/BlockedWarning';
import { BulkActions } from './components/BulkActions';
import { ResultsTable } from './components/ResultsTable';
import { HistoryDrawer } from './components/HistoryDrawer';
import { computeCounts } from './utils/counts';
import { apiUrl } from './utils/api';
import { 
  CheckResult, 
  ParseSummary, 
  RunHistoryItem, 
  SpeedPreset, 
  StatusType 
} from './types';

const SAMPLE_IDS = [
  'B0DS8PP26V',
  'B0DSG16349',
  'B0DSLB1778',
  'B0FSN4SK8T',
  'B0DTHPWFWK',
  'B0DTV21KQQ',
  'B0FFGZK7ZG',
  'B0H26YWBMX',
].join('\n');

const INITIAL_PARSE: ParseSummary = {
  unique_asins: [],
  total_found: 0,
  duplicates_count: 0,
  duplicates: [],
  invalid_skipped: [],
  invalid_count: 0,
};

const PATH_ASIN_RE = /\/(?:dp|gp\/product|gp\/aw\/d|product)\/([A-Za-z0-9]{10})(?![A-Za-z0-9])/i;
const ASIN_STRICT_RE = /^(?=.*\d)[A-Z0-9]{10}$/;

function parseLocalFallback(rawText: string): ParseSummary {
  const normalized = rawText.replace(/[\s,;|"'\[\]()<>]+/g, '\n');
  const rawTokens = normalized.split('\n').map((t) => t.trim()).filter(Boolean);
  const seen = new Set<string>();
  const unique: string[] = [];
  const duplicates: string[] = [];
  const invalid: string[] = [];

  for (const tok of rawTokens) {
    const urlMatch = PATH_ASIN_RE.exec(tok);
    const cand = (urlMatch ? urlMatch[1] : tok).toUpperCase();
    if (ASIN_STRICT_RE.test(cand)) {
      if (seen.has(cand)) {
        duplicates.push(cand);
      } else {
        seen.add(cand);
        unique.push(cand);
      }
    } else if (tok.length <= 60 && !invalid.includes(tok)) {
      invalid.push(tok);
    }
  }

  return {
    unique_asins: unique,
    total_found: unique.length,
    duplicates_count: duplicates.length,
    duplicates,
    invalid_skipped: invalid,
    invalid_count: invalid.length,
  };
}

function mergeResults(prev: CheckResult[], incoming: CheckResult[], replaceExisting: boolean): CheckResult[] {
  const next = [...prev];
  const indexByAsin = new Map<string, number>();
  next.forEach((r, i) => indexByAsin.set(r.asin, i));

  for (const item of incoming) {
    const existingIdx = indexByAsin.get(item.asin);
    if (existingIdx !== undefined) {
      if (replaceExisting) {
        next[existingIdx] = item;
      }
    } else {
      indexByAsin.set(item.asin, next.length);
      next.push(item);
    }
  }
  return next;
}

export const App: React.FC = () => {
  // Theme management
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = localStorage.getItem('linksure_theme');
    if (saved === 'light' || saved === 'dark') return saved;
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  });

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('linksure_theme', theme);
  }, [theme]);

  const toggleTheme = () => {
    setTheme((prev) => (prev === 'light' ? 'dark' : 'light'));
  };

  // Server health & Render cold-start state
  const [demoMode, setDemoMode] = useState<boolean>(false);
  const [serverState, setServerState] = useState<'checking' | 'waking' | 'ready'>('checking');

  const checkServerHealth = useCallback(async () => {
    let wakeTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      setServerState((prev) => (prev !== 'ready' ? 'waking' : prev));
    }, 1000);

    try {
      const res = await fetch(apiUrl('/api/health'));
      if (wakeTimer) clearTimeout(wakeTimer);
      if (res.ok) {
        const data = await res.json();
        if (typeof data.demo_mode === 'boolean') {
          setDemoMode(data.demo_mode);
        }
        setServerState('ready');
        return true;
      }
      setServerState('waking');
      return false;
    } catch {
      if (wakeTimer) clearTimeout(wakeTimer);
      setServerState('waking');
      return false;
    }
  }, []);

  useEffect(() => {
    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      const ok = await checkServerHealth();
      if (!ok && active) {
        retryTimer = setTimeout(poll, 3500);
      }
    };
    poll();

    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [checkServerHealth]);

  // Input & Configuration state
  const [inputText, setInputText] = useState<string>('');
  const [parseSummary, setParseSummary] = useState<ParseSummary>(INITIAL_PARSE);
  const [domain, setDomain] = useState<string>('amazon.in');
  const [speed, setSpeed] = useState<SpeedPreset>('careful');
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // Active check execution state
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [canExportServerCsv, setCanExportServerCsv] = useState<boolean>(false);
  const [resultsDomain, setResultsDomain] = useState<string>('amazon.in');
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [jobOutcome, setJobOutcome] = useState<'running' | 'completed' | 'cancelled' | 'error'>('completed');
  const [results, setResults] = useState<CheckResult[]>([]);
  const [batchCompleted, setBatchCompleted] = useState<number>(0);
  const [totalToCheck, setTotalToCheck] = useState<number>(0);
  const [elapsedSeconds, setElapsedSeconds] = useState<number>(0);
  const [activeFilter, setActiveFilter] = useState<StatusType | 'ALL'>('ALL');

  // Summary counts computed directly from the results array so they can NEVER disagree
  const counts = useMemo(() => computeCounts(results), [results]);

  // History & Drawer state
  const [history, setHistory] = useState<RunHistoryItem[]>(() => {
    try {
      const saved = localStorage.getItem('linksure_history');
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);

  const sseRef = useRef<EventSource | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const resultsRef = useRef<CheckResult[]>([]);
  const userCancelledRef = useRef<boolean>(false);

  // Debounced input parsing (local fallback if server is waking up, synced with /api/parse)
  useEffect(() => {
    if (!inputText.trim()) {
      setParseSummary(INITIAL_PARSE);
      return;
    }

    const timer = setTimeout(async () => {
      try {
        const resp = await fetch(apiUrl('/api/parse'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ raw_text: inputText }),
        });
        if (resp.ok) {
          const data: ParseSummary = await resp.json();
          setParseSummary(data);
          return;
        }
      } catch {
        // Fallback local regex parsing while server wakes up
      }
      setParseSummary(parseLocalFallback(inputText));
    }, 250);

    return () => clearTimeout(timer);
  }, [inputText]);

  useEffect(() => {
    return () => {
      if (sseRef.current) sseRef.current.close();
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, []);

  const saveToHistory = useCallback((newRun: RunHistoryItem) => {
    setHistory((prev) => {
      const updated = [newRun, ...prev.filter((item) => item.id !== newRun.id)].slice(0, 10);
      try {
        localStorage.setItem('linksure_history', JSON.stringify(updated));
      } catch (e) {
        console.error('Failed to save history', e);
      }
      return updated;
    });
  }, []);

  const handleClearHistory = () => {
    setHistory([]);
    try {
      localStorage.removeItem('linksure_history');
    } catch {}
  };

  const handleLoadRun = (run: RunHistoryItem) => {
    if (isRunning) return;
    setActiveJobId(run.id);
    setCanExportServerCsv(false);
    resultsRef.current = run.results;
    setResults(run.results);
    setBatchCompleted(run.results.length);
    setTotalToCheck(run.total);
    setElapsedSeconds(0);
    setJobOutcome('completed');
    setDomain(run.domain);
    setResultsDomain(run.domain);
    setSpeed(run.speed === 'slow' ? 'careful' : run.speed);
    setActiveFilter('ALL');
    setErrorBanner(null);
  };

  const handleStartCheck = async (
    overrideAsins?: string[],
    options?: { speedOverride?: SpeedPreset; forceRecheck?: boolean; mergeIntoExisting?: boolean }
  ) => {
    const asinsToCheck = overrideAsins || parseSummary.unique_asins;
    if (asinsToCheck.length === 0 || isRunning) return;

    const effectiveSpeed = options?.speedOverride || speed;
    const forceRecheck = options?.forceRecheck ?? false;
    const mergeIntoExisting = options?.mergeIntoExisting ?? false;
    const targetDomain = mergeIntoExisting ? resultsDomain : domain;

    userCancelledRef.current = false;
    setErrorBanner(null);
    if (!mergeIntoExisting) {
      resultsRef.current = [];
      setResults([]);
      setResultsDomain(targetDomain);
    }
    setBatchCompleted(0);
    setTotalToCheck(asinsToCheck.length);
    setElapsedSeconds(0);
    setIsRunning(true);
    setJobOutcome('running');
    setActiveFilter('ALL');

    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = setInterval(() => {
      setElapsedSeconds((prev) => prev + 1);
    }, 1000);

    try {
      const response = await fetch(apiUrl('/api/check'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          asins: asinsToCheck,
          domain: targetDomain,
          speed: effectiveSpeed,
          force_recheck: forceRecheck,
        }),
      });

      if (!response.ok) {
        let detail = `Server returned HTTP ${response.status}`;
        try {
          const errData = await response.json();
          if (errData.detail) detail = errData.detail;
        } catch {}
        if (response.status === 502 || response.status === 503 || response.status === 504) {
          setServerState('waking');
          detail = 'Server is waking up (~30s). Please wait a moment and try again.';
        }
        throw new Error(detail);
      }

      setServerState('ready');
      const data = await response.json();
      const job_id: string = data.job_id;
      if (typeof data.demo_mode === 'boolean') {
        setDemoMode(data.demo_mode);
      }
      setActiveJobId(job_id);
      setCanExportServerCsv(!mergeIntoExisting);

      if (sseRef.current) sseRef.current.close();
      const sse = new EventSource(apiUrl(`/api/jobs/${job_id}/stream`));
      sseRef.current = sse;

      let doneReceived = false;
      const batchSeen = new Set<string>();

      const applyIncoming = (incoming: CheckResult[]) => {
        for (const item of incoming) {
          batchSeen.add(item.asin);
        }
        setBatchCompleted(batchSeen.size);
        const updated = mergeResults(resultsRef.current, incoming, mergeIntoExisting);
        resultsRef.current = updated;
        setResults(updated);
      };

      sse.addEventListener('init', (event) => {
        try {
          const payload = JSON.parse(event.data);
          if (Array.isArray(payload.existing_results) && payload.existing_results.length > 0) {
            applyIncoming(payload.existing_results);
          }
        } catch (e) {
          console.error('Error parsing SSE init event', e);
        }
      });

      sse.addEventListener('result', (event) => {
        try {
          const payload = JSON.parse(event.data);
          if (payload.result) {
            applyIncoming([payload.result]);
          }
        } catch (e) {
          console.error('Error parsing SSE result event', e);
        }
      });

      sse.addEventListener('done', (event) => {
        doneReceived = true;
        setIsRunning(false);
        if (timerRef.current) clearInterval(timerRef.current);
        sse.close();

        let finalOutcome: 'completed' | 'cancelled' | 'error' = 'completed';
        try {
          const payload = JSON.parse((event as MessageEvent).data);
          if (payload.status === 'CANCELLED') finalOutcome = 'cancelled';
          else if (payload.status === 'FAILED') finalOutcome = 'error';
        } catch {}
        if (userCancelledRef.current) finalOutcome = 'cancelled';
        setJobOutcome(finalOutcome);

        const currentResults = resultsRef.current;
        if (currentResults.length > 0) {
          const newHistoryItem: RunHistoryItem = {
            id: job_id,
            timestamp: new Date().toISOString(),
            domain: targetDomain,
            speed: effectiveSpeed,
            total: currentResults.length,
            counts: computeCounts(currentResults),
            results: currentResults,
            asins: currentResults.map((r) => r.asin),
          };
          saveToHistory(newHistoryItem);
        }
      });

      sse.onerror = () => {
        if (doneReceived) return;
        setIsRunning(false);
        if (timerRef.current) clearInterval(timerRef.current);
        sse.close();
        if (userCancelledRef.current) {
          setJobOutcome('cancelled');
        } else {
          setJobOutcome('error');
          setErrorBanner('Lost connection to the check stream before completion. Please try again.');
        }
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to initiate check job';
      setErrorBanner(msg);
      setIsRunning(false);
      setJobOutcome('error');
      if (timerRef.current) clearInterval(timerRef.current);
    }
  };

  const handleCancel = async () => {
    if (!activeJobId) return;
    userCancelledRef.current = true;
    if (sseRef.current) sseRef.current.close();
    if (timerRef.current) clearInterval(timerRef.current);
    setIsRunning(false);
    setJobOutcome('cancelled');
    try {
      await fetch(apiUrl(`/api/jobs/${activeJobId}/cancel`), { method: 'POST' });
    } catch (e) {
      console.error('Error cancelling job', e);
    }
  };

  const handleDownloadCsv = () => {
    if (activeJobId && canExportServerCsv) {
      window.open(apiUrl(`/api/jobs/${activeJobId}/export.csv`), '_blank');
    } else if (results.length > 0) {
      const cols = ['asin', 'status', 'start_url', 'final_url', 'final_asin', 'http', 'title', 'note', 'cached', 'fetch_provider'];
      const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
      const rows = [cols.join(',')];
      for (const r of results) {
        rows.push([
          esc(r.asin),
          esc(r.status),
          esc(r.start_url),
          esc(r.final_url),
          esc(r.final_asin),
          esc(String(r.http_status || '')),
          esc(r.title || ''),
          esc(r.note || ''),
          esc(String(Boolean(r.cached))),
          esc(r.fetch_provider || 'direct'),
        ].join(','));
      }
      const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `linksure_${activeJobId || Date.now()}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    }
  };

  const handleRecheckSingle = (asin: string, forceRecheck = true) => {
    handleStartCheck([asin], { forceRecheck, mergeIntoExisting: results.length > 1 });
  };

  const handleRecheckBlocked = (asinsToRecheck: string[]) => {
    handleStartCheck(asinsToRecheck, {
      speedOverride: 'slow',
      forceRecheck: true,
      mergeIntoExisting: results.length > asinsToRecheck.length,
    });
  };

  const handleForceRecheckAll = (asinsToRecheck: string[]) => {
    handleStartCheck(asinsToRecheck, { forceRecheck: true, mergeIntoExisting: false });
  };

  return (
    <div className="container">
      {/* Header */}
      <Header
        theme={theme}
        onToggleTheme={toggleTheme}
        demoMode={demoMode}
        historyCount={history.length}
        onOpenHistory={() => setIsHistoryOpen(true)}
      />

      {/* Friendly Cold Start Banner for Render Free Tier */}
      {serverState === 'waking' && (
        <div
          role="status"
          className="animate-fade-in"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '0.6rem',
            padding: '0.75rem 1rem',
            marginBottom: '1.25rem',
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--primary-subtle)',
            border: '1px solid var(--primary-border)',
            color: 'var(--primary)',
            fontSize: '0.85rem',
            fontWeight: 600,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
            <Loader2 size={17} className="animate-spin" style={{ flexShrink: 0 }} />
            <span>Waking up the server (~30s) — free cloud backend spins down when idle.</span>
          </div>
          <button
            type="button"
            onClick={() => checkServerHealth()}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              fontSize: '0.78rem',
              padding: '4px 9px',
              borderRadius: '6px',
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--primary-border)',
              color: 'var(--primary)',
              fontWeight: 600,
            }}
          >
            <RefreshCw size={12} />
            <span>Retry ping</span>
          </button>
        </div>
      )}

      {/* API / Quota Error Banner */}
      {errorBanner && (
        <div
          role="alert"
          className="animate-fade-in"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '0.6rem',
            padding: '0.8rem 1rem',
            marginBottom: '1.25rem',
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--status-notfound-bg)',
            border: '1px solid var(--status-notfound-border)',
            color: 'var(--status-notfound)',
            fontSize: '0.85rem',
            fontWeight: 600,
          }}
        >
          <AlertCircle size={18} style={{ flexShrink: 0 }} />
          <span>{errorBanner}</span>
        </div>
      )}

      {/* Main Input Section */}
      <InputSection
        inputText={inputText}
        onChangeText={setInputText}
        parseSummary={parseSummary}
        domain={domain}
        onChangeDomain={setDomain}
        speed={speed}
        onChangeSpeed={setSpeed}
        onStartCheck={() => handleStartCheck()}
        isRunning={isRunning}
        onLoadSample={() => setInputText(SAMPLE_IDS)}
      />

      {/* Live Progress Bar */}
      {(isRunning || results.length > 0) && (
        <ProgressBar
          completed={batchCompleted}
          total={totalToCheck || results.length}
          elapsedSeconds={elapsedSeconds}
          isRunning={isRunning}
          outcome={jobOutcome}
          onCancel={handleCancel}
        />
      )}

      {/* Blocked Rate Indicator & Honest Blocked Explanation */}
      <BlockedWarning
        results={results}
        isRunning={isRunning}
        onRecheckBlockedOnly={handleRecheckBlocked}
      />

      {/* Status Summary Strip (Clickable Filters) */}
      {results.length > 0 && (
        <StatusStrip
          total={results.length}
          counts={counts}
          activeFilter={activeFilter}
          onSelectFilter={setActiveFilter}
        />
      )}

      {/* Bulk Action Toolbar */}
      <BulkActions
        results={results}
        domain={resultsDomain}
        onDownloadCsv={handleDownloadCsv}
        onRecheckBlocked={handleRecheckBlocked}
        onForceRecheckAll={handleForceRecheckAll}
        isRunning={isRunning}
      />

      {/* Results Table / Mobile Cards */}
      <ResultsTable
        results={results}
        activeFilter={activeFilter}
        domain={resultsDomain}
        onRecheckSingle={handleRecheckSingle}
        isRunning={isRunning}
      />

      {/* History Drawer */}
      <HistoryDrawer
        isOpen={isHistoryOpen}
        onClose={() => setIsHistoryOpen(false)}
        history={history}
        onLoadRun={handleLoadRun}
        onClearHistory={handleClearHistory}
      />
    </div>
  );
};
