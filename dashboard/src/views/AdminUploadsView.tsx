import { FormEvent, Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CloudDownload,
  Download,
  FileSpreadsheet,
  History,
  Plus,
  RefreshCw,
  Save,
  Search,
  Trash2,
  Wifi,
  WifiOff,
  Clock,
  AlertCircle,
  X,
} from "lucide-react";
import { AdminUsersPanel, type UserListResponse } from "./AdminUsersPanel";
import { authHeaders, useAuth } from "../context/AuthContext";
import { AssignmentHistoryEditor, type AssignmentRow } from "../components/AssignmentHistoryEditor";
import { SectionHeader } from "../components/SectionHeader";
import { ui } from "../theme";
import { formatDisplayDate, toISODate } from "../utils/fiscal";
import { apiFetch, httpErrorMessage, isSessionExpiredStatus, notifySessionExpired } from "../utils/apiError";
import { apiUrl } from "../utils/apiBase";

type SyncIntervalUnit = "minutes" | "hours" | "days" | "weeks";

const SYNC_INTERVAL_RANGES: Record<SyncIntervalUnit, { min: number; max: number }> = {
  minutes: { min: 30, max: 1440 },
  hours: { min: 1, max: 168 },
  days: { min: 1, max: 30 },
  weeks: { min: 1, max: 12 },
};

function parseSyncIntervalUnit(raw: unknown): SyncIntervalUnit {
  if (raw === "minutes" || raw === "hours" || raw === "weeks" || raw === "days") return raw;
  return "days";
}

interface SyncSchedule {
  enabled: boolean;
  interval_unit: SyncIntervalUnit;
  interval_value: number;
  run_hour_ist: number;
  next_run: string | null;
}

interface SyncStatus {
  configured: boolean;
  job_id: string | null;
  status: "running" | "done" | "error" | null;
  running: boolean;
  last_run: string | null;
  last_result: { quarters: string[]; deal_counts: Record<string, number>; total_deals: number } | null;
  last_error: string | null;
  deals?: Record<string, number> | null;
  quarters?: string[];
  schedule?: SyncSchedule | null;
}

interface SyncHistoryItem {
  job_id: string;
  status: string;
  running: boolean;
  started_at: string | null;
  finished_at: string | null;
  last_error: string | null;
  last_result: { quarters?: string[]; deal_counts?: Record<string, number>; total_deals?: number } | null;
  quarters?: string[];
}

interface SyncHistoryResponse {
  items: SyncHistoryItem[];
  total: number;
  page: number;
  page_size: number;
}

function formatSyncIst(iso: string | null | undefined): string {
  if (!iso) return "—";
  const normalized = /Z$|[+-]\d{2}:\d{2}$/.test(iso) ? iso : `${iso}Z`;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
}

