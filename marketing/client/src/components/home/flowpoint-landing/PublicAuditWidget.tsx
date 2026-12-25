import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronDown,
  CircleAlert,
  CircleDashed,
  Clock3,
  ExternalLink,
  Globe2,
  LockKeyhole,
  ShieldCheck,
  TriangleAlert,
  X,
} from "lucide-react";
import type {
  PublicAuditCategory,
  PublicAuditCheck,
  PublicAuditQuota,
  PublicAuditReport,
} from "@shared/public-audit";
import AuditScoreGauge, { getScoreTone, scoreToneLabels } from "./AuditScoreGauge";
import "./PublicAuditWidget.css";
import "./PublicAuditReport.css";

export type { PublicAuditCheck, PublicAuditCategory, PublicAuditReport };

export type PublicAuditWidgetProps = {
  variant?: "default" | "hero";
  onSubmit: (url: string) => Promise<void>;
  isLoading: boolean;
  report: PublicAuditReport | null;
  error: string | null;
  quotaRemaining: number | null;
  quota?: PublicAuditQuota | null;
  onRecommendationClick?: () => void;
  signupHref?: string;
  onSignupClick?: (location: string) => void;
};

const REPORT_CATEGORIES = [
  { key: "seo", title: "SEO" },
  { key: "performance", title: "Performance" },
  { key: "accessibility", title: "Accessibility" },
  { key: "security", title: "Security & Trust" },
  { key: "mobile", title: "Mobile Experience" },
  { key: "conversion", title: "Conversion & UX" },
  { key: "technical", title: "Technical Health" },
  { key: "content", title: "Content Quality" },
] as const;

type CheckStatus = PublicAuditCheck["status"];
type StatusFilter = "all" | CheckStatus;

const STATUS_ORDER: CheckStatus[] = ["failed", "warning", "passed", "not_measured"];

const statusLabels: Record<CheckStatus, string> = {
  passed: "Passed",
  failed: "Failed",
  warning: "Warning",
  not_measured: "Not measured",
};

const severityLabels: Record<PublicAuditCheck["severity"], string> = {
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low",
  info: "Info",
};

const difficultyLabels = {
  easy: "Easy",
  moderate: "Moderate",
  hard: "Advanced",
} as const;

