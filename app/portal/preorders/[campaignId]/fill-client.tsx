"use client";
import { useEffect, useMemo, useState, useCallback, useRef } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DeliveryDateInput } from "@/components/ui/delivery-date-input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  ArrowLeft,
  Clock,
  LayoutGrid,
  Table2,
  Loader2,
  Check,
  Send,
  CheckCircle2,
  Lock,
  LockOpen,
  Eye,
  RefreshCw,
  AlertTriangle,
  PackageCheck,
  ExternalLink,
  Info,
  ChevronRight,
  Sparkles,
  Layers,
  Search,
  ImageIcon,
  Percent,
  HelpCircle,
  Plus,
} from "lucide-react";
import { GuidedTour, type TourStep } from "@/components/guided-tour";
import { isProblem, PROBLEMS, problemOf } from "./problem";
import { fmtMoney } from "@/app/preorder/preorder-shared";
import { computeConfirmedTotals, flattenRows } from "@/types/preorder";
import { vatIsMissing, vatLabel, toCents, fromCents, splitGross, addVat } from "@/lib/pricing";
import { cn } from "@/lib/utils";
import { Skeleton, stagger } from "@/components/ui/skeleton";
import {
  TabBar,
  SheetContextBar,
  FillModeNav,
  DiscountStatus,
  type FillMode,
  PreorderGridTab,
  PreorderGuidedTab,
  OrderSummaryPanel,
  PreorderReviewModal,
  SheetHeaderSkeleton,
  PreorderGridSkeleton,
  OrderSummaryPanelSkeleton,
} from "@/app/preorder/preorder-shared";
import {
  LINE_STATUS_LABELS,
  type AllocationResult,
  type AllocationView,
  type PortalCampaign,
  type PreorderCampaign,
  type PortalSubmission,
  type PreorderTerms,
  type LineStatus,
  type PricingContext,
  type PortalPreorderRef,
} from "@/types/preorder";
import { compareEntries, forgetUnsaved, keepUnsaved, knownState, newFormKey, readUnsaved, savedEntries, settleEntries, type Known } from "./unsaved";

type Mode = FillMode;

const LINE_STATUS_PILL: Record<LineStatus, string> = {
  pending: "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300",
  confirmed: "bg-lime-100 text-lime-700 dark:bg-lime-900/50 dark:text-lime-300",
  backorder: "bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300",
  cancelled: "bg-rose-100 text-rose-700 dark:bg-rose-900/50 dark:text-rose-300",
};

function fmtDate(v?: string | null): string {
  if (!v) return "";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? "" : new Intl.DateTimeFormat("en-GB", { dateStyle: "medium" }).format(d);
}

type LoadData = {
  campaign: PortalCampaign;
  submission: PortalSubmission;
  frozen: PreorderCampaign | null;
  allocation?: AllocationResult;
  orderMkId?: string | null;
  partner?: { mkId: string; name: string };
  preorders?: PortalPreorderRef[];
  ofForm?: boolean; // the preorder this very form wrote (asked for with its key)
};

function arrivedText(s: PortalSubmission): string {
  return s.status === "draft"
    ? "Your preorder was submitted, and it has been unlocked for changes since. This is how it is saved now."
    : "Your preorder was submitted.";
}

// The fill page URL of one of the customer's preorders in this campaign.
function fillHref(campaignId: string, account: string, opts: { submission?: string | null; isNew?: boolean }): string {
  const qs = new URLSearchParams();
  if (account) qs.set("account", account);
  if (opts.submission) qs.set("submission", opts.submission);
  if (opts.isNew) qs.set("new", "1");
  const q = qs.toString();
  return `/portal/preorders/${campaignId}${q ? `?${q}` : ""}`;
}

const TOUR_KEY = "t4a.portal.preorder-guide.v1";