function syncDurationLabel(started: string | null, finished: string | null): string {
  if (!started) return "—";
  const startIso = /Z$|[+-]\d{2}:\d{2}$/.test(started) ? started : `${started}Z`;
  const endIso = finished
    ? /Z$|[+-]\d{2}:\d{2}$/.test(finished)
      ? finished
      : `${finished}Z`
    : null;
  const start = new Date(startIso).getTime();
  const end = endIso ? new Date(endIso).getTime() : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return "—";
  const sec = Math.round((end - start) / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return `${min}m ${rem}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

interface AdminStatus {
  deals: Record<string, number>;
  quota_count: number;
  rtm_count: number;
  quota_json: { exists: boolean };
  configured?: boolean;
  job_id?: string | null;
  status?: SyncStatus["status"];
  running?: boolean;
  last_run?: string | null;
  last_result?: SyncStatus["last_result"];
  last_error?: string | null;
  quarters?: string[];
}

interface QuotaPerson {
  name: string;
  division: string;
  type: string;
  reporting_manager?: string | null;
  q1_quota: number | null;
  q2_quota: number | null;
  q3_quota: number | null;
  q4_quota: number | null;
  h1_quota: number | null;
  h2_quota: number | null;
  annual_quota: number | null;
  assignments: AssignmentRow[];
  baselineDivision: string;
  transfer_start: string | null;
  joinChoice: "moved" | "wrong" | null;
  /** Added in this session and not yet saved — the server has no history to edit. */
  isNew?: boolean;
}

function formatDbDeals(deals?: Record<string, number> | null): string {
  if (!deals) return "";
  const q1 = deals.q1 ?? 0;
  const q2 = deals.q2 ?? 0;
  const q3 = deals.q3 ?? 0;
  const q4 = deals.q4 ?? 0;
  const total = deals.total ?? q1 + q2 + q3 + q4;
  return `Q1 ${q1} · Q2 ${q2} · Q3 ${q3} · Q4 ${q4} · total ${total}`;
}

function formatSyncComplete(st: SyncStatus): string {
  const counts = st.last_result?.deal_counts || {};
  const quarters = st.last_result?.quarters?.length
    ? st.last_result.quarters
    : Object.keys(counts);
  const stored =
    quarters.length > 0
      ? quarters.map((q) => `${q.toUpperCase()} stored ${counts[q] ?? 0}`).join(", ")
      : "Sync complete";
  const db = formatDbDeals(st.deals);
  return db ? `${stored} deals. Database: ${db}.` : `${stored} deals.`;
}

const DIVISIONS = ["S1", "S2", "CB", "GB", "South", "DataCentre", "GeoX"];
const TYPES = ["IC", "TL", "AVP", "BU Head", "BU Head / TL", "Self", "Other"];
const QUOTA_KEYS = ["q1_quota", "q2_quota", "h1_quota", "q3_quota", "q4_quota", "h2_quota", "annual_quota"] as const;
const FIXED_HALF_KEYS = new Set(["h1_quota", "h2_quota", "annual_quota"]);

const QUOTA_PERIOD_LABEL: Record<(typeof QUOTA_KEYS)[number], string> = {
  q1_quota: "Q1",
  q2_quota: "Q2",
  h1_quota: "H1",
  q3_quota: "Q3",
  q4_quota: "Q4",
  h2_quota: "H2",
  annual_quota: "Annual",
};

function QuotaCrInput({
  value,
  onChange,
  periodLabel,
  financeFixed,
  className,
}: {
  value: number;
  onChange: (next: number) => void;
  periodLabel: string;
  financeFixed?: boolean;
  className?: string;
}) {
  const unitHint = financeFixed
    ? `${periodLabel} quota in ₹ Cr (Finance-fixed — not derived from quarters)`
    : `${periodLabel} quota in ₹ Cr`;
  return (
    <div className="inline-flex items-center gap-1">
      <input
        type="number"
        step="0.01"
        value={value}
        onChange={(e) => onChange(e.target.value === "" ? 0 : Number(e.target.value))}
        aria-label={unitHint}
        title={unitHint}
        className={className}
      />
      <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wide text-galaxy-muted" aria-hidden="true">
        Cr
      </span>
    </div>
  );
}

const emptyPerson = (): QuotaPerson => ({
  name: "",
  division: "S1",
  type: "IC",
  reporting_manager: "",
  q1_quota: 0,
  q2_quota: 0,
  q3_quota: 0,
  q4_quota: 0,
  h1_quota: 0,
  h2_quota: 0,
  annual_quota: 0,
  assignments: [{ division: "S1", start_date: null, end_date: null }],
  baselineDivision: "S1",
  transfer_start: null,
  joinChoice: null,
});

function hydratePerson(raw: Partial<QuotaPerson> & { name: string; division?: string }): QuotaPerson {
  const division = raw.division || "S1";
  const assignments = (raw.assignments || []).map((a) => ({
    division: a.division,
    start_date: a.start_date ?? null,
    end_date: a.end_date ?? null,
  }));
  return {
    name: raw.name,
    division,
    type: raw.type || "IC",
    reporting_manager: raw.reporting_manager ?? "",
    q1_quota: raw.q1_quota ?? 0,
    q2_quota: raw.q2_quota ?? 0,
    q3_quota: raw.q3_quota ?? 0,
    q4_quota: raw.q4_quota ?? 0,
    h1_quota: raw.h1_quota ?? 0,
    h2_quota: raw.h2_quota ?? 0,
    annual_quota: raw.annual_quota ?? 0,
    assignments: assignments.length ? assignments : [{ division, start_date: null, end_date: null }],
    baselineDivision: division,
    transfer_start: null,
    joinChoice: null,
  };
}

function formatAssignmentDate(value: string | null | undefined): string {
  if (!value) return "—";
  try {
    return formatDisplayDate(value.slice(0, 10));
  } catch {
    return value;
  }
}

export function AdminUploadsView({ onDataRefresh }: { onDataRefresh: () => void }) {
  const { token } = useAuth();
  const [status, setStatus] = useState<AdminStatus | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [people, setPeople] = useState<QuotaPerson[]>([]);
  const [loginSeed, setLoginSeed] = useState<UserListResponse | null>(null);
  const [loginSeedReady, setLoginSeedReady] = useState(false);
  const [buQuotas, setBuQuotas] = useState<Record<string, Record<string, number>>>({});
  const [divFilter, setDivFilter] = useState("all");
  const [nameQuery, setNameQuery] = useState("");

  const [busy, setBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [syncStatusReady, setSyncStatusReady] = useState(false);
  const [scheduleDraft, setScheduleDraft] = useState<{
    enabled: boolean;
    interval_unit: SyncIntervalUnit;
    interval_value: number;
  }>({ enabled: false, interval_unit: "days", interval_value: 1 });
  const [scheduleSaving, setScheduleSaving] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [scheduleNextRun, setScheduleNextRun] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyPage, setHistoryPage] = useState(1);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyData, setHistoryData] = useState<SyncHistoryResponse | null>(null);
  const [newRow, setNewRow] = useState<QuotaPerson>(emptyPerson());
  const [expandedHistory, setExpandedHistory] = useState<Record<string, boolean>>({});
  const fileRef = useRef<HTMLInputElement>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const activeJobId = useRef<string | null>(null);
  const jobFinished = useRef(false);
  const pollFails = useRef(0);

  const stopPolling = () => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  const getJson = async <T,>(input: RequestInfo | URL, init: RequestInit | undefined, fallback: string) => {
    const { res, json, raw } = await apiFetch(input, init);
    if (!res.ok) throw new Error(httpErrorMessage(res.status, json, raw, fallback));
    return json as T;
  };

  const applyScheduleFromCrm = (schedule: SyncSchedule | null | undefined) => {
    if (!schedule) return;
    const unit = parseSyncIntervalUnit(schedule.interval_unit);
    const range = SYNC_INTERVAL_RANGES[unit];
    const rawValue = Number(schedule.interval_value) || range.min;
    setScheduleDraft({
      enabled: Boolean(schedule.enabled),
      interval_unit: unit,
      interval_value: Math.min(range.max, Math.max(range.min, rawValue)),
    });
    setScheduleNextRun(schedule.next_run ?? null);
  };

  const parseCrm = (body: Record<string, unknown>): SyncStatus => {
    const crm = (
      body.crm && typeof body.crm === "object" ? body.crm : {}
    ) as Partial<SyncStatus> & { deals?: Record<string, number> };
    if (crm.deals) {
      setStatus((prev) => ({
        deals: crm.deals as Record<string, number>,
        quota_count: prev?.quota_count ?? 0,
        rtm_count: prev?.rtm_count ?? 0,
        quota_json: prev?.quota_json ?? { exists: false },
      }));
    }
    return {
      configured: Boolean(crm.configured),
      job_id: crm.job_id ?? null,
      status: crm.status ?? null,
      running: Boolean(crm.running),
      last_run: crm.last_run ?? null,
      last_result: crm.last_result ?? null,
      last_error: crm.last_error ?? null,
      deals: crm.deals,
      quarters: crm.quarters,
      schedule: crm.schedule ?? null,
    };
  };

  const fetchJobStatus = async (_jobId?: string | null): Promise<SyncStatus> => {
    const body = await getJson<Record<string, unknown>>(
      "/api/admin/quotas",
      { headers: authHeaders(token) },
      `Request failed`,
    );
    return parseCrm(body);
  };

  const applyJobFinished = async (st: SyncStatus) => {
    if (jobFinished.current) return;
    jobFinished.current = true;
    stopPolling();
    activeJobId.current = null;
    setSyncBusy(false);
    if (st.status === "error" || st.last_error) {
      setError(`Sync failed: ${st.last_error || "Sync failed"}`);
      setMessage(null);
      return;
    }
    if (st.status === "done" && st.last_result) {
      setMessage(formatSyncComplete(st));
      await loadQuotas();
      onDataRefresh();
      return;
    }
    if (st.status === "done") {
      setMessage("Sync complete. Dashboard updated.");
      await loadQuotas();
      onDataRefresh();
    }
  };

  const startPolling = (jobId: string) => {
    stopPolling();
    pollFails.current = 0;
    activeJobId.current = jobId;
    jobFinished.current = false;
    const tick = async () => {
      if (jobFinished.current) return;
      try {
        const st = await fetchJobStatus(jobId);
        pollFails.current = 0;
        setSyncStatus(st);
        if (st.job_id && st.job_id !== jobId) return;
        if (st.status === "running" || st.running) return;
        if (st.status === "done" || st.status === "error") {
          await applyJobFinished(st);
        }
      } catch (err) {
        pollFails.current += 1;
        if (pollFails.current >= 8) {
          stopPolling();
          setSyncBusy(false);
          setError("Could not read sync status. Try Sync again.");
        }
      }
    };
    void tick();
    pollRef.current = setInterval(() => {
      void tick();
    }, 2500);
  };

  const loadQuotas = async () => {
    try {
      const body = await getJson<Record<string, unknown>>(
        "/api/admin/quotas",
        { headers: authHeaders(token) },
        `Could not load quota roster`,
      );
      setPeople(((body.people as QuotaPerson[]) || []).map((p: QuotaPerson) => hydratePerson(p)));
      setBuQuotas((body.bu_annual_quotas as Record<string, Record<string, number>>) || {});
      setLoginSeed((body.accounts as UserListResponse) || { items: [], total: 0, page: 1, page_size: 20 });
      setLoginSeedReady(true);
      const st = parseCrm(body);
      setSyncStatus(st);
      applyScheduleFromCrm(st.schedule);
      if (st.running && st.job_id && !pollRef.current) {
        startPolling(st.job_id);
      }
    } catch (err) {
      setLoginSeed({ items: [], total: 0, page: 1, page_size: 20 });
      setLoginSeedReady(true);
      setError(err instanceof Error ? err.message : `Could not load quota roster`);
    } finally {
      setSyncStatusReady(true);
    }
  };

  useEffect(() => {
    void loadQuotas();
    return () => {
      stopPolling();
    };
  }, [token]);

  const saveSchedule = async () => {
    if (scheduleSaving || syncBusy || syncStatus?.running || syncStatus?.status === "running") return;
    const range = SYNC_INTERVAL_RANGES[scheduleDraft.interval_unit];
    if (scheduleDraft.interval_value < range.min || scheduleDraft.interval_value > range.max) {
      setScheduleError(
        `Interval must be ${range.min}–${range.max} ${scheduleDraft.interval_unit}`,
      );
      return;
    }
    setScheduleSaving(true);
    setScheduleError(null);
    setError(null);
    try {
      const body = await getJson<{ ok?: boolean; crm?: SyncStatus }>(
        "/api/admin/quotas",
        {
          method: "PUT",
          headers: { ...authHeaders(token), "Content-Type": "application/json" },
          body: JSON.stringify({
            sync_schedule: {
              enabled: scheduleDraft.enabled,
              interval_unit: scheduleDraft.interval_unit,
              interval_value: scheduleDraft.interval_value,
            },
          }),
        },
        "Could not save sync schedule",
      );
      if (body.crm) {
        setSyncStatus((prev) => ({ ...(prev || body.crm!), ...body.crm }));
        applyScheduleFromCrm(body.crm.schedule);
      }
      const short =
        scheduleDraft.interval_unit === "minutes" || scheduleDraft.interval_unit === "hours";
      setMessage(
        scheduleDraft.enabled
          ? short
            ? `Auto sync saved — every ${scheduleDraft.interval_value} ${scheduleDraft.interval_unit}`
            : `Auto sync saved — every ${scheduleDraft.interval_value} ${scheduleDraft.interval_unit} at 02:00 IST`
          : "Auto sync turned off",
      );
    } catch (err) {
      setScheduleError(err instanceof Error ? err.message : "Could not save sync schedule");
    } finally {
      setScheduleSaving(false);
    }
  };

  const loadSyncHistory = async (page: number) => {
    if (!token) return;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const body = await getJson<SyncHistoryResponse>(
        `/api/admin/vtiger-sync/history?page=${page}&page_size=20`,
        { headers: authHeaders(token) },
        "Could not load sync history",
      );
      setHistoryData(body);
      setHistoryPage(body.page || page);
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : "Could not load sync history");
    } finally {
      setHistoryLoading(false);
    }
  };

  const openSyncHistory = () => {
    setHistoryPage(1);
    setHistoryOpen(true);
  };

  useEffect(() => {
    if (!historyOpen || !token) return;
    void loadSyncHistory(historyPage);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload only when page/open changes
  }, [historyOpen, historyPage, token]);

  const cancelSync = async () => {
    setError(null);
    try {
      await getJson<Record<string, unknown>>(
        "/api/admin/quotas",
        {
          method: "PUT",
          headers: { ...authHeaders(token), "Content-Type": "application/json" },
          body: JSON.stringify({ sync_cancel: true }),
        },
        "Could not cancel sync",
      );
      stopPolling();
      activeJobId.current = null;
      jobFinished.current = true;
      setSyncBusy(false);
      setMessage("Sync cancelled. You can start Sync again when ready.");
      const st = await fetchJobStatus();
      setSyncStatus(st);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not cancel sync");
    }
  };

  const triggerSync = async () => {
    setSyncBusy(true);
    setError(null);
    setMessage(null);
    try {
      const body = await getJson<Record<string, unknown>>(
        "/api/admin/quotas",
        {
          method: "PUT",
          headers: { ...authHeaders(token), "Content-Type": "application/json" },
          body: JSON.stringify({ sync: true }),
        },
        `Request failed`,
      );
      const jobId = body.job_id as string | undefined;
      if (!jobId) throw new Error("Sync did not return a job id");
      setMessage("Sync started — fetching Closed Won for the full FY (Q1–Q4)…");
      setSyncStatus((prev) => ({
        configured: prev?.configured ?? true,
        job_id: jobId,
        status: "running",
        running: true,
        last_run: prev?.last_run ?? null,
        last_result: prev?.last_result ?? null,
        last_error: null,
        deals: prev?.deals,
        quarters: Array.isArray(body.quarters) ? (body.quarters as string[]) : undefined,
      }));
      startPolling(jobId);
    } catch (err) {
      stopPolling();
      setSyncBusy(false);
      setError(err instanceof Error ? err.message : "Sync failed");
    }
  };

  const saveQuotas = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const cleaned = people.filter((p) => p.name.trim());
      if (!cleaned.length) throw new Error("Add at least one person");
      const unanswered = cleaned.find((p) => p.division !== p.baselineDivision && !p.joinChoice);
      if (unanswered) {
        throw new Error(`Say when ${unanswered.name} joined ${unanswered.division}`);
      }
      const missingDate = cleaned.find(
        (p) => p.division !== p.baselineDivision && p.joinChoice === "moved" && !p.transfer_start,
      );
      if (missingDate) {
        throw new Error(`Pick the date ${missingDate.name} joined ${missingDate.division}`);
      }
      const payload = cleaned.map((p) => ({
        name: p.name,
        division: p.division,
        type: p.type,
        reporting_manager: p.reporting_manager,
        q1_quota: p.q1_quota,
        q2_quota: p.q2_quota,
        q3_quota: p.q3_quota,
        q4_quota: p.q4_quota,
        h1_quota: p.h1_quota,
        h2_quota: p.h2_quota,
        annual_quota: p.annual_quota,
        assignments: p.assignments,
        transfer_start: p.division !== p.baselineDivision && p.joinChoice === "moved" ? p.transfer_start : null,
        rtm_correction: p.division !== p.baselineDivision && p.joinChoice === "wrong",
      }));
      const body = await getJson<Record<string, unknown>>(
        "/api/admin/quotas",
        {
          method: "PUT",
          headers: { ...authHeaders(token), "Content-Type": "application/json" },
          body: JSON.stringify({ people: payload, bu_annual_quotas: buQuotas }),
        },
        "Save failed",
      );
      setMessage(typeof body.message === "string" ? body.message : "Quotas saved");
      await loadQuotas();
      onDataRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setBusy(false);
    }
  };

  /** Replaces one person's full team history server-side. Throws so the editor can show the error inline. */
  const saveHistory = async (name: string, assignments: AssignmentRow[]) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const body = await getJson<{ message?: string; division?: string; assignments?: AssignmentRow[] }>(
        "/api/admin/quotas",
        {
          method: "PUT",
          headers: { ...authHeaders(token), "Content-Type": "application/json" },
          body: JSON.stringify({ history: { name, assignments } }),
        },
        "Could not save history",
      );
      const saved = body.assignments ?? assignments;
      const division = body.division || saved[saved.length - 1]?.division || "";
      // Patch only this person so unsaved quota edits on other rows are not thrown away by a full reload.
      setPeople((prev) =>
        prev.map((p) =>
          p.name === name
            ? { ...p, assignments: saved, division, baselineDivision: division, joinChoice: null, transfer_start: null }
            : p,
        ),
      );
      setMessage(body.message || `Saved team history for ${name}`);
      onDataRefresh();
    } finally {
      setBusy(false);
    }
  };

  const rebuild = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const body = await getJson<Record<string, unknown>>(
        "/api/admin/reparse",
        { method: "POST", headers: authHeaders(token) },
        "Rebuild failed",
      );
      setMessage(typeof body.message === "string" ? body.message : "Dashboard rebuilt");
      await loadQuotas();
      onDataRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Rebuild failed");
    } finally {
      setBusy(false);
    }
  };

  const downloadTemplate = async () => {
    try {
      // Dedicated export URL (not the old Finance Galaxy_Data_Templates pack).
      const res = await fetch(apiUrl("/api/admin/quotas/export"), {
        headers: { ...authHeaders(token), "Cache-Control": "no-cache" },
        cache: "no-store",
      });
      if (!res.ok) {
        const raw = await res.text();
        if (isSessionExpiredStatus(res.status, raw)) notifySessionExpired();
        let json: unknown = null;
        try {
          json = raw ? JSON.parse(raw) : {};
        } catch (err) {
          console.error("roster_export_not_json", err);
        }
        throw new Error(httpErrorMessage(res.status, json, raw, "Could not download roster"));
      }
      const blob = await res.blob();
      const stamp = new Date().toISOString().slice(0, 10);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `Galaxy_Quota_Roster_${stamp}.xlsx`;
      a.click();
      URL.revokeObjectURL(url);
      setMessage(`Downloaded Galaxy_Quota_Roster_${stamp}.xlsx — one sheet, current roster. Edit then Import roster.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Download failed");
    }
  };

  const importTemplate = async (file: File) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const form = new FormData();
      form.append("file", file);
      const body = await getJson<Record<string, unknown>>(
        "/api/admin/quotas/import",
        { method: "POST", headers: authHeaders(token), body: form },
        "Import failed",
      );
      setMessage(typeof body.message === "string" ? body.message : "Template imported");
      await loadQuotas();
      onDataRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Import failed");
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const updatePerson = (index: number, patch: Partial<QuotaPerson>) => {
    setPeople((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], ...patch };
      return next;
    });
  };

  const addPerson = () => {
    const name = newRow.name.trim();
    if (!name) {
      setError("Enter a name before adding");
      return;
    }
    if (people.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
      setError(`"${name}" is already on the roster`);
      return;
    }
    setPeople((prev) => [...prev, { ...hydratePerson({ ...newRow, name }), isNew: true }]);
    setNewRow(emptyPerson());
    setError(null);
  };

  const removePerson = (index: number) => {
    const name = people[index]?.name;
    if (!window.confirm(`Remove ${name} from the quota roster?`)) return;
    setPeople((prev) => prev.filter((_, i) => i !== index));
  };

  const visible = useMemo(() => {
    const q = nameQuery.trim().toLowerCase().replace(/\s+/g, " ");
    return people.filter((p) => {
      if (divFilter !== "all" && p.division !== divFilter) return false;
      if (!q) return true;
      return p.name.toLowerCase().replace(/\s+/g, " ").includes(q);
    });
  }, [people, divFilter, nameQuery]);

  // Managers such as Sanjay Patodia are stored on rows but are not roster people.
  const managerOptions = useMemo(() => {
    const names = new Set<string>();
    for (const person of people) {
      const name = person.name.trim();
      if (name) names.add(name);
      const manager = (person.reporting_manager || "").trim();
      if (manager) names.add(manager);
    }
    return [...names];
  }, [people]);

  const isRunning = syncStatus?.running || syncBusy || syncStatus?.status === "running";
  const dealCounts = status?.deals || syncStatus?.deals || {};
  const buNames = Object.keys(buQuotas);
  const buDivs = ["S1", "S2", "CB", "GB", "South", "DataCentre", "GeoX"];

  return (
    <div className="space-y-8">
      <div>
        <h2 className={ui.pageTitle}>Admin · Data Management</h2>
        <p className={ui.pageSub}>
          Sync Closed Won deals from Vtiger. Quota targets come from Finance (T1 template) — H1 and H2 are fixed and never auto-summed from Q1–Q4.
        </p>
      </div>

      <AdminUsersPanel seed={loginSeed} seedReady={loginSeedReady} onRefresh={loadQuotas} />

      {(message || error) && (
        <div
          className={`flex items-start gap-2 rounded-xl px-4 py-3 text-sm ${
            error ? "bg-red-50 text-red-700 ring-1 ring-red-100" : "bg-emerald-50 text-emerald-800 ring-1 ring-emerald-100"
          }`}
        >
          {error ? <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /> : <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />}
          <span>{error ?? message}</span>
        </div>
      )}

      <div className={`${ui.card} space-y-4 p-4 sm:p-6`}>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <SectionHeader
            label="Sync from Vtiger CRM"
            description="Pulls Closed Won for the full FY (Q1–Q4)."
          />
          <div className="flex shrink-0 items-center gap-1.5 text-xs font-medium">
            {!syncStatusReady ? (
              <span className="text-slate-400">Checking…</span>
            ) : !syncStatus ? (
              <>
                <WifiOff className="h-3.5 w-3.5 text-amber-500" />
                <span className="text-amber-700">Status unavailable</span>
              </>
            ) : syncStatus.configured ? (
              <>
                <Wifi className="h-3.5 w-3.5 text-emerald-500" />
                <span className="text-emerald-600">Connected</span>
              </>
            ) : (
              <>
                <WifiOff className="h-3.5 w-3.5 text-red-400" />
                <span className="text-red-500">Not configured</span>
              </>
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          {["q1", "q2", "q3", "q4"].map((q) => (
            <div key={q} className="rounded-xl bg-slate-50 px-3 py-2 ring-1 ring-slate-100">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">{q}</p>
              <p className="font-mono text-lg font-semibold text-galaxy-navy">{dealCounts[q] ?? 0}</p>
              <p className="text-[10px] text-slate-400">deals in database</p>
            </div>
          ))}
          <div className="col-span-2 rounded-xl bg-galaxy-navy/5 px-3 py-2 ring-1 ring-galaxy-navy/10 sm:col-span-1">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-galaxy-navy/60">Total</p>
            <p className="font-mono text-lg font-semibold text-galaxy-navy">{dealCounts.total ?? 0}</p>
            <p className="text-[10px] text-slate-400">Closed Won</p>
          </div>
        </div>

        {syncStatus?.last_result && !isRunning && (
          <p className="flex items-center gap-1 text-xs text-galaxy-muted">
            <Clock className="h-3 w-3" />
            Last sync {syncStatus.last_run ? new Date(syncStatus.last_run + "Z").toLocaleString("en-IN") : "—"}
            {syncStatus.last_result.quarters?.length
              ? ` · ${syncStatus.last_result.quarters.map((q) => `${q.toUpperCase()} ${syncStatus.last_result?.deal_counts?.[q] ?? 0}`).join(" · ")}`
              : ""}
            {formatDbDeals(dealCounts) ? ` · database ${formatDbDeals(dealCounts)}` : ""}
          </p>
        )}

        {syncStatus?.last_error && !isRunning && (
          <p className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-600 ring-1 ring-red-100">
            Last error: {syncStatus.last_error}
          </p>
        )}

        <div className="space-y-3 rounded-xl bg-slate-50 p-4 ring-1 ring-slate-100">
          <div>
            <p className="text-sm font-semibold text-galaxy-navy">Automatic sync schedule</p>
            <p className="mt-0.5 text-xs text-galaxy-muted">
              When enabled, Galaxy starts a full FY sync on the schedule below. Days and weeks run at 02:00 IST;
              minutes and hours run from the last sync time. Minutes minimum is 30. Manual Sync still works anytime.
            </p>
          </div>
          {!syncStatusReady ? (
            <p className="text-sm text-galaxy-muted">Loading schedule…</p>
          ) : !syncStatus?.configured ? (
            <p className="text-sm text-amber-700">Vtiger is not configured — auto sync stays off until credentials are set.</p>
          ) : (
            <>
              <label className="flex min-h-10 items-center gap-2 text-sm text-galaxy-navy">
                <input
                  type="checkbox"
                  checked={scheduleDraft.enabled}
                  disabled={scheduleSaving || isRunning}
                  onChange={(e) => setScheduleDraft((d) => ({ ...d, enabled: e.target.checked }))}
                  className="h-4 w-4 rounded border-galaxy-border text-galaxy-navy focus:ring-galaxy-navy/30 disabled:cursor-not-allowed disabled:opacity-50"
                />
                Enable auto sync
              </label>
              <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-end">
                <label className="block min-w-0 flex-1 text-sm sm:max-w-[8rem]">
                  <span className="mb-1 block font-medium text-galaxy-navy">Every</span>
                  <input
                    type="number"
                    min={SYNC_INTERVAL_RANGES[scheduleDraft.interval_unit].min}
                    max={SYNC_INTERVAL_RANGES[scheduleDraft.interval_unit].max}
                    value={scheduleDraft.interval_value}
                    disabled={scheduleSaving || isRunning || !scheduleDraft.enabled}
                    onChange={(e) => {
                      const range = SYNC_INTERVAL_RANGES[scheduleDraft.interval_unit];
                      const n = Number(e.target.value);
                      setScheduleDraft((d) => ({
                        ...d,
                        interval_value: Number.isFinite(n) ? n : range.min,
                      }));
                    }}
                    className={ui.field}
                  />
                </label>
                <label className="block min-w-0 flex-1 text-sm sm:max-w-[10rem]">
                  <span className="mb-1 block font-medium text-galaxy-navy">Unit</span>
                  <select
                    value={scheduleDraft.interval_unit}
                    disabled={scheduleSaving || isRunning || !scheduleDraft.enabled}
                    onChange={(e) => {
                      const unit = parseSyncIntervalUnit(e.target.value);
                      const range = SYNC_INTERVAL_RANGES[unit];
                      setScheduleDraft((d) => ({
                        ...d,
                        interval_unit: unit,
                        interval_value: Math.min(
                          range.max,
                          Math.max(range.min, d.interval_value < range.min ? range.min : d.interval_value),
                        ),
                      }));
                    }}
                    className={`${ui.select} w-full`}
                  >
                    <option value="minutes">Minutes</option>
                    <option value="hours">Hours</option>
                    <option value="days">Days</option>
                    <option value="weeks">Weeks</option>
                  </select>
                </label>
                <button
                  type="button"
                  onClick={() => void saveSchedule()}
                  disabled={scheduleSaving || isRunning || !syncStatus?.configured}
                  className={`${ui.btnPrimary} w-full sm:w-auto`}
                >
                  {scheduleSaving ? "Saving…" : "Save schedule"}
                </button>
              </div>
              <p className="text-xs text-galaxy-muted">
                {scheduleDraft.interval_unit === "minutes"
                  ? "Minutes: choose at least 30 (up to 1440)."
                  : scheduleDraft.interval_unit === "hours"
                    ? "Hours: 1–168."
                    : scheduleDraft.interval_unit === "weeks"
                      ? "Weeks: 1–12, next run at 02:00 IST."
                      : "Days: 1–30, next run at 02:00 IST."}
              </p>
              <p className="text-xs text-galaxy-muted">
                {scheduleDraft.enabled && scheduleNextRun
                  ? `Next run: ${new Date(scheduleNextRun).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST`
                  : scheduleDraft.enabled
                    ? "Next run: after save, calculated from last sync"
                    : "Auto sync is off"}
              </p>
              {scheduleError && (
                <p className="flex items-start gap-2 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-red-100">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  {scheduleError}
                </p>
              )}
            </>
          )}
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-3">
          <button
            type="button"
            onClick={() => void triggerSync()}
            disabled={isRunning || busy || !syncStatus?.configured}
            className={`${ui.btnPrimary} w-full sm:w-auto`}
          >
            {isRunning ? (
              <>
                <RefreshCw className="h-4 w-4 animate-spin" />
                Syncing…
              </>
            ) : (
              <>
                <CloudDownload className="h-4 w-4" />
                Sync from Vtiger
              </>
            )}
          </button>
          {isRunning && (
            <button
              type="button"
              onClick={() => void cancelSync()}
              className="inline-flex w-full min-h-10 items-center justify-center gap-2 rounded-xl border border-red-200 bg-white px-4 py-2.5 text-sm font-semibold text-red-700 hover:bg-red-50 focus:outline-none focus:ring-4 focus:ring-red-200/60 sm:w-auto"
            >
              Cancel sync
            </button>
          )}
          <button
            type="button"
            onClick={openSyncHistory}
            disabled={!syncStatusReady}
            className={`${ui.btnGhost} w-full justify-center min-h-10 sm:w-auto`}
          >
            <History className="h-4 w-4" />
            Sync history
          </button>
          <button
            type="button"
            onClick={() => void rebuild()}
            disabled={busy || isRunning}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-galaxy-border bg-white px-4 py-2.5 text-sm font-semibold text-galaxy-navy hover:bg-slate-50 focus:outline-none focus:ring-4 focus:ring-galaxy-navy/10 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
          >
            <RefreshCw className={`h-4 w-4 ${busy ? "animate-spin" : ""}`} />
            Rebuild dashboard
          </button>
        </div>
      </div>

      {historyOpen && (
        <div
          className="fixed inset-0 z-40 flex items-end justify-center bg-galaxy-navy/20 p-0 sm:items-center sm:p-6"
          role="dialog"
          aria-modal="true"
          aria-labelledby="sync-history-title"
          onClick={() => setHistoryOpen(false)}
        >
          <div
            className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl bg-white shadow-lg sm:rounded-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 border-b border-galaxy-border/60 px-4 py-3 sm:px-6">
              <div>
                <h3 id="sync-history-title" className="flex items-center gap-2 font-semibold text-galaxy-navy">
                  <History className="h-4 w-4" />
                  Sync history
                </h3>
                <p className="mt-0.5 text-xs text-galaxy-muted">Last 90 days of Vtiger sync jobs (newest first).</p>
              </div>
              <button
                type="button"
                onClick={() => setHistoryOpen(false)}
                className={ui.btnGhost}
                aria-label="Close sync history"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">
              {historyLoading && <p className="text-sm text-galaxy-muted">Loading sync history…</p>}
              {historyError && (
                <p className="flex items-start gap-2 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-red-100">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  {historyError}
                </p>
              )}
              {!historyLoading && !historyError && (historyData?.items.length ?? 0) === 0 && (
                <p className="text-sm text-galaxy-muted">No sync jobs in the last 90 days.</p>
              )}

              {!historyLoading && !historyError && (historyData?.items.length ?? 0) > 0 && (
                <>
                  <div className="hidden overflow-x-auto md:block">
                    <table className="min-w-full text-sm">
                      <thead className={ui.tableHead}>
                        <tr>
                          <th className="px-3 py-2 text-left">Started (IST)</th>
                          <th className="px-3 py-2 text-left">Finished</th>
                          <th className="px-3 py-2 text-left">Duration</th>
                          <th className="px-3 py-2 text-left">Status</th>
                          <th className="px-3 py-2 text-right">Deals</th>
                          <th className="px-3 py-2 text-left">Error</th>
                        </tr>
                      </thead>
                      <tbody>
                        {historyData!.items.map((row) => (
                          <tr key={row.job_id} className="border-b border-galaxy-border/60">
                            <td className="px-3 py-2 whitespace-nowrap text-galaxy-navy">
                              {formatSyncIst(row.started_at)}
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap text-galaxy-muted">
                              {formatSyncIst(row.finished_at)}
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap text-galaxy-muted">
                              {syncDurationLabel(row.started_at, row.finished_at)}
                            </td>
                            <td className="px-3 py-2">
                              <span className={ui.badge}>{row.status}</span>
                            </td>
                            <td className="px-3 py-2 text-right font-mono text-galaxy-navy">
                              {row.last_result?.total_deals ?? "—"}
                            </td>
                            <td className="max-w-[14rem] truncate px-3 py-2 text-xs text-red-600" title={row.last_error || undefined}>
                              {row.last_error || "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className="space-y-3 md:hidden">
                    {historyData!.items.map((row) => (
                      <div key={row.job_id} className={`${ui.cardInner} space-y-1 p-4`}>
                        <div className="flex items-start justify-between gap-2">
                          <p className="text-sm font-semibold text-galaxy-navy">{formatSyncIst(row.started_at)}</p>
                          <span className={ui.badge}>{row.status}</span>
                        </div>
                        <p className="text-xs text-galaxy-muted">
                          Finished {formatSyncIst(row.finished_at)} · {syncDurationLabel(row.started_at, row.finished_at)}
                        </p>
                        <p className="text-sm text-galaxy-navy">
                          Deals: {row.last_result?.total_deals ?? "—"}
                        </p>
                        {row.last_error ? (
                          <p className="text-xs text-red-600">{row.last_error}</p>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-galaxy-border/60 px-4 py-3 text-sm text-galaxy-muted sm:px-6">
              <span>
                {historyData
                  ? `${historyData.total} job${historyData.total === 1 ? "" : "s"} · page ${historyData.page}`
                  : "—"}
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  className={ui.btnGhost}
                  disabled={historyLoading || historyPage <= 1}
                  onClick={() => setHistoryPage((p) => Math.max(1, p - 1))}
                >
                  Previous
                </button>
                <button
                  type="button"
                  className={ui.btnGhost}
                  disabled={
                    historyLoading ||
                    !historyData ||
                    historyData.page * historyData.page_size >= historyData.total
                  }
                  onClick={() => setHistoryPage((p) => p + 1)}
                >
                  Next
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <form onSubmit={(e) => void saveQuotas(e)} className={`${ui.card} space-y-4 p-4 sm:p-6`}>
        <div className="flex flex-col gap-4">
          <SectionHeader
            label="Quota roster (₹ Cr)"
            description="All targets are in crores of rupees (₹ Cr). H1, H2 and Annual are independent Finance figures (not Q1–Q4 sums). Changing a team asks when they joined it."
          />
          <p className="text-xs text-galaxy-muted">
            Download roster → edit quotas in Excel → Import roster. Names missing from the file are removed on
            import.
          </p>
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
            <div className="relative w-full sm:w-52">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="search"
                value={nameQuery}
                onChange={(e) => setNameQuery(e.target.value)}
                placeholder="Search name"
                aria-label="Search roster by name"
                className={`${ui.input} py-2`}
              />
            </div>
            <select
              value={divFilter}
              onChange={(e) => setDivFilter(e.target.value)}
              className={`${ui.select} w-full sm:w-auto`}
            >
              <option value="all">All divisions ({people.length})</option>
              {DIVISIONS.filter(Boolean).map((d) => (
                <option key={d} value={d}>
                  {d} ({people.filter((p) => p.division === d).length})
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void downloadTemplate()}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-galaxy-border bg-white px-3 py-2.5 text-sm font-semibold text-galaxy-navy hover:bg-slate-50 focus:outline-none focus:ring-4 focus:ring-galaxy-navy/10 sm:w-auto"
            >
              <Download className="h-4 w-4" />
              Download roster
            </button>
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              disabled={busy || isRunning}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-galaxy-border bg-white px-3 py-2.5 text-sm font-semibold text-galaxy-navy hover:bg-slate-50 focus:outline-none focus:ring-4 focus:ring-galaxy-navy/10 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
            >
              <FileSpreadsheet className="h-4 w-4" />
              Import roster
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".xlsx"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void importTemplate(f);
              }}
            />
            <button
              type="submit"
              disabled={busy || isRunning}
              className={`${ui.btnPrimary} w-full sm:ml-auto sm:w-auto`}
            >
              <Save className="h-4 w-4" />
              {busy ? "Saving…" : "Save quotas & refresh"}
            </button>
          </div>
        </div>

        {visible.length === 0 && (nameQuery.trim() || divFilter !== "all") && (
          <p className="text-sm text-slate-500">
            No one matches
            {nameQuery.trim() ? ` “${nameQuery.trim()}”` : ""}
            {divFilter !== "all" ? ` in ${divFilter}` : ""}.
          </p>
        )}

        <div className="overflow-x-auto rounded-xl ring-1 ring-slate-100">
          <table className="min-w-full text-sm">
            <thead className={ui.tableHead}>
              <tr>
                <th className="sticky left-0 z-10 bg-slate-50/95 px-3 py-2 backdrop-blur-sm" />
                <th className="sticky left-8 z-10 bg-slate-50/95 px-3 py-2 backdrop-blur-sm sm:left-10">Name</th>
                <th className="px-3 py-2">RTM/BU</th>
                <th className="px-3 py-2">Joined</th>
                <th className="px-3 py-2">Type</th>
                <th className="px-3 py-2">Reports to</th>
                <th className="px-3 py-2 text-right">Q1 ₹Cr</th>
                <th className="px-3 py-2 text-right">Q2 ₹Cr</th>
                <th className="px-3 py-2 text-right">H1 ₹Cr</th>
                <th className="px-3 py-2 text-right">Q3 ₹Cr</th>
                <th className="px-3 py-2 text-right">Q4 ₹Cr</th>
                <th className="px-3 py-2 text-right">H2 ₹Cr</th>
                <th className="px-3 py-2 text-right">Annual ₹Cr</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {visible.map((p) => {
                const idx = people.indexOf(p);
                const rtmChanged = p.division !== p.baselineDivision;
                const historyOpen = expandedHistory[p.name];
                return (
                  <RosterPersonRows
                    key={`${p.name}-${idx}`}
                    p={p}
                    rtmChanged={rtmChanged}
                    historyOpen={!!historyOpen}
                    onToggleHistory={() =>
                      setExpandedHistory((prev) => ({ ...prev, [p.name]: !prev[p.name] }))
                    }
                    onSaveHistory={(rows) => saveHistory(p.name, rows)}
                    onChangeDivision={(value) =>
                      updatePerson(idx, {
                        division: value,
                        joinChoice: value === p.baselineDivision ? null : p.joinChoice,
                        transfer_start:
                          value === p.baselineDivision || p.joinChoice !== "moved" ? null : p.transfer_start,
                      })
                    }
                    onChangeJoin={(choice) =>
                      updatePerson(idx, {
                        joinChoice: choice,
                        transfer_start: choice === "moved" ? p.transfer_start || toISODate(new Date()) : null,
                      })
                    }
                    onChangeTransferStart={(value) => updatePerson(idx, { transfer_start: value || null })}
                    onChangeType={(value) => updatePerson(idx, { type: value })}
                    managerNames={managerOptions.filter((name) => name !== p.name)}
                    onChangeManager={(value) => updatePerson(idx, { reporting_manager: value || null })}
                    onChangeQuota={(key, value) => updatePerson(idx, { [key]: value })}
                    onRemove={() => removePerson(idx)}
                  />
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="flex flex-col gap-3 rounded-xl bg-slate-50 p-3 ring-1 ring-slate-100 sm:flex-row sm:flex-wrap sm:items-end">
          <label className="w-full text-xs sm:w-auto">
            <span className="mb-1 block font-semibold uppercase tracking-wider text-slate-400">Add person</span>
            <input
              value={newRow.name}
              onChange={(e) => setNewRow((r) => ({ ...r, name: e.target.value }))}
              placeholder="Full name (canonical)"
              className={`${ui.field} w-full sm:w-48`}
            />
          </label>
          <select
            value={newRow.division}
            onChange={(e) =>
              setNewRow((r) => ({
                ...r,
                division: e.target.value,
                baselineDivision: e.target.value,
                assignments: [{ division: e.target.value, start_date: null, end_date: null }],
              }))
            }
            className={`${ui.select} w-full sm:w-auto`}
          >
            {DIVISIONS.filter(Boolean).map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
          <select
            value={newRow.type}
            onChange={(e) => setNewRow((r) => ({ ...r, type: e.target.value }))}
            className={`${ui.select} w-full sm:w-auto`}
          >
            {TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap">
            {QUOTA_KEYS.map((key) => (
              <label key={key} className="text-xs">
                <span className="mb-1 block uppercase tracking-wider text-slate-400">
                  {QUOTA_PERIOD_LABEL[key]} ₹Cr
                </span>
                <QuotaCrInput
                  value={newRow[key] ?? 0}
                  onChange={(next) => setNewRow((r) => ({ ...r, [key]: next }))}
                  periodLabel={QUOTA_PERIOD_LABEL[key]}
                  financeFixed={FIXED_HALF_KEYS.has(key)}
                  className={`w-full rounded-lg border px-2 py-2 text-right font-mono text-sm focus:outline-none focus:ring-4 focus:ring-galaxy-navy/10 sm:w-20 ${
                    FIXED_HALF_KEYS.has(key) ? "border-amber-200 bg-amber-50" : "border-galaxy-border"
                  }`}
                />
              </label>
            ))}
          </div>
          <button
            type="button"
            onClick={addPerson}
            className="inline-flex w-full min-h-10 items-center justify-center gap-1 rounded-xl border border-galaxy-border bg-white px-3 py-2 text-sm font-semibold text-galaxy-navy hover:bg-slate-50 focus:outline-none focus:ring-4 focus:ring-galaxy-navy/10 sm:w-auto"
          >
            <Plus className="h-4 w-4" />
            Add
          </button>
        </div>
      </form>

      {buNames.length > 0 && (
        <div className={`${ui.card} space-y-4 p-4 sm:p-6`}>
          <SectionHeader
            label="BU annual quotas (₹ Cr)"
            description="Used on the Business Units page. Saved together with the IC roster."
          />
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead className={ui.tableHead}>
                <tr>
                  <th className="sticky left-0 z-10 bg-slate-50/95 px-3 py-2 backdrop-blur-sm">BU</th>
                  {buDivs.map((d) => (
                    <th key={d} className="px-3 py-2 text-right">
                      {d}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {buNames.map((bu) => (
                  <tr key={bu} className="border-b border-slate-100">
                    <td className="sticky left-0 z-10 bg-white px-3 py-1.5 font-semibold text-galaxy-navy">{bu}</td>
                    {buDivs.map((d) => (
                      <td key={d} className="px-3 py-1.5 text-right">
                        <input
                          type="number"
                          step="0.01"
                          value={buQuotas[bu]?.[d] ?? 0}
                          onChange={(e) =>
                            setBuQuotas((prev) => ({
                              ...prev,
                              [bu]: { ...prev[bu], [d]: Number(e.target.value) },
                            }))
                          }
                          className="w-20 rounded-lg border border-galaxy-border px-2 py-1 text-right font-mono text-xs"
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

function RosterPersonRows({
  p,
  rtmChanged,
  historyOpen,
  onToggleHistory,
  onSaveHistory,
  onChangeDivision,
  onChangeJoin,
  onChangeTransferStart,
  onChangeType,
  managerNames,
  onChangeManager,
  onChangeQuota,
  onRemove,
}: {
  p: QuotaPerson;
  rtmChanged: boolean;
  historyOpen: boolean;
  onToggleHistory: () => void;
  onSaveHistory: (rows: AssignmentRow[]) => Promise<void>;
  onChangeDivision: (value: string) => void;
  onChangeJoin: (choice: "moved" | "wrong") => void;
  onChangeTransferStart: (value: string) => void;
  onChangeType: (value: string) => void;
  managerNames: string[];
  onChangeManager: (value: string) => void;
  onChangeQuota: (key: (typeof QUOTA_KEYS)[number], value: number) => void;
  onRemove: () => void;
}) {
  const rtmOptions = DIVISIONS.includes(p.division) ? DIVISIONS : [p.division, ...DIVISIONS];
  return (
    <Fragment>
      <tr className="border-b border-slate-100">
        <td className="sticky left-0 z-10 bg-white px-2 py-1.5">
          <button
            type="button"
            onClick={onToggleHistory}
            className="inline-flex min-h-10 min-w-10 items-center justify-center rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-galaxy-navy focus:outline-none focus:ring-4 focus:ring-galaxy-navy/10"
            aria-label={`Toggle assignment history for ${p.name}`}
          >
            {historyOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          </button>
        </td>
        <td className="sticky left-8 z-10 bg-white px-3 py-1.5 font-medium text-galaxy-navy sm:left-10">{p.name}</td>
        <td className="px-3 py-1.5">
          <select
            value={p.division}
            onChange={(e) => onChangeDivision(e.target.value)}
            className="rounded-lg border border-galaxy-border bg-white px-2 py-1 text-xs"
          >
            {rtmOptions.map((d) => (
              <option key={d || "blank"} value={d}>
                {d || "—"}
              </option>
            ))}
          </select>
        </td>
        <td className="px-3 py-1.5">
          {rtmChanged ? (
            <span className="text-xs font-medium text-galaxy-navy">
              {p.joinChoice === "moved"
                ? formatAssignmentDate(p.transfer_start)
                : p.joinChoice === "wrong"
                  ? "Corrected"
                  : "Choose"}
            </span>
          ) : (
            <span className="text-xs text-slate-400">—</span>
          )}
        </td>
        <td className="px-3 py-1.5">
          <select
            value={p.type}
            onChange={(e) => onChangeType(e.target.value)}
            className="rounded-lg border border-galaxy-border bg-white px-2 py-1 text-xs"
          >
            {TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </td>
        <td className="px-3 py-1.5">
          <select
            value={p.reporting_manager || ""}
            onChange={(e) => onChangeManager(e.target.value)}
            aria-label={`Reporting manager for ${p.name}`}
            className="max-w-[10rem] rounded-lg border border-galaxy-border bg-white px-2 py-1 text-xs focus:border-galaxy-navy/40 focus:outline-none focus:ring-4 focus:ring-galaxy-navy/10"
          >
            <option value="">—</option>
            {(p.reporting_manager && !managerNames.includes(p.reporting_manager)
              ? [p.reporting_manager, ...managerNames]
              : managerNames
            ).map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </td>
        {QUOTA_KEYS.map((key) => (
          <td key={key} className="px-3 py-1.5 text-right">
            <QuotaCrInput
              value={p[key] ?? 0}
              onChange={(next) => onChangeQuota(key, next)}
              periodLabel={QUOTA_PERIOD_LABEL[key]}
              financeFixed={FIXED_HALF_KEYS.has(key)}
              className={`w-20 rounded-lg border px-2 py-1 text-right font-mono text-xs focus:outline-none focus:ring-4 focus:ring-galaxy-navy/10 ${
                FIXED_HALF_KEYS.has(key) ? "border-amber-200 bg-amber-50" : "border-galaxy-border"
              }`}
            />
          </td>
        ))}
        <td className="px-3 py-1.5">
          <button type="button" onClick={onRemove} className="text-slate-400 hover:text-red-600">
            <Trash2 className="h-4 w-4" />
          </button>
        </td>
      </tr>
      {rtmChanged && (
        <tr className="border-b border-slate-100 bg-amber-50/70">
          <td colSpan={14} className="px-6 py-3">
            <fieldset>
              <legend className="text-sm font-medium text-galaxy-navy">
                When did they join {p.division}?
              </legend>
              <p className="mt-0.5 text-xs text-galaxy-muted">
                {p.name} is on {p.baselineDivision} today.
              </p>
              <div className="mt-3 flex flex-col gap-2">
                <label className="flex flex-wrap items-center gap-2 text-sm text-galaxy-text">
                  <input
                    type="radio"
                    name={`join-${p.name}`}
                    checked={p.joinChoice === "moved"}
                    onChange={() => onChangeJoin("moved")}
                    className="h-4 w-4 border-galaxy-border text-galaxy-navy focus:outline-none focus:ring-4 focus:ring-galaxy-navy/10"
                  />
                  They moved
                  {p.joinChoice === "moved" && (
                    <input
                      type="date"
                      value={p.transfer_start || ""}
                      onChange={(e) => onChangeTransferStart(e.target.value)}
                      aria-label={`Date ${p.name} joined ${p.division}`}
                      className="rounded-lg border border-galaxy-border bg-white px-2 py-1 text-xs focus:border-galaxy-navy/40 focus:outline-none focus:ring-4 focus:ring-galaxy-navy/10"
                    />
                  )}
                </label>
                {p.joinChoice === "moved" && (
                  <p className="pl-6 text-xs text-galaxy-muted">
                    Deals closed before this date stay on {p.baselineDivision}.
                  </p>
                )}
                <label className="flex items-center gap-2 text-sm text-galaxy-text">
                  <input
                    type="radio"
                    name={`join-${p.name}`}
                    checked={p.joinChoice === "wrong"}
                    onChange={() => onChangeJoin("wrong")}
                    className="h-4 w-4 border-galaxy-border text-galaxy-navy focus:outline-none focus:ring-4 focus:ring-galaxy-navy/10"
                  />
                  The old team was wrong
                </label>
                {p.joinChoice === "wrong" && (
                  <p className="pl-6 text-xs text-galaxy-muted">
                    This open stretch counts on {p.division}. Closed past teams stay as they are.
                  </p>
                )}
              </div>
            </fieldset>
          </td>
        </tr>
      )}
      {historyOpen && (
        <tr className="border-b border-slate-100 bg-slate-50/80">
          <td colSpan={14} className="px-6 py-3">
            <AssignmentHistoryEditor
              name={p.name}
              assignments={p.assignments}
              teamOptions={DIVISIONS}
              lockedReason={
                p.isNew
                  ? "Save the roster first, then edit this person's history"
                  : rtmChanged
                    ? "Save or undo the team change first"
                    : null
              }
              onSave={onSaveHistory}
            />
          </td>
        </tr>
      )}
    </Fragment>
  );
}