function StatusIcon({ status, size = 14 }: { status: CheckStatus; size?: number }) {
  if (status === "passed") return <Check size={size} strokeWidth={2.6} aria-hidden="true" />;
  if (status === "failed") return <X size={size} strokeWidth={2.6} aria-hidden="true" />;
  if (status === "warning") return <TriangleAlert size={size} strokeWidth={2.4} aria-hidden="true" />;
  return <CircleDashed size={size} strokeWidth={2.4} aria-hidden="true" />;
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("en", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function formatReset(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${new Intl.DateTimeFormat("en", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(date)} UTC`;
}

function formatPrice(price: number): string {
  return new Intl.NumberFormat("en", {
    style: "currency",
    currency: "EUR",
    maximumFractionDigits: 0,
  }).format(price);
}

function getCategoryStatus(category?: PublicAuditCategory) {
  if (!category || category.status === "not_measured") return "Not measured";
  if (category.status === "partial") return "Partially measured";
  return "Measured";
}

function countStatuses(checks: PublicAuditCheck[]): Record<CheckStatus, number> {
  const counts: Record<CheckStatus, number> = { passed: 0, failed: 0, warning: 0, not_measured: 0 };
  for (const check of checks) counts[check.status] += 1;
  return counts;
}

function scrollToElement(element: HTMLElement | null) {
  if (!element) return;
  const reduce =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  element.scrollIntoView({ block: "start", behavior: reduce ? "auto" : "smooth" });
}

function TrialCta({
  href,
  location,
  onClick,
  children,
  variant = "primary",
}: {
  href: string;
  location: string;
  onClick?: (location: string) => void;
  children: React.ReactNode;
  variant?: "primary" | "ghost";
}) {
  return (
    <a
      className={`fp-audit__cta fp-audit__cta--${variant}`}
      href={href}
      target="_blank"
      rel="noreferrer"
      onClick={() => onClick?.(location)}
    >
      <span>{children}</span>
      <ArrowUpRight size={16} aria-hidden="true" />
    </a>
  );
}

function QuotaMeter({ quota }: { quota: PublicAuditQuota }) {
  const limit = Math.max(1, quota.limit);
  const remaining = Math.max(0, Math.min(limit, quota.remaining));
  return (
    <div className="fp-audit__quota-meter">
      <div className="fp-audit__quota-dots" aria-hidden="true">
        {Array.from({ length: limit }, (_, index) => (
          <i key={index} className={index < remaining ? "is-left" : "is-used"} />
        ))}
      </div>
      <div>
        <strong>
          {remaining} of {limit} free audits left today
        </strong>
        <small>Resets {formatReset(quota.resetAt)}</small>
      </div>
    </div>
  );
}

function LoadingState({ sourceId }: { sourceId: string }) {
  return (
    <div className="fp-audit__loading" aria-hidden="true" data-source={sourceId}>
      <div className="fp-audit__loading-top">
        <span className="fp-audit__pulse" />
        <span>
          <strong>Checking your website</strong>
          <small>This can take a little while. Keep this page open.</small>
        </span>
      </div>
      <div className="fp-audit__skeleton-board">
        <div className="fp-audit__skeleton-gauge">
          <i className="fp-audit__skeleton-ring" />
        </div>
        <div className="fp-audit__skeleton-summary">
          <i style={{ width: "62%" }} />
          <i style={{ width: "88%" }} />
          <i style={{ width: "74%" }} />
          <span>
            <i />
            <i />
            <i />
            <i />
          </span>
        </div>
      </div>
      <div className="fp-audit__skeleton-grid">
        {Array.from({ length: 8 }, (_, index) => (
          <i key={index} />
        ))}
      </div>
    </div>
  );
}

function CheckItem({
  check,
  open,
  onToggle,
  baseId,
}: {
  check: PublicAuditCheck;
  open: boolean;
  onToggle: () => void;
  baseId: string;
}) {
  const panelId = `${baseId}-panel`;
  return (
    <li className={`fp-check fp-check--${check.status}${open ? " is-open" : ""}`}>
      <h6 className="fp-check__heading">
        <button
          type="button"
          className="fp-check__toggle"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={onToggle}
        >
          <span className={`fp-status-icon fp-status-icon--${check.status}`}>
            <StatusIcon status={check.status} />
          </span>
          <span className="fp-check__title">{check.title}</span>
          <span className={`fp-status-badge fp-status-badge--${check.status}`}>{statusLabels[check.status]}</span>
          <ChevronDown className="fp-check__chevron" size={16} aria-hidden="true" />
        </button>
      </h6>
      <div className="fp-check__panel" id={panelId} role="region" aria-label={check.title} hidden={!open}>
        {check.evidence && (
          <div className="fp-check__block fp-check__block--evidence">
            <b>Evidence</b>
            <p>{check.evidence}</p>
          </div>
        )}
        <div className="fp-check__block">
          <b>What this checks</b>
          <p>{check.explanation}</p>
        </div>
        {check.impact && (
          <div className="fp-check__block">
            <b>Why it matters</b>
            <p>{check.impact}</p>
          </div>
        )}
        {check.recommendation && (
          <div className="fp-check__block fp-check__block--next">
            <b>Suggested next step</b>
            <p>{check.recommendation}</p>
          </div>
        )}
        <div className="fp-check__meta">
          <span>Severity: {severityLabels[check.severity] ?? check.severity}</span>
          {check.difficulty && <span>Effort: {difficultyLabels[check.difficulty]}</span>}
          <span>Priority: {check.priority}</span>
        </div>
      </div>
    </li>
  );
}

function AuditReportView({
  report,
  headingRef,
  signupHref,
  onSignupClick,
  onRecommendationClick,
}: {
  report: PublicAuditReport;
  headingRef: React.RefObject<HTMLHeadingElement>;
  signupHref?: string;
  onSignupClick?: (location: string) => void;
  onRecommendationClick?: () => void;
}) {
  const uid = useId().replace(/:/g, "");
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [openChecks, setOpenChecks] = useState<Record<string, boolean>>({});

  const categories = useMemo(
    () =>
      REPORT_CATEGORIES.map((item) => ({
        key: item.key,
        title: item.title,
        category: report.categories.find((candidate) => candidate.key === item.key),
      })),
    [report],
  );
  const allChecks = useMemo(() => report.categories.flatMap((category) => category.checks), [report]);
  const totals = useMemo(() => countStatuses(allChecks), [allChecks]);
  const notMeasuredByCategory = useMemo(
    () =>
      report.categories
        .map((category) => ({
          title: category.title,
          checks: category.checks.filter((check) => check.status === "not_measured"),
        }))
        .filter((entry) => entry.checks.length > 0),
    [report],
  );

  useEffect(() => {
    const initial: Record<string, boolean> = {};
    for (const category of report.categories) {
      initial[category.key] = category.checks.some((check) => check.status === "failed" || check.status === "warning");
    }
    setOpenGroups(initial);
    setOpenChecks({});
    setFilter("all");
  }, [report]);

  const score = report.overallScore;
  const tone = getScoreTone(score);
  const scoreLabel = score === null ? "Overall score not available" : `Overall score ${score} out of 100, ${scoreToneLabels[tone]}`;
  const coveragePct = report.coverage.totalChecks
    ? Math.round((report.coverage.measuredChecks / report.coverage.totalChecks) * 100)
    : 0;
  const findings = totals.failed + totals.warning;
  const recommendedPlanDetails =
    report.recommendation.status === "recommended"
      ? report.recommendation.comparisonPlans.find((option) => option.plan === report.recommendation.plan)
      : undefined;
  const detailsId = `${uid}-details`;
  const actionsId = `${uid}-actions`;

  function visibleChecks(category?: PublicAuditCategory) {
    if (!category) return [];
    return filter === "all" ? category.checks : category.checks.filter((check) => check.status === filter);
  }

  function chooseFilter(next: StatusFilter) {
    setFilter(next);
    if (next !== "all") {
      setOpenGroups(Object.fromEntries(REPORT_CATEGORIES.map((item) => [item.key, true])));
    }
  }

  function setAll(open: boolean) {
    setOpenGroups(Object.fromEntries(REPORT_CATEGORIES.map((item) => [item.key, open])));
    setOpenChecks(open ? Object.fromEntries(allChecks.map((check) => [check.id, true])) : {});
  }

  function jumpToCategory(key: string) {
    setOpenGroups((current) => ({ ...current, [key]: true }));
    requestAnimationFrame(() => {
      const target = document.getElementById(`${uid}-group-${key}`);
      scrollToElement(target);
      target?.querySelector<HTMLButtonElement>(".fp-group__toggle")?.focus({ preventScroll: true });
    });
  }

  const filterOptions: { value: StatusFilter; label: string; count: number }[] = [
    { value: "all", label: "All checks", count: allChecks.length },
    ...STATUS_ORDER.map((status) => ({ value: status as StatusFilter, label: statusLabels[status], count: totals[status] })),
  ];

  return (
    <div className="fp-report">
      <a className="fp-audit__skip" href={`#${detailsId}`}>
        Skip to detailed checks
      </a>

      <header className="fp-report__hero">
        <div className="fp-report__score-card">
          <AuditScoreGauge score={score} label={scoreLabel} />
          <div className="fp-report__score-copy">
            <span className="fp-audit__eyebrow fp-report__kicker">AUDIT REPORT</span>
            <h3 tabIndex={-1} ref={headingRef} className="fp-report__title">
              <span className="fp-report__title-label">Report for</span>
              <span className="fp-report__url">{report.finalUrl || report.url}</span>
            </h3>
            <p className="fp-report__checked">Checked {formatDate(report.checkedAt)}</p>
            <p className={`fp-report__verdict fp-tone--${tone}`}>
              <span className="fp-report__verdict-dot" aria-hidden="true" />
              {scoreToneLabels[tone]}
            </p>
            {signupHref && (
              <div className="fp-report__cta-row">
                <TrialCta href={signupHref} location="public_audit_report_score" onClick={onSignupClick}>
                  Start my 14-day trial
                </TrialCta>
                <a className="fp-audit__textlink" href={`#${detailsId}`}>
                  Review the details <ArrowRight size={14} aria-hidden="true" />
                </a>
              </div>
            )}
          </div>
        </div>

        <div className="fp-report__summary-card">
          <div className="fp-section-label">
            <h4>Website health</h4>
            <span>
              {report.coverage.scoredCategories} of {report.coverage.totalCategories} areas scored
            </span>
          </div>
          <p className="fp-report__lede">
            {report.coverage.measuredChecks} of {report.coverage.totalChecks} checks measured
            {findings > 0
              ? ` — ${findings} ${findings === 1 ? "item deserves" : "items deserve"} a closer look.`
              : " — no issue found on the measured checks."}
          </p>
          <ul className="fp-report__stats" aria-label="Checks by result">
            {STATUS_ORDER.map((status) => (
              <li key={status} className={`fp-stat fp-stat--${status}`}>
                <span className={`fp-status-icon fp-status-icon--${status}`}>
                  <StatusIcon status={status} />
                </span>
                <strong>{totals[status]}</strong>
                <span>{statusLabels[status]}</span>
              </li>
            ))}
          </ul>
          <div className="fp-coverage">
            <div className="fp-coverage__head">
              <b>Coverage</b>
              <span>
                {report.coverage.measuredChecks} / {report.coverage.totalChecks} measured
              </span>
            </div>
            <div className="fp-coverage__bar" aria-hidden="true">
              <i style={{ width: `${coveragePct}%` }} />
            </div>
            <p>
              Only measured checks count toward the score. Checks without enough evidence are shown as Not measured
              rather than guessed.
            </p>
            {notMeasuredByCategory.length > 0 && (
              <details className="fp-coverage__details">
                <summary>What was not measured</summary>
                <ul>
                  {notMeasuredByCategory.map((entry) => (
                    <li key={entry.title}>
                      <b>{entry.title}</b>
                      <span>{entry.checks.map((check) => check.title).join(", ")}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        </div>
      </header>

      <section className="fp-report__section" aria-labelledby={`${uid}-cats`}>
        <div className="fp-section-label">
          <h4 id={`${uid}-cats`}>Eight areas at a glance</h4>
          <span>Select an area to open its checks</span>
        </div>
        <div className="fp-audit__category-list">
          {categories.map(({ key, title, category }) => {
            const counts = countStatuses(category?.checks ?? []);
            const catScore = category?.status === "not_measured" ? null : category?.score ?? null;
            const catTone = getScoreTone(catScore);
            const cov = category?.coverage ?? { measuredChecks: 0, totalChecks: 0 };
            return (
              <article className={`fp-cat fp-tone--${catTone}`} key={key}>
                <div className="fp-cat__head">
                  <h5>{category?.title || title}</h5>
                  <span className={`fp-cat__measure fp-cat__measure--${category?.status ?? "not_measured"}`}>
                    {getCategoryStatus(category)}
                  </span>
                </div>
                <div className="fp-cat__score">
                  <strong aria-label={catScore === null ? "Not measured" : `${catScore} out of 100`}>
                    {catScore === null ? "—" : catScore}
                    {catScore !== null && <small>/ 100</small>}
                  </strong>
                  <span className="fp-cat__bar" aria-hidden="true">
                    <i style={{ width: `${catScore ?? 0}%` }} />
                  </span>
                </div>
                <p className="fp-cat__summary">
                  {category?.summary || "This area was not measured in this audit."}
                </p>
                <div className="fp-cat__foot">
                  <span className="fp-cat__coverage">
                    {cov.measuredChecks} of {cov.totalChecks} checks measured
                  </span>
                  <span className="fp-cat__dots" aria-hidden="true">
                    {(category?.checks ?? []).map((check) => (
                      <i key={check.id} className={`is-${check.status}`} />
                    ))}
                  </span>
                  <ul className="fp-cat__counts" aria-label={`${category?.title || title} results`}>
                    {STATUS_ORDER.filter((status) => counts[status] > 0).map((status) => (
                      <li key={status} className={`fp-count fp-count--${status}`}>
                        <StatusIcon status={status} size={12} />
                        <span>
                          {counts[status]} {statusLabels[status]}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
                {category && category.checks.length > 0 && (
                  <button
                    type="button"
                    className="fp-cat__open"
                    aria-controls={`${uid}-group-${key}`}
                    onClick={() => jumpToCategory(key)}
                  >
                    View {category.checks.length} checks <ArrowRight size={14} aria-hidden="true" />
                  </button>
                )}
              </article>
            );
          })}
        </div>
      </section>

      <section className="fp-report__section" id={detailsId} tabIndex={-1} aria-labelledby={`${uid}-details-title`}>
        <div className="fp-section-label">
          <h4 id={`${uid}-details-title`}>Detailed checks</h4>
          <span className="fp-toolbar__bulk">
            <button type="button" onClick={() => setAll(true)}>Expand all</button>
            <button type="button" onClick={() => setAll(false)}>Collapse all</button>
          </span>
        </div>
        <div className="fp-filters" role="group" aria-label="Filter checks by result">
          {filterOptions.map((option) => (
            <button
              type="button"
              key={option.value}
              className={`fp-filter fp-filter--${option.value}`}
              aria-pressed={filter === option.value}
              onClick={() => chooseFilter(option.value)}
            >
              {option.value !== "all" && <StatusIcon status={option.value} size={13} />}
              <span>{option.label}</span>
              <b>{option.count}</b>
            </button>
          ))}
        </div>

        <div className="fp-groups">
          {categories.map(({ key, title, category }) => {
            const checks = visibleChecks(category);
            if (filter !== "all" && checks.length === 0) return null;
            const groupOpen = !!openGroups[key];
            const counts = countStatuses(category?.checks ?? []);
            const groupId = `${uid}-group-${key}`;
            const bodyId = `${groupId}-body`;
            const catScore = category?.status === "not_measured" ? null : category?.score ?? null;
            return (
              <section className={`fp-group${groupOpen ? " is-open" : ""}`} id={groupId} key={key} tabIndex={-1}>
                <h5 className="fp-group__heading">
                  <button
                    type="button"
                    className="fp-group__toggle"
                    aria-expanded={groupOpen}
                    aria-controls={bodyId}
                    onClick={() => setOpenGroups((current) => ({ ...current, [key]: !current[key] }))}
                  >
                    <span className="fp-group__name">{category?.title || title}</span>
                    <span className="fp-group__score">{catScore === null ? "Not measured" : `${catScore} / 100`}</span>
                    <span className="fp-group__counts" aria-hidden="true">
                      {STATUS_ORDER.filter((status) => counts[status] > 0).map((status) => (
                        <span key={status} className={`fp-status-icon fp-status-icon--${status}`}>
                          <StatusIcon status={status} size={11} />
                          <em>{counts[status]}</em>
                        </span>
                      ))}
                    </span>
                    <ChevronDown className="fp-check__chevron" size={18} aria-hidden="true" />
                  </button>
                </h5>
                <div className="fp-group__body" id={bodyId} hidden={!groupOpen}>
                  {category?.summary && <p className="fp-group__summary">{category.summary}</p>}
                  {checks.length ? (
                    <ul className="fp-checks">
                      {checks.map((check) => (
                        <CheckItem
                          key={check.id}
                          check={check}
                          baseId={`${groupId}-${check.id}`}
                          open={!!openChecks[check.id]}
                          onToggle={() => setOpenChecks((current) => ({ ...current, [check.id]: !current[check.id] }))}
                        />
                      ))}
                    </ul>
                  ) : (
                    <p className="fp-audit__not-measured">
                      {category?.status === "not_measured" || !category
                        ? "This area was not measured in this audit."
                        : "No individual checks were returned for this area."}
                    </p>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      </section>

      {report.actionPlan.length > 0 && (
        <section className="fp-report__section fp-actions" id={actionsId} aria-labelledby={`${uid}-actions-title`}>
          <div className="fp-section-label">
            <h4 id={`${uid}-actions-title`}>Suggested priorities</h4>
            <span>Based on this audit</span>
          </div>
          <ol className="fp-actions__list">
            {report.actionPlan.map((action, index) => (
              <li key={`${action.title}-${index}`} className={`fp-action fp-action--${action.severity}`}>
                <span className="fp-action__index">{String(index + 1).padStart(2, "0")}</span>
                <div className="fp-action__body">
                  <div className="fp-action__top">
                    <h5>{action.title}</h5>
                    <span className="fp-chip">{action.category}</span>
                    <span className={`fp-chip fp-chip--sev-${action.severity}`}>
                      Severity: {severityLabels[action.severity] ?? action.severity}
                    </span>
                    {action.difficulty && <span className="fp-chip">{difficultyLabels[action.difficulty]} effort</span>}
                  </div>
                  <p>{action.explanation}</p>
                  {action.evidence && <p className="fp-action__detected"><b>Detected:</b> {action.evidence}</p>}
                  <p className="fp-action__next">
                    <b>Next step:</b> {action.reason}
                  </p>
                  <p className="fp-action__impact">Impact: {action.impact}</p>
                </div>
              </li>
            ))}
          </ol>
          {signupHref && (
            <div className="fp-inline-cta">
              <p>
                Want to keep track of these points over time? FlowPoint brings website health and growth tools into
                one workspace.
              </p>
              <TrialCta href={signupHref} location="public_audit_report_actions" onClick={onSignupClick}>
                Start my 14-day trial
              </TrialCta>
            </div>
          )}
        </section>
      )}

      <aside className="fp-audit__recommendation fp-plan" translate="yes">
        <div className="fp-audit__recommendation-copy">
          <span className="fp-audit__eyebrow">
            {report.recommendation.status === "recommended" ? "PLAN MATCH" : "PLAN COMPARISON"}
          </span>
          <h4>
            {report.recommendation.status === "recommended" && report.recommendation.plan
              ? `Recommended for your website: ${report.recommendation.plan}`
              : "Compare FlowPoint plans"}
          </h4>
          {report.recommendation.status === "recommended" && report.recommendation.priceEur !== null ? (
            <>
              <p className="fp-audit__recommendation-price">{formatPrice(report.recommendation.priceEur)} / month</p>
              {recommendedPlanDetails && (
                <small className="fp-audit__recommendation-limits">
                  {recommendedPlanDetails.monthlyLimits.audits} audits · {recommendedPlanDetails.monthlyLimits.monitors}{" "}
                  monitors · {recommendedPlanDetails.monthlyLimits.pdfReports} PDF reports / month
                </small>
              )}
              <ul className="fp-audit__recommendation-reasons">
                {report.recommendation.reasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
              <div className="fp-audit__recommendation-features">
                <strong>Relevant FlowPoint features</strong>
                <ul>
                  {report.recommendation.features.map((feature) => (
                    <li key={feature}>{feature}</li>
                  ))}
                </ul>
              </div>
            </>
          ) : (
            <>
              <p>{report.recommendation.reasons[0]}</p>
              <div className="fp-audit__plan-comparison">
                {report.recommendation.comparisonPlans.map((option) => (
                  <div key={option.plan}>
                    <strong>{option.plan}</strong>
                    <span>{formatPrice(option.priceEur)} / month</span>
                    <small>
                      {option.monthlyLimits.audits} audits · {option.monthlyLimits.monitors} monitors ·{" "}
                      {option.monthlyLimits.pdfReports} PDF reports / month
                    </small>
                    <ul>
                      {option.features.map((feature) => (
                        <li key={feature}>{feature}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
        <div className="fp-audit__plan-links">
          {signupHref && (
            <TrialCta href={signupHref} location="public_audit_report_bottom" onClick={onSignupClick}>
              Start my 14-day trial
            </TrialCta>
          )}
          <a
            className="fp-audit__plan-link-secondary"
            href={report.recommendation.href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={onRecommendationClick}
          >
            {report.recommendation.status === "recommended" ? "View recommended plan" : "Compare plans"}
            <ExternalLink size={15} aria-hidden="true" />
          </a>
        </div>
      </aside>

      <footer className="fp-report__foot">
        <p className="fp-audit__report-foot">
          <ShieldCheck size={14} aria-hidden="true" /> This report reflects the checks available at the time shown.
          PageSpeed Insights was not queried; Core Web Vitals are marked Not measured.
        </p>
      </footer>
    </div>
  );
}

export default function PublicAuditWidget({
  variant = "default",
  onSubmit,
  isLoading,
  report,
  error,
  quotaRemaining,
  quota = null,
  onRecommendationClick,
  signupHref,
  onSignupClick,
}: PublicAuditWidgetProps) {
  const inputId = useId();
  const errorId = useId();
  const privacyId = useId();
  const [url, setUrl] = useState("");
  const [urlError, setUrlError] = useState("");
  const exhausted = quotaRemaining !== null && quotaRemaining <= 0;
  const active = isLoading || !!report;
  const sectionRef = useRef<HTMLElement>(null);
  const reportHeadingRef = useRef<HTMLHeadingElement>(null);
  const loadingRef = useRef<HTMLDivElement>(null);

  // Keep the viewer oriented when the section switches to its wide layout.
  useEffect(() => {
    if (!active) return;
    const section = sectionRef.current;
    if (section) {
      const top = section.getBoundingClientRect().top;
      if (top < 0 || top > window.innerHeight * 0.5) scrollToElement(section);
    }
  }, [isLoading, report, active]);

  useEffect(() => {
    if (!isLoading && report) reportHeadingRef.current?.focus({ preventScroll: true });
  }, [isLoading, report]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isLoading || exhausted) return;
    const trimmed = url.trim();
    if (!trimmed) return;
    let normalized: string;
    try {
      const candidate = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
      const parsed = new URL(candidate);
      if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname.includes(".")) {
        throw new Error("Enter a complete public website address.");
      }
      normalized = parsed.toString();
      if (normalized.length > 2048) {
        throw new Error("That website address is too long.");
      }
    } catch (validationError) {
      setUrlError(validationError instanceof Error ? validationError.message : "Enter a valid website address.");
      return;
    }
    setUrlError("");
    try {
      await onSubmit(normalized);
    } catch (submitError) {
      setUrlError(submitError instanceof Error ? submitError.message : "The audit could not be completed. Please try again.");
    }
  }

  const liveMessage = isLoading
    ? "Checking your website. This can take a little while."
    : report
      ? `Audit complete. ${
          report.overallScore === null ? "No overall score." : `Overall score ${report.overallScore} out of 100.`
        } ${report.coverage.measuredChecks} of ${report.coverage.totalChecks} checks measured.`
      : "";

  return (
    <section
      id="public-audit"
      ref={sectionRef}
      className={`fp-audit${variant === "hero" ? " fp-audit--hero" : ""}${active ? " fp-audit--active" : ""}`}
      aria-label={variant === "hero" ? "Free website audit" : undefined}
      aria-labelledby={variant === "default" ? "fp-audit-title" : undefined}
      aria-busy={isLoading}
    >
      <div className="fp-audit__sr" role="status" aria-live="polite" aria-atomic="true">
        {liveMessage}
      </div>
      <div className="fp-audit__intro">
        <span className="fp-audit__eyebrow"><span /> FREE WEBSITE CHECK</span>
        <h2 id="fp-audit-title">A clearer picture of your website.</h2>
        <p>Run a quick public audit and see what is working, what needs a closer look, and what has not been measured.</p>
        <div className="fp-audit__trust">
          <span><LockKeyhole size={14} /> No account needed</span>
          <span><ShieldCheck size={14} /> URL, cookie &amp; IP-based quota</span>
          <span><Clock3 size={14} /> Results in one report</span>
        </div>
      </div>

      <div className="fp-audit__panel">
        <form className="fp-audit__form" onSubmit={handleSubmit}>
          <div className="fp-audit__form-main">
            <label htmlFor={inputId}>Website address</label>
            <div className="fp-audit__input-row">
              <div className="fp-audit__input-wrap">
                <Globe2 aria-hidden="true" size={17} />
                <input
                  id={inputId}
                  type="text"
                  inputMode="url"
                  autoComplete="url"
                  maxLength={2048}
                  placeholder="yourbusiness.com"
                  value={url}
                  onChange={(event) => {
                    setUrl(event.target.value);
                    setUrlError("");
                  }}
                  aria-describedby={`${privacyId}${error || urlError ? ` ${errorId}` : ""}`}
                  required
                />
              </div>
              <button type="submit" disabled={isLoading || exhausted || !url.trim()}>
                {isLoading ? "Checking…" : exhausted ? "Quota reached" : "Run free audit"}
                {!isLoading && !exhausted && <ArrowRight size={16} aria-hidden="true" />}
              </button>
            </div>
            <p className="fp-audit__form-note">We check this public page and a small sample of same-site files and links. Query strings are ignored.</p>
          </div>
          <div className="fp-audit__form-aside">
            <p className="fp-audit__form-note fp-audit__privacy-note" id={privacyId}>
              Your page URL is used for the check but is not saved in quota records. A signed visitor cookie lasts 48 hours. We store a protected key based on your IP, not your raw IP. Quota records expire at 00:00 UTC two days after the quota date. Pilot limits are 3 audits per visitor, 5 per shared public IP and 10 total per UTC day. People sharing an IP share its 5-audit limit.
            </p>
            {exhausted ? (
              <p className="fp-audit__quota is-exhausted" aria-live="polite">
                You&apos;ve used your 3 free audits for this UTC day. Need more analyses?{" "}
                <a href="/pricing">Explore FlowPoint plans.</a>
              </p>
            ) : (
              <p className="fp-audit__quota" aria-live="polite">
                {quotaRemaining !== null && quotaRemaining < 3
                  ? `${quotaRemaining} free ${quotaRemaining === 1 ? "audit" : "audits"} remaining this UTC day · No signup required · No credit card`
                  : "3 free audits per visitor per UTC day · No signup required · No credit card"}
              </p>
            )}
            {active && quota && <QuotaMeter quota={quota} />}
          </div>
          {(error || urlError) && (
            <div className="fp-audit__message fp-audit__message--error" id={errorId} role="alert">
              <CircleAlert size={17} aria-hidden="true" />
              <span>{urlError || error}</span>
            </div>
          )}
        </form>

        {isLoading && <div ref={loadingRef}><LoadingState sourceId={inputId} /></div>}

        {!isLoading && report && (
          <AuditReportView
            report={report}
            headingRef={reportHeadingRef}
            signupHref={signupHref}
            onSignupClick={onSignupClick}
            onRecommendationClick={onRecommendationClick}
          />
        )}
      </div>
    </section>
  );
}