// `account` — a portal agent filling for one of their clients (validated server-side
// against the agent's accounts; absent = the user's own partner).
// `initialSubmission` / `startNew` — which of the customer's preorders to open when the
// campaign allows several (`?submission=<id>` / `?new=1`); neither = the open draft,
// else the latest.
export default function FillClient({
  campaignId,
  account = "",
  initialSubmission = "",
  startNew = false,
}: {
  campaignId: string;
  account?: string;
  initialSubmission?: string;
  startNew?: boolean;
}) {
  const accountQs = account ? `?account=${encodeURIComponent(account)}` : "";
  // The preorder this page is on. Empty until a new preorder is first saved; then the
  // URL is pointed at it so a reload stays on the same preorder.
  const [subId, setSubId] = useState(initialSubmission);
  const subIdRef = useRef(initialSubmission);
  // This form's key goes with every write: sent again, it is the same preorder.
  const formKeyRef = useRef("");
  // A submit was sent and no answer came. Until that is settled nothing can be changed:
  // what is sent again must be what the first one sent.
  const [unconfirmed, setUnconfirmed] = useState(false);
  // The preorder as this page last read it: the server refuses to overwrite a newer one.
  const knownRef = useRef<Known>(null);
  // The server has another version than the entries on this page. Nothing is sent or
  // thrown away until the customer has decided.
  const [conflict, setConflict] = useState<PortalSubmission | null>(null);
  const [preorders, setPreorders] = useState<PortalPreorderRef[]>([]);
  const [campaign, setCampaign] = useState<PortalCampaign | null>(null);
  const [frozen, setFrozen] = useState<PreorderCampaign | null>(null);
  const [allocation, setAllocation] = useState<AllocationResult | null>(null);
  const [orderMkId, setOrderMkId] = useState<string | null>(null);
  const [submission, setSubmission] = useState<PortalSubmission | null>(null);
  const [partnerName, setPartnerName] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [terms, setTerms] = useState<PreorderTerms>({});
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("grid");
  const [busy, setBusy] = useState<null | "save" | "submit" | "retry">(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [status, setStatus] = useState<PortalSubmission["status"]>("draft");
  const [reviewOpen, setReviewOpen] = useState(false);
  const [showRequest, setShowRequest] = useState(false); // confirmed order: reveal the original request
  const [requestOpen, setRequestOpen] = useState(false);
  const [requestNote, setRequestNote] = useState("");
  const [requestBusy, setRequestBusy] = useState(false);
  const mounted = useRef(true);

  const applyLoad = useCallback((data: LoadData) => {
    setCampaign(data.campaign);
    setFrozen(data.frozen ?? null);
    setAllocation(data.allocation ?? null);
    setOrderMkId(data.orderMkId ?? null);
    knownRef.current = knownState(data.submission);
    setSubmission(data.submission);
    setPreorders(data.preorders ?? []);
    setPartnerName(data.partner?.name ?? data.submission?.partnerName ?? "");
    setStatus(data.submission.status);
    setTerms(data.submission.terms ?? {});
    setQuantities(savedEntries(data.submission).quantities);
  }, []);

  const load = useCallback(async () => {
    const qs = new URLSearchParams();
    if (account) qs.set("account", account);
    if (subIdRef.current) qs.set("submission", subIdRef.current);
    else if (startNew) qs.set("new", "1");
    formKeyRef.current ||= readUnsaved(campaignId, account, subIdRef.current)?.formKey ?? newFormKey();
    qs.set("form", formKeyRef.current);
    const q = qs.toString();
    const r = await fetch(`/api/portal/preorder/campaigns/${campaignId}${q ? `?${q}` : ""}`, { cache: "no-store" }).catch(() => {
      throw new Error("later");
    });
    const data = await r.json().catch(() => null);
    if (!r.ok) throw new Error(problemOf(r.status) ?? (data?.error === "no-account" ? "no-account" : "not-found"));
    return data as LoadData;
  }, [campaignId, account, startNew]);

  // Whether the loaded preorder is the one that entries without an id belong to. Where
  // several are allowed, one that is submitted already is another preorder.
  const isMine = useCallback(
    (data: LoadData) => data.ofForm || !!subIdRef.current || data.submission.status === "draft" || !data.campaign.allowMultiplePreorders,
    [],
  );

  // Remember which preorder this page is on once the server has given it an id.
  const multiple = !!campaign?.allowMultiplePreorders;
  useEffect(() => {
    const id = submission?.id ?? "";
    if (!id || id === subId) return;
    subIdRef.current = id;
    setSubId(id);
    if (!multiple) return;
    try {
      window.history.replaceState(null, "", fillHref(campaignId, account, { submission: id }));
    } catch {
      /* ignore */
    }
  }, [submission?.id, subId, multiple, campaignId, account]);

  useEffect(() => {
    mounted.current = true;
    load()
      .then((data) => {
        if (!mounted.current) return;
        applyLoad(data);
        setActiveTabId((data.frozen ?? data.campaign).tabs[0]?.id ?? null);
        // Entries of this tab that the server had not confirmed when the page was left.
        const server = data.submission;
        const byId = server.id ? readUnsaved(campaignId, account, server.id) : null;
        const left = byId ?? (!initialSubmission && isMine(data) ? readUnsaved(campaignId, account, "") : null);
        formKeyRef.current = left?.formKey || formKeyRef.current;
        if (!left || left.partnerMkId !== data.partner?.mkId) return;
        const verdict = settleEntries(left, server, !!data.ofForm);
        if (verdict === "arrived" || (data.campaign.status !== "open" && verdict !== "submitted")) {
          if (verdict === "arrived" && left.submitting) setFlash(arrivedText(server));
          forgetUnsaved(campaignId, account, server.id);
          return;
        }
        setQuantities(left.quantities);
        setTerms(left.terms);
        if (verdict !== "mine") {
          // The live sheet with this page's entries, as if nothing had been submitted.
          setFrozen(null);
          setAllocation(null);
          setSubmission({ ...server, status: "draft", registration: { state: "none", canRetry: false }, published: false });
          setStatus("draft");
          setConflict(server);
          // By now the page has an id, and a reload has to find them under it.
          forgetUnsaved(campaignId, account, server.id);
          keepUnsaved(campaignId, account, server.id, { ...left, submitting: false });
        } else if (left.submitting) setUnconfirmed(true);
        else setAutoState("pending");
      })
      .catch((e) => setError(e instanceof Error ? e.message : "error"))
      .finally(() => setLoading(false));
    return () => {
      mounted.current = false;
    };
  }, [load, applyLoad, isMine, initialSubmission, campaignId, account]);

  // While the order is being registered with Metakocka, poll until it settles.
  const registering = submission?.registration.state === "pending";
  useEffect(() => {
    if (!registering) return;
    const id = setInterval(() => {
      load()
        .then((data) => mounted.current && applyLoad(data))
        .catch(() => undefined);
    }, 4000);
    return () => clearInterval(id);
  }, [registering, load, applyLoad]);

  const setQty = useCallback((rowId: string, qty: number) => {
    setQuantities((prev) => {
      const next = { ...prev };
      if (qty <= 0) delete next[rowId];
      else next[rowId] = qty;
      return next;
    });
  }, []);

  // A preorder is LOCKED once submitted (or once the campaign is no longer open).
  // Locked = view only; an admin must unlock it (revert to draft) to allow edits.
  const locked = useMemo(() => {
    if (!campaign) return false;
    if (campaign.status !== "open" || unconfirmed || conflict) return true;
    return status === "submitted" || status === "confirmed";
  }, [campaign, status, unconfirmed, conflict]);

  // The sheet to render: the frozen snapshot once submitted (what was agreed), else
  // the live effective campaign.
  const sheet: PreorderCampaign | null = locked && frozen ? frozen : campaign;
  const currency = sheet?.currency ?? campaign?.currency ?? "EUR";
  // No configured VAT rate for this customer's country: nothing can be submitted.
  const vatMissing = vatIsMissing(campaign?.pricing);

  // Rows this customer cannot order (no price at all) that still carry a quantity —
  // e.g. saved before the price was removed. They block submit until removed.
  const unpricedFilled = useMemo(
    () => (sheet ? flattenRows(sheet).filter(({ row }) => row.unpriced && (quantities[row.id] || 0) > 0) : []),
    [sheet, quantities],
  );
  // Saved quantities on rows that are not on this customer's sheet any more (hidden by
  // an admin, product removed). Kept in the draft; shown here so nothing vanishes
  // silently — they are left out of a submit.
  const orphanLines = useMemo(() => {
    if (!sheet || locked) return [];
    const known = new Set(flattenRows(sheet).map(({ row }) => row.id));
    return (submission?.lines ?? []).filter((l) => !known.has(l.rowId) && (quantities[l.rowId] || 0) > 0);
  }, [sheet, locked, submission, quantities]);

  // Legacy per-line admin fulfilment (submissions made before immediate registration).
  const lineInfo = useMemo(() => {
    const m: Record<string, { lineStatus: LineStatus; confirmedQty: number | null }> = {};
    for (const l of submission?.lines ?? []) {
      if (l.lineStatus) m[l.rowId] = { lineStatus: l.lineStatus, confirmedQty: l.confirmedQty ?? null };
    }
    return m;
  }, [submission]);
  const legacyFulfilment = locked && !frozen && Object.values(lineInfo).some((i) => i.lineStatus !== "pending");

  const filledTabs = useMemo(
    () =>
      (sheet?.tabs ?? []).filter((t) =>
        t.groups.some((g) => g.rows.some((r) => (quantities[r.id] || 0) > 0)),
      ),
    [sheet, quantities],
  );

  const confirmedTotals = useMemo(
    () => (sheet && legacyFulfilment ? computeConfirmedTotals(sheet, quantities, lineInfo) : undefined),
    [sheet, legacyFulfilment, quantities, lineInfo],
  );

  // On the locked view keep the active tab on one that actually has items.
  useEffect(() => {
    if (!locked || filledTabs.length === 0) return;
    if (!activeTabId || !filledTabs.some((t) => t.id === activeTabId)) {
      setActiveTabId(filledTabs[0].id);
    }
  }, [locked, filledTabs, activeTabId]);

  const tabsForBar = locked ? filledTabs : sheet?.tabs ?? [];
  const activeTab = useMemo(
    () => sheet?.tabs.find((t) => t.id === activeTabId) ?? null,
    [sheet, activeTabId],
  );

  const partnerMkId = submission?.partnerMkId ?? "";
  const keep = useCallback(
    (submitting: boolean) => keepUnsaved(campaignId, account, subIdRef.current, { formKey: formKeyRef.current, known: knownRef.current, partnerMkId, quantities, terms, submitting }),
    [campaignId, account, partnerMkId, quantities, terms],
  );
  const keepRef = useRef(keep);
  useEffect(() => {
    keepRef.current = keep;
  }, [keep]);

  // The submit without an answer had arrived (or another page submitted the same).
  const showArrived = useCallback(
    (data: LoadData) => {
      forgetUnsaved(campaignId, account, data.submission.id);
      applyLoad(data);
      setUnconfirmed(false);
      setAutoState("idle");
      setFlash(arrivedText(data.submission));
    },
    [applyLoad, campaignId, account],
  );
  // Stop here and let the customer decide; what they entered stays.
  const showConflict = useCallback(
    (server: PortalSubmission) => {
      keep(false);
      setUnconfirmed(false);
      setAutoState("idle");
      setConflict(server);
    },
    [keep],
  );

  const save = useCallback(
    async (action: "save" | "submit"): Promise<void> => {
      if (!campaign) return;
      setBusy(action);
      setError(null);
      // Until an answer comes, a reload has to find out what became of the submit.
      if (action === "submit") keep(true);
      let answered = false;
      try {
        const send = () =>
          fetch(`/api/portal/preorder/submissions`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ campaignId, submissionId: subIdRef.current || undefined, formKey: formKeyRef.current, known: knownRef.current, account: account || undefined, quantities, terms, action }),
          });
        let r = await send();
        let data = await r.json().catch(() => ({}));
        const settle = () =>
          r.status === 409 && data.submission
            ? settleEntries({ known: knownRef.current, quantities, terms, submitting: action === "submit" && unconfirmed }, data.submission, !!data.ofForm)
            : null;
        if (settle() === "mine") {
          knownRef.current = knownState(data.submission);
          subIdRef.current = data.submission.id;
          r = await send();
          data = await r.json().catch(() => ({}));
        }
        const verdict = settle();
        if (verdict === "choose" || verdict === "submitted") return showConflict(data.submission);
        if (verdict === "arrived") {
          subIdRef.current = data.submission.id;
          return showArrived(await load());
        }
        // A 5xx says nothing about whether it was done, and neither does "no account": that is
        // also the answer while the customer cannot be looked up.
        // An ended login says it about this try, not about one before it.
        answered = r.status < 500 && data?.error !== "no-account" && !(r.status === 401 && unconfirmed);
        if (r.status === 409 && data?.error === "locked") throw new Error("This preorder is locked. Please contact us to make changes.");
        if (!r.ok) throw new Error(problemOf(r.status) ?? data?.message ?? data?.error ?? "Save failed");
        if (data.submission?.id) subIdRef.current = data.submission.id;
        knownRef.current = knownState(data.submission);
        forgetUnsaved(campaignId, account, subIdRef.current);
        setUnconfirmed(false);
        setConflict(null);
        const dropped: string[] = data.dropped ?? [];
        if (action === "submit") {
          // Reload everything: the frozen sheet and registration state come from the server.
          // The preorder is submitted even when that fails, so it must not read as an error.
          const fresh = await load().catch(() => null);
          if (fresh) applyLoad(fresh);
          else {
            setSubmission(data.submission);
            setStatus(data.submission.status);
          }
          const reg = ((fresh ?? data).submission as PortalSubmission).registration.state;
          setFlash(
            reg === "done"
              ? "Preorder submitted — thank you!"
              : reg === "pending"
                ? "Preorder submitted — registering your order…"
                : "Preorder saved — registration pending.",
          );
        } else {
          setSubmission(data.submission);
          setStatus(data.submission.status);
          setSavedAt(new Date());
          setAutoState("saved");
          setFlash(dropped.length ? `Draft saved · ${dropped.length} item${dropped.length === 1 ? "" : "s"} kept aside (no longer offered to you)` : "Draft saved");
        }
        setTimeout(() => setFlash(null), 4500);
      } catch (e) {
        const message = e instanceof Error ? e.message : "Save failed";
        if (action === "submit") {
          setUnconfirmed(!answered);
          if (!answered) return void (message === "login" && setError(message));
          keep(false);
        }
        setError(message);
      } finally {
        setBusy(null);
      }
    },
    [campaign, campaignId, account, quantities, terms, unconfirmed, load, applyLoad, keep, showArrived, showConflict],
  );

  // After a submit without an answer: it may have arrived, so look first, then send the
  // same again. The server recognises the form and never submits it twice.
  const settleSubmit = useCallback(async () => {
    setBusy("submit");
    const fresh = await load().catch(() => null);
    const verdict = fresh && isMine(fresh) ? settleEntries({ known: knownRef.current, quantities, terms, submitting: true }, fresh.submission, !!fresh.ofForm) : "mine";
    if (!fresh || verdict === "mine") return save("submit");
    if (verdict === "arrived") showArrived(fresh);
    else showConflict(fresh.submission);
    setBusy(null);
  }, [load, isMine, save, quantities, terms, showArrived, showConflict]);

  // The customer's choice: go on with the entries on this page, or with the server's.
  function keepMine() {
    if (!conflict) return;
    knownRef.current = knownState(conflict);
    subIdRef.current = conflict.id;
    setSubmission(conflict);
    setConflict(null);
    setAutoState("pending");
  }
  function dropMine() {
    if (!conflict) return;
    forgetUnsaved(campaignId, account, conflict.id);
    reloadingRef.current = true;
    window.location.href = fillHref(campaignId, account, { submission: conflict.id });
  }

  // Autosave the draft: every change after the first load is saved 1.2 s after the
  // customer stops typing (never while another save / submit is in flight, never once
  // the preorder is locked). Manual "Save draft" is gone — nothing to remember.
  const dirtyRef = useRef(false);
  const loadedRef = useRef(false);
  const [autoState, setAutoState] = useState<"idle" | "pending" | "saving" | "saved" | "error">("idle");
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  useEffect(() => {
    if (!loadedRef.current) return;
    if (locked) return;
    dirtyRef.current = true;
    keep(false);
    setAutoState("pending");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quantities, terms]);
  useEffect(() => {
    if (!loading && campaign) loadedRef.current = true;
  }, [loading, campaign]);
  useEffect(() => {
    if (autoState !== "pending" || locked) return;
    const t = setTimeout(async () => {
      if (busy !== null) return; // try again on the next change
      dirtyRef.current = false;
      setAutoState("saving");
      try {
        const r = await fetch(`/api/portal/preorder/submissions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ campaignId, submissionId: subIdRef.current || undefined, formKey: formKeyRef.current, known: knownRef.current, account: account || undefined, quantities, terms, action: "save" }),
        });
        const data = await r.json().catch(() => ({}));
        if (r.status === 409 && data.submission) {
          const verdict = settleEntries({ known: knownRef.current, quantities, terms, submitting: false }, data.submission, !!data.ofForm);
          // Typed more while this was on its way: that was not submitted.
          const more = verdict === "arrived" && dirtyRef.current;
          if (verdict === "choose" || verdict === "submitted" || more) return setConflict(data.submission);
          knownRef.current = knownState(data.submission);
          subIdRef.current = data.submission.id;
          if (verdict === "arrived") return showArrived(await load());
          return setAutoState("pending");
        }
        if (!r.ok) throw new Error(problemOf(r.status) ?? data?.message ?? data?.error ?? "Autosave failed");
        setError((shown) => (isProblem(shown) ? null : shown));
        if (data.submission) {
          if (data.submission.id) subIdRef.current = data.submission.id;
          knownRef.current = knownState(data.submission);
          setSubmission(data.submission);
          setStatus(data.submission.status);
        }
        setSavedAt(new Date());
        setAutoState(dirtyRef.current ? "pending" : "saved");
        // A submit that started meanwhile keeps its own note.
        if (readUnsaved(campaignId, account, "")?.submitting || readUnsaved(campaignId, account, subIdRef.current)?.submitting) return;
        forgetUnsaved(campaignId, account, subIdRef.current);
        if (dirtyRef.current) keepRef.current(false);
      } catch (e) {
        setAutoState("error");
        if (e instanceof Error && isProblem(e.message)) setError(e.message);
      }
    }, 1200);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoState, quantities, terms, locked, busy, campaignId, account]);

  // Closing the tab would lose entries that could not be saved.
  const reloadingRef = useRef(false); // a reload in this tab keeps them
  const atRisk = unconfirmed || !!conflict || (autoState === "error" && !locked);
  useEffect(() => {
    if (!atRisk) return;
    const warn = (e: BeforeUnloadEvent) => {
      if (!reloadingRef.current) e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [atRisk]);

  const retryRegistration = useCallback(async () => {
    if (!submission?.id) return;
    setBusy("retry");
    setError(null);
    try {
      const r = await fetch(`/api/portal/preorder/submissions/${submission.id}/register${accountQs}`, { method: "POST" });
      const data = await r.json().catch(() => ({}));
      if (data?.submission) setSubmission(data.submission);
      const fresh = await load();
      applyLoad(fresh);
    } catch (e) {
      setError(e instanceof Error && e.message === "login" ? e.message : "Could not retry right now. Please try again in a moment.");
    } finally {
      setBusy(null);
    }
  }, [submission?.id, accountQs, load, applyLoad]);

  async function submitUnlockRequest() {
    setRequestBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/portal/preorder/unlock-request`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ campaignId, submissionId: subIdRef.current || undefined, account: account || undefined, note: requestNote }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(problemOf(r.status) ?? data?.error ?? "Failed");
      setSubmission((prev) => (prev ? { ...prev, unlockRequest: data.submission?.unlockRequest ?? prev.unlockRequest } : prev));
      setRequestOpen(false);
      setFlash("Change request sent — we'll be in touch.");
      setTimeout(() => setFlash(null), 4000);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
    } finally {
      setRequestBusy(false);
    }
  }

  // ── First-visit quick guide ──
  // Opens once per browser on an editable preorder (a convenience flag in
  // localStorage — blocked storage just means the guide shows again); "Quick guide"
  // in the header replays it. Steps that need the other view switch to it.
  const [tourOpen, setTourOpen] = useState(false);
  const tourReady = !loading && !!campaign && !locked;
  useEffect(() => {
    if (!tourReady) return;
    let seen = false;
    try {
      seen = window.localStorage.getItem(TOUR_KEY) === "done";
    } catch {
      /* storage blocked: show the guide */
    }
    if (seen) return;
    const t = window.setTimeout(() => setTourOpen(true), 500);
    return () => window.clearTimeout(t);
  }, [tourReady]);

  const tour = useMemo(() => {
    const steps: (TourStep & { mode?: Mode })[] = [
      {
        title: "Welcome to your preorder",
        icon: <Sparkles className="w-4 h-4" />,
        body: (
          <>
            A one-minute tour of how ordering works here. You can skip it and reopen it any time from{" "}
            <span className="font-medium text-foreground">Quick guide</span> at the top.
          </>
        ),
      },
    ];
    if (tabsForBar.length > 1)
      steps.push({
        target: "sections",
        title: "Product sections",
        icon: <Layers className="w-4 h-4" />,
        body: (
          <>
            The range is split into sections — each has its own products (and can have its own volume discount). Click a section to switch; the
            number next to it shows how many items you&apos;ve picked there.
            <span className="mt-3 block text-[11px] font-medium uppercase tracking-wide text-muted-foreground/80">Watch — switching for you</span>
            <span className="mt-1.5 flex flex-wrap gap-1" aria-hidden>
              {tabsForBar.map((t) => (
                <span
                  key={t.id}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] transition-colors duration-300",
                    t.id === activeTabId ? "bg-lime-600 text-white font-semibold" : "bg-muted text-muted-foreground",
                  )}
                >
                  <Layers className="w-2.5 h-2.5" />
                  {t.name || "Section"}
                </span>
              ))}
            </span>
          </>
        ),
      });
    steps.push(
      {
        target: "view",
        mode: "guided",
        title: "Two ways to order",
        icon: <LayoutGrid className="w-4 h-4" />,
        body: (
          <>
            <span className="font-medium text-foreground">Catalogue</span> — browse products with pictures.{" "}
            <span className="font-medium text-foreground">Order sheet</span> — one fast table of every variant, ideal when you know what you
            want. Switch any time; your quantities are the same in both.
          </>
        ),
      },
      {
        target: "search",
        mode: "guided",
        title: "Find a product",
        icon: <Search className="w-4 h-4" />,
        body: "Type part of a name to narrow the catalogue down.",
      },
      {
        target: "product",
        mode: "guided",
        title: "Open a product",
        icon: <ImageIcon className="w-4 h-4" />,
        body: (
          <>
            Click a card to open it: browse its photos (click a photo to zoom, use ← → to flip through), see every size with its price, and set
            quantities right there. Labels like <span className="font-medium text-foreground">NEW</span> or{" "}
            <span className="font-medium text-foreground">PRE</span> mark special items.
          </>
        ),
      },
      {
        target: "sheet",
        mode: "grid",
        title: "The order sheet",
        icon: <Table2 className="w-4 h-4" />,
        body: "Every variant in one table with its SKU, EAN and prices. Type a quantity straight into a row — search works by name or SKU too.",
      },
    );
    if (sheet?.pricing || sheet?.tabs.some((t) => (t.tiers?.length ?? 0) > 0))
      steps.push({
        target: "pricing",
        mode: "guided",
        title: "Your prices & volume discount",
        icon: <Percent className="w-4 h-4" />,
        body: sheet?.tabs.some((t) => t.groups.some((g) => g.rows.some((r) => r.fixedPrice))) ? (
          <>
            How you are priced, and how close you are to the next volume discount. Discount levels count your whole order, across every section.
            Products marked <span className="font-medium text-foreground">Fixed price</span> are never discounted — but they still count towards
            reaching a discount level.
          </>
        ) : (
          "How you are priced, and how close you are to the next volume discount. Discount levels count your whole order, across every section."
        ),
      });
    steps.push(
      {
        target: "summary",
        mode: "guided",
        title: "Summary & submit",
        icon: <Send className="w-4 h-4" />,
        body: (
          <>
            Totals update as you go and your draft saves automatically — come back any time. Add a delivery date or a note, then{" "}
            <span className="font-medium text-foreground">Preview &amp; submit</span>. Once submitted the preorder is locked; you can still request
            changes.
          </>
        ),
      },
      {
        target: "guide",
        title: "That's it",
        icon: <HelpCircle className="w-4 h-4" />,
        body: "Reopen this guide whenever you need it. Happy ordering!",
      },
    );
    return steps;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabsForBar.map((t) => t.id).join("|"), sheet, activeTabId]);

  // "Product sections" step: flip through the sections live so the customer sees what
  // a switch does (tab underline, products, counts), then return to where they were.
  // Skipped for reduced motion — the step still points at the tab bar.
  const [tourIndex, setTourIndex] = useState(0);
  const activeTabRef = useRef(activeTabId);
  activeTabRef.current = activeTabId;
  const sectionIds = tabsForBar.map((t) => t.id).join("|");
  const demoSections = tourOpen && tour[tourIndex]?.target === "sections";
  useEffect(() => {
    if (!demoSections) return;
    const ids = sectionIds.split("|").filter(Boolean);
    if (ids.length < 2) return;
    try {
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    } catch {
      /* no matchMedia: animate */
    }
    const original = activeTabRef.current;
    let i = Math.max(0, ids.indexOf(original ?? ""));
    const timer = window.setInterval(() => {
      i = (i + 1) % ids.length;
      setActiveTabId(ids[i]);
    }, 1400);
    return () => {
      window.clearInterval(timer);
      setActiveTabId(original);
    };
  }, [demoSections, sectionIds]);

  const closeTour = useCallback((completed: boolean) => {
    void completed;
    setTourOpen(false);
    setMode("grid"); // the order sheet is the default view
    try {
      window.localStorage.setItem(TOUR_KEY, "done");
    } catch {
      /* storage blocked */
    }
  }, []);

  if (loading) {
    return (
      <div className="flex flex-col h-full">
        <SheetHeaderSkeleton
          backHref="/portal/preorders"
          right={
            <div className="hidden sm:flex items-center gap-0.5 rounded-lg border border-border p-0.5">
              <span className="flex items-center gap-1 rounded-md px-2 py-1 text-[12px] bg-muted text-foreground font-medium"><Table2 className="w-3.5 h-3.5" /> Grid</span>
              <span className="flex items-center gap-1 rounded-md px-2 py-1 text-[12px] text-muted-foreground"><LayoutGrid className="w-3.5 h-3.5" /> Store</span>
            </div>
          }
        />
        <div className="flex-1 min-h-0 overflow-y-auto">
          <div className="p-4 md:p-6 grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-6 items-start">
            <div className="min-w-0">
              <PreorderGridSkeleton />
              <section className="mt-6 rounded-xl border border-border bg-surface p-4">
                <h2 className="text-[13px] font-semibold text-foreground mb-3">Your details</h2>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {[
                    { label: "Name" }, { label: "Country" },
                    { label: "Invoice address", wide: true }, { label: "Shipping address", wide: true },
                    { label: "Phone" }, { label: "Requested delivery" },
                  ].map(({ label, wide }, i) => (
                    <div key={label} className={wide ? "sm:col-span-2" : undefined}>
                      <label className="text-[11px] font-medium text-muted-foreground">{label}</label>
                      <Skeleton className="mt-1 h-9 w-full rounded-md" delay={stagger(i, 40, 300)} />
                    </div>
                  ))}
                  <div className="sm:col-span-2">
                    <label className="text-[11px] font-medium text-muted-foreground">Comment</label>
                    <Skeleton className="mt-1 h-[74px] w-full rounded-md" delay={560} />
                  </div>
                </div>
              </section>
            </div>
            <aside className="lg:sticky lg:top-4 space-y-3">
              <OrderSummaryPanelSkeleton />
              <div className="rounded-xl border border-border bg-surface p-3 space-y-2">
                <Button className="w-full" disabled><Eye className="w-4 h-4" /> Preview &amp; submit</Button>
                <p className="text-[11px] text-muted-foreground text-center pt-0.5">Changes save automatically. Once submitted, your preorder is locked.</p>
              </div>
            </aside>
          </div>
        </div>
      </div>
    );
  }
  if (error === "no-account") {
    return (
      <div className="p-8 max-w-lg mx-auto text-center">
        <p className="text-[14px] font-medium text-foreground">No B2B account matched</p>
        <p className="text-[13px] text-muted-foreground mt-1"><Link href="/portal/no-account" className="underline">Learn more</Link></p>
      </div>
    );
  }
  // A reload leads to the login when that has ended, and back here.
  const reload = () => { reloadingRef.current = true; window.location.reload(); };
  if (!campaign && isProblem(error)) {
    const { title, text, button } = PROBLEMS[error];
    return (
      <div className="p-8 max-w-lg mx-auto text-center" role="alert">
        <p className="text-[14px] font-medium text-foreground">{title}</p>
        <p className="text-[13px] text-muted-foreground mt-1 mb-4">{text}</p>
        <Button onClick={reload}>{button}</Button>
      </div>
    );
  }
  const errorNote = error && error !== "no-account" && error !== "not-found" && (
    <p className="text-[12px] text-destructive text-center pt-1" role="alert">
      {isProblem(error) ? `${PROBLEMS[error].title}. ${PROBLEMS[error].text}` : error}
      {error === "login" && <> <button type="button" className="underline font-medium" onClick={reload}>{PROBLEMS.login.button}</button></>}
    </p>
  );
  if (error === "not-found" || !campaign || !sheet) {
    return (
      <div className="p-8 max-w-lg mx-auto text-center">
        <p className="text-[14px] font-medium text-foreground">Preorder not available</p>
        <Link href="/portal/preorders" className="text-[13px] text-muted-foreground hover:text-foreground inline-flex items-center gap-1 mt-2">
          <ArrowLeft className="w-4 h-4" /> Back to preorders
        </Link>
      </div>
    );
  }

  const submitted = status === "submitted" || status === "confirmed";
  const published = !!submission?.published && !!allocation;
  // Once we confirmed the order, that is what the customer sees; the original request
  // is one click away, not a second copy of the sheet.
  const confirmedShown = !!(published && allocation && allocation.state === "ok");
  const registration = submission?.registration ?? { state: "none" as const, canRetry: false };

  const renderStatusCell = (rowId: string) => {
    const info = lineInfo[rowId];
    if (!info) return null;
    return (
      <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium", LINE_STATUS_PILL[info.lineStatus])}>
        {LINE_STATUS_LABELS[info.lineStatus]}
      </span>
    );
  };

  // Legacy qty column on the locked view: "ordered / confirmed".
  const renderQtyCell = (rowId: string, ordered: number) => {
    const info = lineInfo[rowId];
    const confirmed = info && info.lineStatus === "confirmed" ? info.confirmedQty ?? ordered : 0;
    const differs = confirmed !== ordered;
    return (
      <span className="tabular-nums text-[12px]">
        <span className="font-medium text-foreground">{ordered}</span>
        <span className="text-muted-foreground"> / </span>
        <span
          className={cn(
            "font-semibold",
            confirmed === 0
              ? "text-muted-foreground"
              : differs
              ? "text-amber-600 dark:text-amber-400"
              : "text-lime-600 dark:text-lime-400",
          )}
        >
          {confirmed}
        </span>
      </span>
    );
  };

  return (
    <div className="flex flex-col h-full">
      <header className="border-b border-border shrink-0 bg-background/80 backdrop-blur-sm sticky top-0 z-20">
        <div className="flex items-center gap-3 px-4 md:px-6 h-14">
          <Link href="/portal/preorders" className="text-muted-foreground hover:text-foreground shrink-0" aria-label="Back">
            <ArrowLeft className="w-4 h-4" />
          </Link>
          <div className="min-w-0">
            <h1 className="text-[15px] font-semibold text-foreground truncate leading-tight">{campaign.title}</h1>
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
              {account && partnerName && (
                <span className="inline-flex items-center gap-1 rounded-full bg-teal-500/10 text-teal-700 dark:text-teal-300 px-2 font-medium max-w-[14rem]" title={`Ordering for ${partnerName}`}>
                  <span className="truncate">For {partnerName}</span>
                </span>
              )}
              {sheet.deadline && (
                <span className="inline-flex items-center gap-1"><Clock className="w-3 h-3" /> Deadline {fmtDate(sheet.deadline)}</span>
              )}
              {submitted && (
                <span className="inline-flex items-center gap-1 text-lime-600 dark:text-lime-400 font-medium">
                  <CheckCircle2 className="w-3 h-3" /> Submitted{submission?.submittedAt ? ` ${fmtDate(submission.submittedAt)}` : ""}
                </span>
              )}
              {locked && !unconfirmed && !conflict && (
                <span className="inline-flex items-center gap-1 text-muted-foreground font-medium">
                  <Lock className="w-3 h-3" /> Locked
                </span>
              )}
              {multiple && (
                <PreorderSwitcher
                  current={submission}
                  preorders={preorders}
                  onPick={(id) => { window.location.href = fillHref(campaignId, account, { submission: id }); }}
                />
              )}
            </div>
          </div>
          <div className="flex-1" />
          {multiple && campaign.status === "open" && status !== "draft" && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => { window.location.href = fillHref(campaignId, account, { isNew: true }); }}
              className="h-8 text-[12px] shrink-0"
              title="Start another preorder in this campaign"
            >
              <Plus className="w-3.5 h-3.5" /> New preorder
            </Button>
          )}
          {!locked && (
            <DiscountStatus tab={activeTab} tabs={sheet.tabs} quantities={quantities} currency={currency} pricing={sheet.pricing} className="shrink-0" />
          )}
          {!locked && (
            <Button
              variant="ghost"
              size="sm"
              data-tour="guide"
              onClick={() => setTourOpen(true)}
              className="h-8 text-[12px] text-muted-foreground hover:text-foreground shrink-0"
            >
              <HelpCircle className="w-3.5 h-3.5" /> Quick guide
            </Button>
          )}
        </div>
        <div className="px-4 md:px-6 flex items-stretch gap-3">
          {tabsForBar.length > 0 && (
            <div data-tour="sections" className="min-w-0 flex">
              <TabBar tabs={tabsForBar} activeId={activeTabId} onSelect={setActiveTabId} quantities={quantities} />
            </div>
          )}
          <div className="flex-1" />
          {!locked && (
            <div data-tour="view" className="flex">
              <FillModeNav mode={mode} onChange={setMode} />
            </div>
          )}
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className="p-4 md:p-6 grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-6 items-start">
          {/* Sheet */}
          <div className="min-w-0">

            {conflict && (
              <ConflictCard
                saved={conflict}
                mine={{ quantities, terms }}
                campaign={campaign}
                href={fillHref(campaignId, account, { submission: conflict.id })}
                onKeepMine={keepMine}
                onUseSaved={dropMine}
              />
            )}

            {published && allocation && (
              <YourOrderCard allocation={allocation} currency={currency} orderMkId={orderMkId} pricing={sheet?.pricing} />
            )}

            {confirmedShown && (
              <button
                type="button"
                onClick={() => setShowRequest((v) => !v)}
                className="mb-3 inline-flex items-center gap-1.5 text-[12px] text-muted-foreground hover:text-foreground"
              >
                <ChevronRight className={cn("w-3.5 h-3.5 transition-transform", showRequest && "rotate-90")} />
                {showRequest ? "Hide" : "Show"} what you originally requested{submission?.submittedAt ? ` (${fmtDate(submission.submittedAt)})` : ""}
              </button>
            )}

            {/* The order document: status → how you are priced / discount progress →
                the products. One frame, rows divided, nothing floating. */}
            {(!confirmedShown || showRequest) && (
            <div data-tour={mode === "grid" ? "sheet" : undefined} className="rounded-2xl border border-border bg-surface overflow-hidden divide-y divide-border/60">
              {locked && submitted && !confirmedShown && (
                <RegistrationBanner registration={registration} published={published} busy={busy === "retry"} onRetry={retryRegistration} />
              )}
              {locked && !submitted && (
                <div className="bg-muted/30 px-4 py-2.5 text-[13px] text-muted-foreground flex items-center gap-2">
                  <Lock className="w-4 h-4 shrink-0" />
                  {conflict
                    ? "This is what you entered on this page. Nothing of it is lost; it can be changed again once you have decided."
                    : unconfirmed
                    ? "This is what you submitted. It can\u2019t be changed until we know whether it arrived."
                    : "This campaign is closed. You\u2019re viewing your preorder as it was saved."}
                </div>
              )}
              {locked && submitted && (
                <div className="px-4 py-2.5 flex items-baseline gap-2">
                  <h2 className="text-[13px] font-semibold text-foreground">Your preorder request</h2>
                  <span className="text-[11px] text-muted-foreground">what you submitted{submission?.submittedAt ? ` on ${fmtDate(submission.submittedAt)}` : ""}</span>
                </div>
              )}
              {(sheet.pricing || orphanLines.length > 0 || unpricedFilled.length > 0 || (activeTab && (activeTab.tiers?.length ?? 0) > 0)) && (
              <div data-tour="pricing" className="divide-y divide-border/60 bg-muted/10">
                <SheetContextBar pricing={sheet.pricing} tab={activeTab} tabs={sheet.tabs} quantities={quantities} currency={currency} />
                {orphanLines.length > 0 && (
                  <div className="px-4 py-2.5 text-[12px] text-amber-800 dark:text-amber-300 flex items-start gap-2.5 bg-amber-50/70 dark:bg-amber-950/30">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-px text-amber-600" />
                    <div className="min-w-0">
                      <span className="font-semibold">{orphanLines.length} item{orphanLines.length === 1 ? "" : "s"} from your saved preorder {orphanLines.length === 1 ? "is" : "are"} no longer offered to you</span>{" "}
                      ({orphanLines.slice(0, 4).map((l) => `${l.code || "item"} × ${l.qty}`).join(", ")}{orphanLines.length > 4 ? ", …" : ""}). {orphanLines.length === 1 ? "It stays" : "They stay"} in your draft but will not be part of a submitted preorder — contact us if you still need {orphanLines.length === 1 ? "it" : "them"}.
                    </div>
                  </div>
                )}
                {unpricedFilled.length > 0 && !locked && (
                  <div className="px-4 py-2.5 text-[12px] text-amber-800 dark:text-amber-300 flex items-start gap-2.5 bg-amber-50/70 dark:bg-amber-950/30">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-px text-amber-600" />
                    <div className="min-w-0">
                      <span className="font-semibold">{unpricedFilled.length} product{unpricedFilled.length === 1 ? "" : "s"} in your preorder {unpricedFilled.length === 1 ? "has" : "have"} no price yet</span>{" "}
                      and cannot be ordered: {unpricedFilled.slice(0, 4).map(({ row }) => row.name).join(", ")}{unpricedFilled.length > 4 ? ", …" : ""}.{" "}
                      <button
                        type="button"
                        className="underline font-medium"
                        onClick={() => setQuantities((prev) => { const next = { ...prev }; for (const { row } of unpricedFilled) delete next[row.id]; return next; })}
                      >
                        Remove {unpricedFilled.length === 1 ? "it" : "them"}
                      </button>{" "}
                      or contact us.
                    </div>
                  </div>
                )}
              </div>
              )}
            {!activeTab ? (
              <div className="text-center text-[13px] text-muted-foreground py-16">
                {locked ? "No items in this preorder." : "This sheet has no tabs yet."}
              </div>
            ) : locked ? (
              legacyFulfilment ? (
                <PreorderGridTab
                  tab={activeTab}
                  quantities={quantities}
                  currency={currency}
                  readOnly
                  onlyFilled
                  qtyHeader="Qty / Conf."
                  renderQty={renderQtyCell}
                  extraHeader={<th className="text-[10px] uppercase tracking-wider font-semibold text-muted-foreground px-2 py-2 text-left w-32">Status</th>}
                  renderExtraCell={renderStatusCell}
                  pricing={sheet.pricing}
                  bare
                />
              ) : (
                <PreorderGridTab tab={activeTab} tabs={sheet.tabs} quantities={quantities} currency={currency} readOnly onlyFilled pricing={sheet.pricing} bare />
              )
            ) : mode === "grid" ? (
              <PreorderGridTab tab={activeTab} tabs={sheet.tabs} quantities={quantities} onQty={setQty} currency={currency} pricing={sheet.pricing} bare searchable />
            ) : (
              <div className="p-4">
                <PreorderGuidedTab tab={activeTab} quantities={quantities} onQty={setQty} currency={currency} pricing={sheet.pricing} />
              </div>
            )}
            </div>
            )}
          </div>

          {/* Sidebar */}
          <aside data-tour="summary" className="lg:sticky lg:top-4">
            <div className="rounded-2xl border border-border bg-surface overflow-hidden divide-y divide-border/60">
            {confirmedShown && allocation && allocation.state === "ok" ? (
              <div className="p-4 space-y-2">
                <div className="text-[11px] uppercase tracking-wider font-semibold text-muted-foreground">Your order</div>
                <div className="flex items-baseline justify-between">
                  <span className="text-[13px] text-muted-foreground">Items confirmed</span>
                  <span className="text-[15px] font-semibold tabular-nums text-foreground">{allocation.allocation.allocatedQty}</span>
                </div>
                {allocation.allocation.allocatedQty !== allocation.allocation.requestedQty && (
                  <div className="flex items-baseline justify-between">
                    <span className="text-[12px] text-muted-foreground">You requested</span>
                    <span className="text-[12px] tabular-nums text-muted-foreground">{allocation.allocation.requestedQty}</span>
                  </div>
                )}
                <div className="flex items-baseline justify-between">
                  <span className="text-[13px] text-muted-foreground">Order total</span>
                  <span className="text-[18px] font-bold tabular-nums text-foreground">{fmtMoney(Number(allocation.allocation.sumAll ?? 0) || 0, allocation.allocation.currency ?? currency)}</span>
                </div>
                {sheet.pricing && <div className="text-[10px] text-muted-foreground text-right -mt-1">{vatLabel(sheet.pricing)}</div>}
                {orderMkId && (
                  <Link href={`/portal/orders/${encodeURIComponent(orderMkId)}`} className="inline-flex items-center gap-1 text-[12px] font-medium text-emerald-700 dark:text-emerald-300 hover:underline pt-1">
                    View order <ExternalLink className="w-3 h-3" />
                  </Link>
                )}
              </div>
            ) : (
              <OrderSummaryPanel campaign={sheet} quantities={quantities} currency={currency} confirmed={confirmedTotals} bare />
            )}
            {campaign.effective.minOrderAmount && !locked && (
              <p className="text-[11px] text-muted-foreground px-4 -mt-2 pb-2">
                Minimum order value: <span className="font-medium text-foreground">{fmtMoney(campaign.effective.minOrderAmount, currency)}</span>
              </p>
            )}
            {conflict ? (
              <div className="p-3 text-[12px] text-amber-900 dark:text-amber-200 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                {conflict.status === "draft" ? "Choose first which version of this preorder you want to keep." : "This preorder was already submitted. What you entered here was not sent."}
              </div>
            ) : unconfirmed ? (
              <div className="p-3 space-y-2" role="alert">
                <p className="text-[13px] font-medium text-amber-900 dark:text-amber-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" /> We don&rsquo;t know yet whether your preorder arrived
                </p>
                <p className="text-[12px] text-muted-foreground">
                  The connection was lost while you were submitting. Everything you entered is kept here. Try again: your preorder will not be submitted twice.
                </p>
                <Button className="w-full" onClick={settleSubmit} disabled={busy !== null}>
                  {busy === "submit" ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />} Try again
                </Button>
                <p className="text-[11px] text-muted-foreground text-center">
                  Still not working? <button type="button" className="underline" onClick={reload}>Reload the page</button>
                </p>
                {errorNote}
              </div>
            ) : locked ? (
              <div className="p-3 space-y-2">
                <div className="text-[12px] text-muted-foreground flex items-start gap-2">
                  <Lock className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                  {submitted ? "This preorder is submitted and locked." : "This campaign is closed."}
                </div>
                {submitted && submission?.unlockRequest ? (
                  <div className="rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200/60 dark:border-amber-800/50 px-2.5 py-2 text-[12px]">
                    <div className="font-medium text-amber-700 dark:text-amber-300 flex items-center gap-1">
                      <LockOpen className="w-3 h-3" /> Change request sent
                    </div>
                    {submission.unlockRequest.note && (
                      <p className="text-muted-foreground mt-1 whitespace-pre-line">{submission.unlockRequest.note}</p>
                    )}
                    <p className="text-[10px] text-muted-foreground mt-1">Awaiting admin approval.</p>
                    <button
                      onClick={() => { setRequestNote(submission.unlockRequest?.note ?? ""); setRequestOpen(true); }}
                      className="text-[11px] text-amber-700 dark:text-amber-300 underline mt-1"
                    >
                      Update request
                    </button>
                  </div>
                ) : submitted ? (
                  <Button variant="outline" size="sm" className="w-full" onClick={() => { setRequestNote(""); setRequestOpen(true); }}>
                    <LockOpen className="w-3.5 h-3.5" /> Request changes
                  </Button>
                ) : null}
                {flash && <p className="text-[12px] text-lime-600 dark:text-lime-400 text-center pt-1">{flash}</p>}
                {errorNote}
              </div>
            ) : (
              <div className="p-3 space-y-2">
                <Button className="w-full" onClick={() => setReviewOpen(true)} disabled={busy !== null || vatMissing || unpricedFilled.length > 0}>
                  <Eye className="w-4 h-4" /> Preview &amp; submit
                </Button>
                {vatMissing && (
                  <p className="text-[11px] text-amber-700 dark:text-amber-300 text-center">
                    Submitting is disabled until the VAT rate for your country is configured.
                  </p>
                )}
                <p className="text-[11px] text-muted-foreground text-center pt-0.5 inline-flex w-full items-center justify-center gap-1.5">
                  {autoState === "saving" ? (
                    <><Loader2 className="w-3 h-3 animate-spin" /> Saving draft…</>
                  ) : autoState === "pending" ? (
                    <><span className="size-1.5 rounded-full bg-amber-500" /> Unsaved changes</>
                  ) : autoState === "error" ? (
                    <span className="text-destructive inline-flex items-center gap-1"><AlertTriangle className="w-3 h-3" /> Autosave failed — <button type="button" className="underline" onClick={() => save("save")}>retry</button></span>
                  ) : savedAt || status === "draft" ? (
                    <><Check className="w-3 h-3 text-lime-600" /> Draft saved{savedAt ? ` ${savedAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""} · saves automatically</>
                  ) : (
                    "Changes save automatically. Once submitted, your preorder is locked."
                  )}
                </p>
                {flash && <p className="text-[12px] text-lime-600 dark:text-lime-400 text-center pt-1">{flash}</p>}
                {errorNote}
              </div>
            )}

            {/* The only two things the customer fills in besides quantities. */}
            {!locked && (
              <div className="p-3 space-y-2.5">
                <div className="text-[11px] uppercase tracking-wider font-semibold text-muted-foreground">Delivery &amp; note</div>
                <div>
                  <label className="text-[11px] font-medium text-muted-foreground">Requested delivery <span className="font-normal">(optional)</span></label>
                  <DeliveryDateInput
                    value={terms.deliveryDate}
                    onChange={(iso) => setTerms((t) => ({ ...t, deliveryDate: iso }))}
                    className="mt-1 h-8 text-[12px]"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-medium text-muted-foreground">Comment <span className="font-normal">(optional)</span></label>
                  <textarea
                    value={terms.comment ?? ""}
                    onChange={(e) => setTerms((t) => ({ ...t, comment: e.target.value }))}
                    rows={2}
                    className="mt-1 w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-[12px] focus:border-ring focus:outline-none"
                    placeholder="Anything we should know…"
                  />
                </div>
              </div>
            )}

            {!locked && campaign.effective.note && (
              <div className="px-3 py-2.5 text-[12px] text-foreground flex items-start gap-2 bg-muted/20">
                <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Your terms</div>
                  <p className="whitespace-pre-line mt-0.5">{campaign.effective.note}</p>
                </div>
              </div>
            )}

            {locked && (terms.deliveryDate || terms.comment) && (
              <div className="p-3 space-y-1.5">
                <div className="text-[11px] uppercase tracking-wider font-semibold text-muted-foreground">Delivery &amp; note</div>
                {terms.deliveryDate && <ViewRow label="Requested delivery" value={fmtDate(terms.deliveryDate)} />}
                {terms.comment && <ViewRow label="Comment" value={terms.comment} />}
              </div>
            )}
            </div>
          </aside>
        </div>
      </div>

      <PreorderReviewModal
        open={reviewOpen}
        onClose={() => setReviewOpen(false)}
        campaign={campaign}
        quantities={quantities}
        terms={terms}
        submitting={busy === "submit"}
        onSubmit={async () => {
          await save("submit");
          setReviewOpen(false);
        }}
      />

      <GuidedTour
        steps={tour}
        open={tourOpen}
        onClose={closeTour}
        onStep={(i) => {
          setTourIndex(i);
          const m = tour[i]?.mode;
          if (m) setMode(m);
        }}
      />

      <Dialog open={requestOpen} onOpenChange={(o) => !requestBusy && setRequestOpen(o)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <LockOpen className="w-4 h-4 text-lime-600" /> Request changes
            </DialogTitle>
          </DialogHeader>
          <p className="text-[12px] text-muted-foreground -mt-1">
            Tell us what you&rsquo;d like to change. An admin will review and unlock your
            preorder if approved.
          </p>
          <textarea
            autoFocus
            value={requestNote}
            onChange={(e) => setRequestNote(e.target.value)}
            rows={4}
            placeholder="e.g. I need to add 2 more boards and change one size…"
            className="w-full rounded-md border border-border bg-background px-3 py-2 text-[12px] focus:border-ring focus:outline-none"
          />
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setRequestOpen(false)} disabled={requestBusy}>
              Cancel
            </Button>
            <Button size="sm" onClick={submitUnlockRequest} disabled={requestBusy}>
              {requestBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
              Send request
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// The customer-facing registration state. Deliberately free of any Metakocka
// terminology: "registered with our order system" is all they need to know.
function RegistrationBanner({
  registration,
  published,
  busy,
  onRetry,
}: {
  registration: PortalSubmission["registration"];
  published: boolean;
  busy: boolean;
  onRetry: () => void;
}) {
  if (published) return null;
  if (registration.state === "pending") {
    return (
      <div className="bg-sky-50/70 dark:bg-sky-950/30 px-4 py-2.5 text-[13px] text-sky-800 dark:text-sky-200 flex items-center gap-2">
        <Loader2 className="w-4 h-4 shrink-0 animate-spin" />
        Registering your preorder with our order system…
      </div>
    );
  }
  if (registration.state === "failed") {
    return (
      <div className="bg-amber-50/80 dark:bg-amber-950/30 px-4 py-3 text-[13px] text-amber-900 dark:text-amber-200">
        <div className="flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <div className="min-w-0 flex-1">
            <p className="font-medium">Your preorder has been submitted.</p>
            <p className="text-[12px] mt-0.5 text-amber-800/80 dark:text-amber-300/80">We will review and confirm it. Once it is confirmed, you will see it here on the platform.</p>
          </div>
          {registration.canRetry && (
            <Button size="sm" variant="outline" onClick={onRetry} disabled={busy} className="shrink-0">
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />} Retry
            </Button>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="bg-muted/30 px-4 py-2.5 text-[13px] text-muted-foreground flex items-center gap-2">
      <Lock className="w-4 h-4 shrink-0" />
      This preorder is submitted and being processed. You&rsquo;ll see your confirmed order here once it is ready.
    </div>
  );
}

// "Your order": the current, confirmed order once an admin has shown it to the customer.
// Compares what was requested with what was allocated, line by line.
function YourOrderCard({
  allocation,
  currency,
  orderMkId,
  pricing,
}: {
  allocation: AllocationResult;
  currency: string;
  orderMkId: string | null;
  pricing?: PricingContext | null;
}) {
  if (allocation.state === "missing") {
    return (
      <div className="mb-5 rounded-xl border border-border bg-surface px-4 py-3 text-[13px] text-muted-foreground flex items-center gap-2">
        <Info className="w-4 h-4 shrink-0" /> Your order is being updated — check back soon.
      </div>
    );
  }
  if (allocation.state === "unavailable") {
    return (
      <div className="mb-5 rounded-xl border border-amber-300/70 bg-amber-50 dark:border-amber-800/50 dark:bg-amber-950/30 px-4 py-3 text-[13px] text-amber-900 dark:text-amber-200 flex items-center gap-2">
        <AlertTriangle className="w-4 h-4 shrink-0" /> Order details are temporarily unavailable. Please try again in a few minutes.
      </div>
    );
  }
  if (allocation.state !== "ok") return null;
  const a: AllocationView = allocation.allocation;
  const total = a.sumAll != null ? Number(a.sumAll) : null;
  const cur = a.currency ?? currency;
  const rate = pricing?.vat.rate ?? null;
  const gross = pricing?.basis === "rrp";
  // Net / VAT of a gross or net figure at the customer's rate (display only; MK owns the sums).
  const split = (v: number) => {
    if (rate == null) return null;
    const c = toCents(v);
    const parts = gross ? splitGross(c, rate) : addVat(c, rate);
    return { net: fromCents(parts.net), vat: fromCents(parts.vat), gross: fromCents(parts.gross) };
  };
  const totalSplit = total != null ? split(total) : null;
  const changed = a.lines.filter((l) => l.status !== "full").length;
  return (
    <section className="mb-4 rounded-2xl border border-border bg-surface overflow-hidden">
      <div className="px-4 py-3 flex items-center gap-3 border-b border-border/60 bg-muted/20">
        <PackageCheck className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
        <div className="min-w-0 flex-1">
          <h2 className="text-[14px] font-semibold text-foreground">Your confirmed order</h2>
          <p className="text-[11px] text-muted-foreground">
            Order {a.countCode} · <span className="font-medium text-emerald-700 dark:text-emerald-300 tabular-nums">{a.allocatedQty}</span> of{" "}
            <span className="font-medium text-foreground tabular-nums">{a.requestedQty}</span> requested items confirmed
            {changed > 0 && (
              <span className="ml-2 inline-flex items-center rounded-full bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300 px-1.5 py-px text-[10px] font-medium">
                {changed} line{changed === 1 ? "" : "s"} differ{changed === 1 ? "s" : ""} from your request
              </span>
            )}
          </p>
        </div>
        {orderMkId && (
          <Link href={`/portal/orders/${orderMkId}`} className="text-[12px] font-medium text-emerald-700 dark:text-emerald-300 inline-flex items-center gap-1 hover:underline shrink-0">
            View order <ExternalLink className="w-3.5 h-3.5" />
          </Link>
        )}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-[12px]">
          <thead>
            <tr className="text-[10px] uppercase tracking-wider font-semibold text-muted-foreground">
              <th className="text-left px-4 py-2">Product</th>
              <th className="text-right px-2 py-2 w-28 hidden md:table-cell">
                Unit price
                {rate != null && <div className="text-[9px] normal-case tracking-normal font-medium text-muted-foreground/70">{gross ? "incl." : "excl."} VAT</div>}
              </th>
              <th className="text-right px-2 py-2 w-24">Requested</th>
              <th className="text-right px-2 py-2 w-24">Confirmed</th>
              {rate != null && rate > 0 && <th className="text-right px-2 py-2 w-24 hidden md:table-cell">VAT {rate}%</th>}
              <th className="text-right px-4 py-2 w-28">Total</th>
            </tr>
          </thead>
          <tbody>
            {a.lines.map((l) => {
              const diff = l.allocatedQty - l.requestedQty;
              const same = l.status === "full";
              const tone = same
                ? "text-emerald-700 dark:text-emerald-300"
                : l.status === "removed"
                  ? "text-rose-600 dark:text-rose-400"
                  : "text-amber-700 dark:text-amber-300";
              const note =
                l.status === "removed"
                  ? "not available"
                  : l.status === "partial"
                    ? `${diff} — partly available`
                    : l.status === "added"
                      ? "added by us"
                      : l.status === "increased"
                        ? `+${diff} — more than requested`
                        : null;
              const lineSplit = l.lineTotal != null ? split(l.lineTotal) : null;
              return (
                <tr key={l.code} className={cn("border-t border-border/40", !same && "bg-amber-50/50 dark:bg-amber-950/15")}>
                  <td className="px-4 py-2">
                    <div className="font-medium text-foreground truncate max-w-[28rem]">{l.name}</div>
                    <div className="text-[10px] text-muted-foreground font-mono">
                      {l.code}
                      {note && <span className={cn("ml-2 font-sans font-medium", tone)}>{note}</span>}
                    </div>
                  </td>
                  <td className="px-2 py-2 text-right tabular-nums text-muted-foreground hidden md:table-cell">{l.unitPriceWithTax != null ? fmtMoney(l.unitPriceWithTax, cur) : "—"}</td>
                  <td className={cn("px-2 py-2 text-right tabular-nums", same ? "text-muted-foreground" : "text-muted-foreground line-through decoration-amber-500/60")}>{l.requestedQty}</td>
                  <td className={cn("px-2 py-2 text-right tabular-nums font-semibold", tone)}>{l.allocatedQty}</td>
                  {rate != null && rate > 0 && (
                    <td className="px-2 py-2 text-right tabular-nums text-muted-foreground hidden md:table-cell">{lineSplit ? fmtMoney(lineSplit.vat, cur) : "—"}</td>
                  )}
                  <td className="px-4 py-2 text-right tabular-nums font-medium">{l.lineTotal != null ? fmtMoney(l.lineTotal, cur) : "—"}</td>
                </tr>
              );
            })}
          </tbody>
          {total != null && (
            <tfoot className="border-t border-border/60 bg-muted/10">
              {totalSplit && rate != null && rate > 0 && (
                <>
                  <tr>
                    <td className="px-4 pt-2 pb-0.5 text-[11px] text-muted-foreground" colSpan={99}>
                      <div className="flex justify-end gap-6 tabular-nums">
                        <span>Net {fmtMoney(totalSplit.net, cur)}</span>
                        <span>VAT {rate}% {fmtMoney(totalSplit.vat, cur)}</span>
                      </div>
                    </td>
                  </tr>
                </>
              )}
              <tr>
                <td className="px-4 py-2 text-[12px] text-foreground font-medium" colSpan={99}>
                  <div className="flex items-baseline justify-between">
                    <span>Order total{pricing ? <span className="ml-1 text-[11px] font-normal text-muted-foreground">({vatLabel(pricing)})</span> : null}</span>
                    <span className="text-[15px] font-bold tabular-nums">{fmtMoney(total, cur)}</span>
                  </div>
                </td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </section>
  );
}

function ViewRow({ label, value, className }: { label: string; value?: string | null; className?: string }) {
  return (
    <div className={className}>
      <dt className="text-[11px] font-medium text-muted-foreground">{label}</dt>
      <dd className="text-[13px] text-foreground break-words">{value || "—"}</dd>
    </div>
  );
}

// Two versions of one preorder: the entries on this page and what the server has. Only the
// differences are listed.
function ConflictCard({
  saved,
  mine,
  campaign,
  href,
  onKeepMine,
  onUseSaved,
}: {
  saved: PortalSubmission;
  mine: { quantities: Record<string, number>; terms: PreorderTerms };
  campaign: PortalCampaign;
  href: string;
  onKeepMine: () => void;
  onUseSaved: () => void;
}) {
  const theirs = savedEntries(saved);
  const diff = compareEntries(mine, theirs);
  const products = new Map(flattenRows(campaign).map(({ row }) => [row.id, row]));
  const draft = saved.status === "draft";
  const when = (v?: string | null) => (v ? new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" }).format(new Date(v)) : "");
  const rows = [
    ...diff.rowIds.map((id) => ({
      key: id,
      label: products.get(id)?.name || saved.lines.find((l) => l.rowId === id)?.code || "Item no longer offered",
      code: products.get(id)?.code,
      here: String(mine.quantities[id] || 0),
      there: String(theirs.quantities[id] || 0),
    })),
    ...(diff.deliveryDate ? [{ key: "date", label: "Requested delivery", code: "", here: fmtDate(mine.terms.deliveryDate) || "none", there: fmtDate(theirs.terms.deliveryDate) || "none" }] : []),
    ...(diff.comment ? [{ key: "comment", label: "Comment", code: "", here: mine.terms.comment || "none", there: theirs.terms.comment || "none" }] : []),
  ];
  return (
    <section role="alert" className="mb-4 rounded-2xl border border-amber-300 dark:border-amber-800 bg-surface overflow-hidden">
      <div className="px-4 py-3 bg-amber-50/70 dark:bg-amber-950/30 flex items-start gap-2.5">
        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
        <div className="min-w-0 space-y-1">
          <h2 className="text-[13px] font-semibold text-amber-900 dark:text-amber-200">
            {draft ? "This preorder was also changed somewhere else" : "This preorder was already submitted"}
          </h2>
          <p className="text-[12px] text-muted-foreground">
            {draft
              ? "The saved version is newer than the one your entries on this page started from. Choose which one to keep."
              : "What you entered on this page is different and was not sent. To change the submitted preorder, open it and request changes. Your entries stay here until you discard them."}
          </p>
        </div>
      </div>
      <div className="max-h-80 overflow-auto">
        <table className="w-full text-[12px]">
          <thead>
            <tr className="text-[11px] text-muted-foreground border-b border-border/60">
              <th className="px-4 py-2 text-left font-medium">What differs</th>
              <th className="px-4 py-2 text-right font-medium">On this page</th>
              <th className="px-4 py-2 text-right font-medium">
                {draft ? "Saved" : "Submitted"} {when(draft ? saved.updatedAt : saved.submittedAt)}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/60">
            {rows.map((r) => (
              <tr key={r.key}>
                <td className="px-4 py-2 text-foreground">
                  {r.label} {r.code && <span className="text-[11px] text-muted-foreground font-mono">{r.code}</span>}
                </td>
                <td className="px-4 py-2 text-right tabular-nums break-words">{r.here}</td>
                <td className="px-4 py-2 text-right tabular-nums break-words">{r.there}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="px-4 py-3 border-t border-border/60 flex flex-wrap gap-2">
        {draft ? (
          <>
            <Button size="sm" onClick={onKeepMine}>Keep what is on this page</Button>
            <Button size="sm" variant="outline" onClick={onUseSaved}>Use the saved version</Button>
          </>
        ) : (
          <>
            <Button size="sm" asChild>
              <a href={href} target="_blank" rel="noopener">Open the submitted preorder <ExternalLink className="w-3.5 h-3.5" /></a>
            </Button>
            <Button size="sm" variant="outline" onClick={onUseSaved}>Discard these entries</Button>
          </>
        )}
      </div>
    </section>
  );
}

// Which of the customer's preorders in this campaign is open, and a way to jump to the
// others (only on campaigns that allow several).
function PreorderSwitcher({
  current,
  preorders,
  onPick,
}: {
  current: PortalSubmission | null;
  preorders: PortalPreorderRef[];
  onPick: (id: string) => void;
}) {
  const seq = current?.seq ?? 1;
  const isNew = !current?.id;
  if (preorders.length === 0 || (preorders.length === 1 && !isNew)) {
    return <span className="inline-flex items-center gap-1 font-medium text-foreground">Preorder {seq}</span>;
  }
  const label = (p: PortalPreorderRef) =>
    `Preorder ${p.seq} · ${p.status === "draft" ? "draft" : p.submittedAt ? `submitted ${fmtDate(p.submittedAt)}` : "submitted"}`;
  return (
    <select
      value={current?.id ?? ""}
      onChange={(e) => e.target.value && onPick(e.target.value)}
      aria-label="Your preorders in this campaign"
      className="h-5 rounded border border-border bg-background px-1 text-[11px] font-medium text-foreground"
    >
      {isNew && <option value="">Preorder {seq} · new</option>}
      {preorders.map((p) => (
        <option key={p.id} value={p.id}>{label(p)}</option>
      ))}
    </select>
  );
}
