<script lang="ts">
  import {
    personId,
    userSettings,
    resumedAt,
    recordLetterScan,
    effectiveLetterRules,
  } from "#lib/stores.ts";
  import { clearAiPageContext, setAiPageContext } from "#lib/ai-context.ts";
  import {
    getSchoolyears,
    getGrades,
    formatDate,
    getBulkGradeExtraInfo,
    formatTeacherName,
    removeHiddenGrade,
  } from "#lib/api.ts";
  import { HIDDEN_GRADE_DAYS } from "#lib/hidden-grades.ts";
  import { formatDateShort } from "#lib/format.ts";
  import { cacheGet, cacheRefresh, cacheClear } from "#lib/cache.ts";
  import {
    computeStats,
    getDistribution,
    getTrendDirection,
    getTrendLabel,
    getNumericValue,
    isPassing,
    pct,
  } from "#lib/grades/stats.ts";
  import {
    calcPredicted,
    calcRequiredGrade,
    calcPredictedAverage,
    calcMinGradeForPass,
    calcAverageForGrade,
    calcNewOverallAverage,
    calcNewOverallForGrade,
    calcMultiSubjectTarget,
  } from "#lib/grades/predictor.ts";
  import { getPeriods, filterGradesByPeriod } from "#lib/grades/periods.ts";
  import {
    parseGrade,
    gradeNumber,
    effectiveWeight,
  } from "#lib/grades/scale.ts";
  import { applyRetakeRule } from "#lib/grades/retake.ts";
  import { formatRounded, effectivePassLimit } from "#lib/grades/rounding.ts";
  import {
    bestWorstCase,
    testsNeeded,
    effortToPass,
  } from "#lib/grades/scenarios.ts";
  import { schoolAverages, compareWithSchool } from "#lib/grades/compare.ts";
  import { evaluateCompensation } from "#lib/grades/compensation.ts";
  import MinpuntenChip from "#lib/components/MinpuntenChip.svelte";
  import DropdownMenu from "#lib/components/DropdownMenu.svelte";
  import { recordQuestEvent } from "#lib/quests-store.ts";
  import {
    isSchoolexamenGrade,
    seReason,
    seWeightedAverage,
    logSeColumnDiagnostic,
    type SeConfig,
    type SeDetectionMode,
  } from "#lib/grades/se.ts";
  import {
    loadCombinations,
    saveCombinations,
    calcCombinationAverage,
    type GradeCombination,
  } from "#lib/grades/combinations.ts";
  import { checkPassFail, roundEindcijfer } from "#lib/grades/passfail.ts";
  import {
    buildSmoothPath,
    computeChartData,
    buildTrendPath,
    type ChartData,
  } from "#lib/charts.ts";
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { fly } from "svelte/transition";
  import Button from "#lib/components/Button.svelte";
  import Chip from "#lib/components/Chip.svelte";
  import IconButton from "#lib/components/IconButton.svelte";
  import Icon from "#lib/components/Icon.svelte";
  import Switch from "#lib/components/Switch.svelte";
  import PackReveal from "#lib/components/PackReveal.svelte";
  import CardAlbum from "#lib/components/CardAlbum.svelte";
  import GradeCardView from "#lib/components/GradeCardView.svelte";
  import PendingGradesBanner from "#lib/components/PendingGradesBanner.svelte";
  import {
    gradePeek,
    gradeRevealState,
    openPackIntent,
    splitGrades,
  } from "#lib/grade-reveal.ts";
  import {
    buildCards,
    type CardData,
    type OpenModeSetting,
  } from "#lib/cards.ts";
  import type { Grade, GradePeriod, Schoolyear } from "#lib/types.ts";

  type SubjectSummary = {
    name: string;
    abbr: string;
    grades: Grade[];
    avg: number;
    totalPoints: number;
    totalWeight: number;
    validGrades: { value: number; weight: number }[];
    seAvg: number;
    seCount: number;
    seTotalPoints: number;
    seTotalWeight: number;
    trend?: number;
    trendDirection?: number;
  };

  let schoolyears = $state<Schoolyear[]>([]);
  let selectedYear = $state<Schoolyear | null>(null);
  // Compacte schooljaar-kiezer (alleen op mobiel, zie header).
  let yearMenuOpen = $state(false);
  // Everything the API returned. `grades` is what the page shows: while grade
  // reveal is on, EVERY grade stays hidden until the user opens its card (see
  // #lib/grade-reveal), so averages, charts and lists never leak a hidden grade.
  // Peek mode shows everything without opening anything.
  let allGrades = $state<Grade[]>([]);
  const revealEnabled = $derived($userSettings.gradeReveal !== false);
  const gradeSplit = $derived(
    splitGrades(
      allGrades,
      revealEnabled,
      $gradeRevealState,
      $gradePeek,
      $userSettings.lettersGetCards === true,
    ),
  );
  const grades = $derived(gradeSplit.visible);
  // Per-subject summaries are built imperatively, so rebuild them whenever the
  // visible set changes: a card gets opened, or peek mode is switched on/off.
  $effect(() => {
    void grades;
    // The letter table and the retake rule change how subjects are summed.
    void letterRules;
    void $userSettings.retakeRule;
    untrack(() => {
      subjects = getSubjects();
      ensureRemainingTests();
    });
  });

  // One collectible card per grade.
  const cardMap = $derived(
    buildCards(allGrades, {
      threshold: $userSettings.insufficientThreshold ?? 5.5,
      includeLetters: $userSettings.lettersGetCards === true,
    }),
  );
  const cardList = $derived([...cardMap.values()]);
  const openedSet = $derived(new Set($gradeRevealState.opened));
  /** Cards still face-down, newest first (independent of peek mode). */
  const unopenedCards = $derived(
    revealEnabled
      ? cardList
          .filter((c) => !openedSet.has(c.id))
          .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))
      : [],
  );
  const cardIntensity = $derived(
    ($userSettings.cardIntensity ?? "vol") as "uit" | "normaal" | "vol",
  );
  const revealStyle = $derived(
    ($userSettings.revealStyle ?? "auto") as OpenModeSetting,
  );
  const revealPredict = $derived($userSettings.revealPredict === true);

  // Queue for the pack overlay, captured when it opens (null = closed).
  let revealQueue = $state<CardData[] | null>(null);
  function openPack() {
    if (unopenedCards.length === 0) return;
    revealQueue = unopenedCards.slice(0, 5);
  }
  function openPackAll() {
    if (unopenedCards.length === 0) return;
    // PackReveal sorts the queue into pack order (worst → best) itself.
    revealQueue = [...unopenedCards];
  }
  function openCards(ids: number[]) {
    const picked = ids
      .map((id) => cardMap.get(id))
      .filter((c): c is CardData => !!c);
    if (picked.length) revealQueue = picked;
  }

  // Long-press (≈500 ms, <10 px movement) on a grade row opens that grade's
  // card as a single-card pack. Tap/scroll behavior is untouched: we never
  // preventDefault, and moving >10 px (i.e. scrolling) cancels the timer.
  let longPressTimer: number | undefined;
  let longPressStart: { x: number; y: number } | null = null;
  let longPressFired = false;
  function cancelLongPress() {
    if (longPressTimer !== undefined) {
      clearTimeout(longPressTimer);
      longPressTimer = undefined;
    }
    longPressStart = null;
  }
  function openCardLongPress(e: PointerEvent, grade: Grade) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    // Interactive children (SE switch, "Verwijderen", …) keep their own taps.
    if (
      (e.target as HTMLElement).closest?.(
        "button, input, select, a, [role='switch']",
      )
    )
      return;
    cancelLongPress();
    longPressFired = false;
    longPressStart = { x: e.clientX, y: e.clientY };
    try {
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    } catch {}
    longPressTimer = window.setTimeout(() => {
      longPressTimer = undefined;
      longPressFired = true;
      const card = cardMap.get(grade.CijferId);
      if (card) revealQueue = [card];
      try {
        navigator.vibrate?.(15);
      } catch {}
    }, 500);
  }
  function longPressMove(e: PointerEvent) {
    if (longPressTimer === undefined || !longPressStart) return;
    if (
      Math.hypot(
        e.clientX - longPressStart.x,
        e.clientY - longPressStart.y,
      ) > 10
    )
      cancelLongPress();
  }
  function longPressEnd() {
    cancelLongPress();
  }
  function longPressContextMenu(e: Event) {
    if (longPressFired || longPressTimer !== undefined) e.preventDefault();
  }
  onDestroy(cancelLongPress);
  let subjects = $state<SubjectSummary[]>([]);
  let loading = $state(true);
  let selectedSubject = $state<string | null>(null);
  let errorMessage = $state<string | null>(null);

  // New tab: Analyse
  let currentTab = $state<
    "vakken" | "recent" | "tools" | "analytisch" | "kaarten"
  >("vakken");

  /**
   * Nothing rendered yet but cards are waiting: show the pack hero instead.
   * Counts only real grade columns (`KolomSoort === 1`), because the visible
   * set also carries SE/period columns that no list renders — keying off
   * `grades.length` left the Vakken tab blank next to the banner.
   */
  const visibleGrades = $derived(
    grades.filter((g) => g.Vak && g.CijferKolom?.KolomSoort === 1).length,
  );
  const showHero = $derived(
    revealEnabled &&
      !$gradePeek &&
      !loading &&
      visibleGrades === 0 &&
      unopenedCards.length > 0 &&
      (currentTab === "vakken" ||
        currentTab === "recent" ||
        currentTab === "analytisch"),
  );

  // The dashboard can ask for a pack to be opened as soon as grades are loaded.
  $effect(() => {
    if ($openPackIntent && !loading && allGrades.length > 0) {
      openPackIntent.set(false);
      untrack(openPack);
    }
  });

  // Subject Sort Filter
  let subjectSortMode = $state<
    "alfabetisch" | "nieuwste" | "hoogste" | "laagste" | "meeste" | "trend"
  >("alfabetisch");

  function getSortedSubjects() {
    let sorted = [...displaySubjects];
    switch (subjectSortMode) {
      case "alfabetisch":
        sorted.sort((a, b) => a.name.localeCompare(b.name));
        break;
      case "nieuwste":
        sorted.sort((a, b) => {
          const aDate = a.grades[0]?.DatumIngevoerd ?? "";
          const bDate = b.grades[0]?.DatumIngevoerd ?? "";
          return bDate.localeCompare(aDate);
        });
        break;
      case "hoogste":
        sorted.sort((a, b) => (b.avg || 0) - (a.avg || 0));
        break;
      case "laagste":
        sorted.sort((a, b) => (a.avg || 0) - (b.avg || 0));
        break;
      case "meeste":
        sorted.sort((a, b) => b.grades.length - a.grades.length);
        break;
      case "trend":
        sorted.sort(
          (a, b) => (b.trendDirection || 0) - (a.trendDirection || 0),
        );
        break;
    }
    return sorted;
  }

  // === Analytical functions (moved to #lib/grades/stats) ===

  /** The user's letter table (V/O/G, A–F ...). Unknown letters are neutral. */
  const letterRules = $derived($effectiveLetterRules);

  /**
   * Raw value from which an average counts as voldoende. Equals the threshold
   * unless the user judges the rounded number they see.
   */
  const passLimit = $derived(
    effectivePassLimit(
      $userSettings.insufficientThreshold,
      $userSettings.judgeRounded === true,
      $userSettings.gradeRounding ?? "decimals",
      $userSettings.decimalPoints,
    ),
  );

  /** Format an average with the user's decimals / rounding mode (half up). */
  function fmt(v: number): string {
    return formatRounded(
      v,
      $userSettings.gradeRounding ?? "decimals",
      $userSettings.decimalPoints,
    );
  }

  /**
   * Number a grade calculates with. Plain numbers as-is, letters only when the
   * letter table maps them to a number; otherwise NaN (kept out of every
   * average, chart and count).
   */
  function gradeValue(g: Grade): number {
    return gradeNumber(g, letterRules) ?? NaN;
  }

  /** "≈ 8" for a letter that stands in for a number, "" otherwise. */
  function approxText(g: Grade): string {
    const p = parseGrade(g.CijferStr, letterRules);
    return p.approximate && p.value !== null ? `≈ ${fmt(p.value)}` : "";
  }

  /** Colour class for one grade: letters are never red unless the table says fail. */
  function gradeTextClass(g: Grade, passClass: string): string {
    const p = parseGrade(g.CijferStr, letterRules);
    if (p.kind === "letter") {
      if (p.status === "fail") return "text-red-400";
      if (p.status === "pass") return passClass;
      if (p.value !== null) {
        return isPassing(p.value, passLimit) ? passClass : "text-red-400";
      }
      return "text-gray-400";
    }
    return isPassing(gradeValue(g), passLimit) ? passClass : "text-red-400";
  }

  /** All valid chronological grade values across all subjects */
  function getAllChronologicalValues(): {
    value: number;
    date: string;
    subject: string;
    grade: Grade;
  }[] {
    return subjects
      .flatMap((s) =>
        s.grades
          .filter(
            (g) =>
              !!g.CijferStr &&
              !!g.DatumIngevoerd &&
              g.TeltMee &&
              !isNaN(gradeValue(g)),
          )
          .map((g) => ({
            value: gradeValue(g),
            date: g.DatumIngevoerd ?? "",
            subject: s.name,
            grade: g,
          })),
      )
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  /** Best and worst performing subjects */
  const bestWorst = $derived(() => {
    const valid = subjects.filter((s) => s.avg > 0);
    if (valid.length === 0) return { best: null, worst: null };
    const sorted = [...valid].sort((a, b) => b.avg - a.avg);
    return { best: sorted[0], worst: sorted[sorted.length - 1] };
  });

  const bestSubject = $derived(bestWorst().best);
  const worstSubject = $derived(bestWorst().worst);

  /** All grade values flattened */
  const allGradeValues = $derived(() => {
    return subjects.flatMap((s) =>
      s.grades
        .filter((g) => !!g.CijferStr && g.TeltMee && !isNaN(gradeValue(g)))
        .map((g) => gradeValue(g)),
    );
  });

  /** Overall statistics */
  const overallStats = $derived(() => computeStats(allGradeValues()));

  /** Count voldoende/onvoldoende */
  const passFailCount = $derived(() => {
    const vals = allGradeValues();
    // Letters the table marks pass/fail but has no number for still count.
    const letters = subjects
      .flatMap((s) => s.grades)
      .filter((g) => g.TeltMee && g.CijferKolom?.KolomSoort === 1)
      .map((g) => parseGrade(g.CijferStr, letterRules))
      .filter((p) => p.kind === "letter" && p.value === null);
    const letterPass = letters.filter((p) => p.status === "pass").length;
    const letterFail = letters.filter((p) => p.status === "fail").length;
    return {
      passing: vals.filter((v) => v >= passLimit).length + letterPass,
      failing: vals.filter((v) => v < passLimit).length + letterFail,
      total: vals.length + letterPass + letterFail,
    };
  });

  // Analytics tab sub-tabs
  let analyticsTab = $state<"distributie" | "vergelijken" | "prestaties">(
    "distributie",
  );

  // Comparison: selected subjects
  let comparisonSubjects = $state<string[]>([]);
  function toggleComparison(name: string) {
    if (comparisonSubjects.includes(name)) {
      comparisonSubjects = comparisonSubjects.filter((n) => n !== name);
    } else {
      comparisonSubjects = [...comparisonSubjects, name];
    }
  }

  // === Scenario's: what can still happen ===
  let scenarioRemainingWeight = $state(2);
  let scenarioGrade = $state(7);
  let scenarioNextWeight = $state(1);

  const scenarioRows = $derived.by(() =>
    subjects
      .filter((s) => s.totalWeight > 0)
      .map((s) => ({
        s,
        range: bestWorstCase(s, scenarioRemainingWeight),
        needed: testsNeeded(s, passLimit, scenarioGrade, scenarioNextWeight),
      })),
  );
  const rescueRows = $derived.by(() =>
    effortToPass(
      subjects.map((s) => ({
        name: s.name,
        totalPoints: s.totalPoints,
        totalWeight: s.totalWeight,
      })),
      passLimit,
      scenarioNextWeight,
    ),
  );

  // === Compensatiepunten (schoolregels) ===
  const compensationList = $derived.by(() => {
    const excluded = new Set($userSettings.compensationExcluded ?? []);
    const included = subjects.filter((s) => !excluded.has(s.name));
    const result = evaluateCompensation(included, $userSettings.compensation);
    const rowByName = new Map(result.rows.map((r) => [r.name, r]));
    return {
      result,
      list: subjects
        .filter((s) => s.avg > 0)
        .map((s) => ({
          name: s.name,
          included: !excluded.has(s.name),
          row: rowByName.get(s.name) ?? null,
        })),
    };
  });
  function toggleCompensationSubject(name: string) {
    userSettings.update((st) => {
      const ex = new Set(st.compensationExcluded ?? []);
      if (ex.has(name)) ex.delete(name);
      else ex.add(name);
      return { ...st, compensationExcluded: [...ex] };
    });
  }

  /**
   * App average vs the school's own average column in Magister. Skipped while
   * any grade of the subject is still face-down, because the school's number
   * would include grades you have not opened yet.
   */
  function schoolCompare(subject: SubjectSummary) {
    if (gradeSplit.hidden.some((g) => g.Vak?.Omschrijving === subject.name))
      return null;
    const averages = schoolAverages(
      grades.filter((g) => g.Vak?.Omschrijving === subject.name),
    );
    return compareWithSchool(
      averages,
      subject.avg,
      $userSettings.decimalPoints,
      selectedPeriod?.Id ?? null,
    );
  }

  // Enhanced calculator state
  let calcModeAdvanced = $state<"basic" | "prediction" | "targets">("basic");
  let predictRemainingTests = $state(3);
  let predictGrade = $state(6.5);
  let targetPeriodGrade = $state(6.0);

  // Prediction helper (math in #lib/grades/predictor)
  function getPredictedEnd(subject: SubjectSummary): number {
    return calcPredicted(subject, predictRemainingTests, predictGrade)
      .predictedEnd;
  }

  // Weight analysis view
  let weightViewSubject = $state<string | null>(null);

  // Recent tab filter
  let recentFilter = $state<"today" | "week" | "all">("all");

  /** Build the overall-trend smooth SVG path from chronological values (charts math in #lib/charts) */
  function getOverallTrendPath(values: number[]) {
    return buildTrendPath(values, {
      w: 300,
      h: 120,
    });
  }

  async function init(force = false) {
    loading = true;
    errorMessage = null;
    const pid = $personId;
    if (!pid) {
      loading = false;
      return;
    }
    try {
      schoolyears = force
        ? await cacheRefresh(
            `grades_schoolyears_${pid}`,
            () => getSchoolyears(pid, "2013-01-01", formatDate(new Date())),
            30 * 60 * 1000,
          )
        : await cacheGet(
            `grades_schoolyears_${pid}`,
            () => getSchoolyears(pid, "2013-01-01", formatDate(new Date())),
            30 * 60 * 1000,
          );
      if (schoolyears.length > 0) {
        const now = new Date();
        const currentYear = schoolyears.find((y) => {
          if (!y.begin || !y.einde) return false;
          return new Date(y.begin) <= now && new Date(y.einde) >= now;
        });
        selectedYear = currentYear || schoolyears[schoolyears.length - 1];
        await loadGrades(force);
      }
    } catch (e: any) {
      console.error("Error loading schoolyears:", e);
      errorMessage = e.message || String(e);
    }
    loading = false;
  }

  onMount(() => {
    recordQuestEvent("grades_checked");
    // Restore persisted UI state
    const savedFilters = localStorage.getItem("grades_ui_state");
    if (savedFilters) {
      try {
        const ui = JSON.parse(savedFilters);
        if (ui.recentFilter) recentFilter = ui.recentFilter;
        if (ui.subjectSortMode) subjectSortMode = ui.subjectSortMode;
        if (ui.currentTab) currentTab = ui.currentTab;
      } catch {}
    }
    // Snapshots bestaan niet meer (vervangen door automatische offline-opslag
    // in de instellingen): bewaarde snapshots worden hier verwijderd.
    localStorage.removeItem("grade_snapshots");
    init();
  });

  // Persist UI filter state across sessions
  $effect(() => {
    localStorage.setItem(
      "grades_ui_state",
      JSON.stringify({ recentFilter, subjectSortMode, currentTab }),
    );
  });

  // Foreground resume: force-refresh grades when the app comes back from background
  let resumedSeen = false;
  $effect(() => {
    const r = $resumedAt;
    if (!resumedSeen) {
      resumedSeen = true;
      return;
    }
    if ($personId !== null) untrack(() => init(true));
  });

  /** Tot wanneer een verborgen cijfer nog wordt getoond. */
  function hiddenUntil(grade: Grade): string {
    if (!grade.hiddenSince) return "";
    const until = new Date(grade.hiddenSince);
    until.setDate(until.getDate() + HIDDEN_GRADE_DAYS);
    return formatDateShort(until.toISOString());
  }

  /** Een verborgen cijfer zelf laten vallen (bv. omdat het echt is verwijderd). */
  async function dropHiddenGrade(grade: Grade) {
    const pid = $personId;
    const yearId = selectedYear?.id;
    if (!pid || !yearId) return;
    if (
      !confirm(
        "Dit cijfer weghalen? Het wordt niet meer teruggehaald, ook niet als de school het weer laat zien.",
      )
    )
      return;
    await removeHiddenGrade(pid, yearId, grade.CijferId);
    await cacheClear(`grades_${pid}_${yearId}`);
    allGrades = allGrades.filter((g) => g.CijferId !== grade.CijferId);
    subjects = getSubjects();
  }

  async function loadGrades(force = false) {
    console.info(
      `[Grades] loadGrades triggered: ${force ? "resume/manual" : "mount"}`,
    );
    if (!selectedYear?.id || !$personId) return;
    loading = true;
    errorMessage = null;
    try {
      // Pass the date part of the endpoint manually to be extra safe
      const peildatum = selectedYear.einde.split("T")[0];
      const pid = $personId;
      const yearId = selectedYear.id;
      const fetcher = async () => {
        const fetchedGrades = await getGrades(pid, yearId, peildatum);
        const relevantColumns = [
          ...new Set(
            fetchedGrades
              .filter((g) => g.CijferKolom?.KolomSoort === 1)
              .map((g) => g.CijferKolom.Id),
          ),
        ];

        if (relevantColumns.length > 0) {
          try {
            const weightsMap = await getBulkGradeExtraInfo(
              pid,
              yearId,
              relevantColumns,
            );
            return fetchedGrades.map((g) => {
              const extra = weightsMap[g.CijferKolom.Id];
              if (extra)
                return {
                  ...g,
                  Weging: extra.Weging,
                  description:
                    extra.WerkInformatieOmschrijving || extra.KolomOmschrijving,
                };
              return g;
            });
          } catch (e) {
            console.warn("Error loading extra grade info:", e);
            return fetchedGrades;
          }
        }
        return fetchedGrades;
      };

      allGrades = force
        ? await cacheRefresh(`grades_${pid}_${yearId}`, fetcher, 5 * 60 * 1000)
        : await cacheGet(`grades_${pid}_${yearId}`, fetcher, 5 * 60 * 1000);

      recordLetterScan(allGrades);
      subjects = getSubjects();
      ensureRemainingTests();
      // Dev-only SE-diagnose (Task E, stap 4): distincte kolomnamen tonen zodat
      // de provisorische auto-regel getoetst kan worden aan echte schooldata.
      if (import.meta.env.DEV) {
        try {
          logSeColumnDiagnostic(grades);
        } catch {
          /* diagnose mag het laden nooit breken */
        }
      }
      // Auto-load year progress in the background if not yet loaded
      if (historicalAverages.length === 0) loadHistoricalAverages();
    } catch (e: any) {
      console.error("Error loading grades:", e);
      errorMessage = e.message || String(e);
    }
    loading = false;
  }

  /** SE-config uit de gebruikersinstellingen (Task E: seDetection + overrides). */
  function seConfig(): SeConfig {
    const raw = $userSettings.seDetection as SeDetectionMode;
    const mode: SeDetectionMode =
      raw === "auto" || raw === "magister" || raw === "off" ? raw : "auto";
    return {
      seDetection: mode,
      overrides: $userSettings.grade_se_overrides ?? {},
    };
  }

  /** Handmatige override voor één kolom (via de "Telt als SE"-schakelaar). */
  function setSeOverride(grade: Grade, value: boolean) {
    const id = grade.CijferKolom?.Id;
    if (id == null) return;
    userSettings.update((s) => ({
      ...s,
      grade_se_overrides: { ...(s.grade_se_overrides ?? {}), [id]: value },
    }));
    subjects = getSubjects();
  }

  /** Tooltip voor de SE-chip: seReason per SE-cijfer van dit vak. */
  function subjectSeTooltip(s: SubjectSummary): string {
    const cfg = seConfig();
    const lines = s.grades
      .filter((g) => isSchoolexamenGrade(g, cfg))
      .map(
        (g) =>
          `• ${g.CijferKolom?.KolomOmschrijving ?? g.CijferKolom?.KolomNaam ?? "Cijfer"}: ${seReason(g, cfg)}`,
      );
    return lines.length > 0
      ? `Schoolexamen\n${lines.join("\n")}`
      : "Schoolexamen (PTA)";
  }

  function computeSubjectSummary(
    name: string,
    subGrades: Grade[],
  ): SubjectSummary {
    let totalPoints = 0,
      totalWeight = 0;
    const validGrades: { value: number; weight: number }[] = [];
    // Retake rule first (default "magister" = untouched), then the shared
    // parser: numbers as-is, letters only via the table, weight 0 by default.
    applyRetakeRule(
      subGrades.filter((g) => g.CijferStr && g.TeltMee),
      $userSettings.retakeRule ?? "magister",
      letterRules,
    ).forEach((g) => {
      const parsed = parseGrade(g.CijferStr, letterRules);
      if (parsed.value === null) return;
      const w = effectiveWeight(g, parsed);
      totalPoints += parsed.value * w;
      totalWeight += w;
      validGrades.push({ value: parsed.value, weight: w });
    });
    const se = seWeightedAverage(subGrades, seConfig());
    const avg = totalWeight > 0 ? totalPoints / totalWeight : 0;
    return {
      name,
      abbr: subGrades[0]?.Vak?.Afkorting ?? "",
      grades: subGrades.sort((a, b) =>
        (b.DatumIngevoerd ?? "").localeCompare(a.DatumIngevoerd ?? ""),
      ),
      validGrades,
      totalPoints,
      totalWeight,
      avg,
      seAvg: se.avg,
      seCount: se.count,
      seTotalPoints: se.totalPoints,
      seTotalWeight: se.totalWeight,
    };
  }

  function getSubjects(): SubjectSummary[] {
    const subjectMap = new Map<string, Grade[]>();
    for (const grade of grades) {
      if (!grade.Vak || grade.CijferKolom.KolomSoort !== 1) continue;
      const key = grade.Vak.Omschrijving;
      if (!subjectMap.has(key)) subjectMap.set(key, []);
      subjectMap.get(key)!.push(grade);
    }
    return Array.from(subjectMap.entries())
      .map(([name, subGrades]) => computeSubjectSummary(name, subGrades))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // === Per-period breakdown (cijfer_periode) ===
  const periods = $derived(getPeriods(grades));
  let selectedPeriod = $state<GradePeriod | null>(null);

  $effect(() => {
    setAiPageContext({
      page: "grades",
      selectedSubject,
      extra: {
        Tab: currentTab,
        Schooljaar: selectedYear?.studie?.code ?? null,
        Periode: selectedPeriod?.Naam ?? null,
      },
    });
  });

  $effect(() => () => clearAiPageContext("grades"));
  const displaySubjects = $derived.by(() => {
    if (!selectedPeriod) return subjects;
    const periodId = selectedPeriod.Id;
    return subjects
      .map((s) =>
        computeSubjectSummary(s.name, filterGradesByPeriod(s.grades, periodId)),
      )
      .filter((s) => s.grades.length > 0);
  });

  async function selectYear(year: Schoolyear) {
    selectedYear = year;
    selectedSubject = null;
    await loadGrades();
  }

  function getRecentGrades() {
    let list = [...grades]
      .filter(
        (g) =>
          g.CijferStr && g.DatumIngevoerd && g.CijferKolom?.KolomSoort === 1,
      )
      .sort((a, b) =>
        (b.DatumIngevoerd ?? "").localeCompare(a.DatumIngevoerd ?? ""),
      );

    if (recentFilter === "today") {
      const today = new Date().toDateString();
      list = list.filter(
        (g) => new Date(g.DatumIngevoerd ?? "").toDateString() === today,
      );
    } else if (recentFilter === "week") {
      const now = new Date();
      const dayOfWeek = now.getDay() === 0 ? 6 : now.getDay() - 1; // Monday=0
      const monday = new Date(now);
      monday.setDate(now.getDate() - dayOfWeek);
      monday.setHours(0, 0, 0, 0);
      list = list.filter((g) => new Date(g.DatumIngevoerd ?? "") >= monday);
    }
    return list;
  }

  function isVoldoende(grade: Grade | number): boolean {
    if (typeof grade !== "number") {
      const p = parseGrade(grade.CijferStr, letterRules);
      if (p.kind === "letter" && p.value === null) return p.status !== "fail";
    }
    const val = typeof grade === "number" ? grade : gradeValue(grade);
    return isPassing(val, passLimit);
  }

  /** Subject grades in chart order (oldest first); shared by path and tooltips. */
  function getSubjectChartGrades(subject: SubjectSummary): Grade[] {
    return [...subject.grades]
      .filter((g) => !!g.CijferStr && g.TeltMee && !isNaN(gradeValue(g)))
      .sort((a, b) =>
        (a.DatumIngevoerd ?? "").localeCompare(b.DatumIngevoerd ?? ""),
      );
  }

  /** Compute chart bounds and evenly-spaced points for a subject (chart math in #lib/charts) */
  function getSubjectChartData(subject: SubjectSummary): ChartData | null {
    return computeChartData(
      getSubjectChartGrades(subject).map((g) => gradeValue(g)),
      { zoom: true },
    );
  }

  function getTrendPath(subject: SubjectSummary): string {
    const data = getSubjectChartData(subject);
    if (!data) return "";
    return buildSmoothPath(data.points);
  }

  // === Interactie: grafiekpunten, filters en drill-down ===
  let hoveredTrendPoint = $state<number | null>(null);
  let hoveredSubjectPoint = $state<number | null>(null);
  let highlightedGradeId = $state<number | null>(null);
  let selectedBucket = $state<string | null>(null);
  let resultFilter = $state<"pass" | "fail" | null>(null);
  let selectedHistoryYear = $state<string | null>(null);

  /** Open a subject's detail card, wherever the tap came from. */
  async function focusSubject(name: string) {
    currentTab = "vakken";
    selectedSubject = name;
    hoveredSubjectPoint = null;
    await tick();
    const card = [
      ...document.querySelectorAll<HTMLElement>("[data-subject]"),
    ].find((el) => el.dataset.subject === name);
    card?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  /** Mark a grade in the subject list after tapping its point in the chart. */
  async function focusGrade(grade: Grade) {
    highlightedGradeId = grade.CijferId;
    await tick();
    document
      .querySelector<HTMLElement>(`[data-grade-id="${grade.CijferId}"]`)
      ?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  /** Grades behind the histogram (visible set only, numeric values). */
  const analyticsGrades = $derived.by(() =>
    subjects.flatMap((s) =>
      s.grades
        .filter((g) => !!g.CijferStr && g.TeltMee && !isNaN(gradeValue(g)))
        .map((g) => ({ grade: g, value: gradeValue(g), subject: s.name })),
    ),
  );

  const filteredAnalyticsGrades = $derived.by(() => {
    if (!resultFilter) return analyticsGrades;
    return analyticsGrades.filter((row) =>
      resultFilter === "pass"
        ? isVoldoende(row.grade)
        : !isVoldoende(row.grade),
    );
  });

  const analyticsDistribution = $derived(
    getDistribution(filteredAnalyticsGrades.map((row) => row.value)),
  );

  function toggleResultFilter(kind: "pass" | "fail") {
    resultFilter = resultFilter === kind ? null : kind;
    selectedBucket = null;
  }

  function selectBucket(label: string) {
    selectedBucket = selectedBucket === label ? null : label;
  }

  /** All grades in one histogram bucket, newest first. */
  function gradesForBucket(label: string) {
    const [low, high] = label.split("-").map(Number);
    return filteredAnalyticsGrades
      .filter(
        (row) =>
          row.value >= low && (high >= 10 ? row.value <= 10 : row.value < high),
      )
      .sort((a, b) =>
        (b.grade.DatumIngevoerd ?? "").localeCompare(
          a.grade.DatumIngevoerd ?? "",
        ),
      );
  }

  // Calculator
  let calcSubjectName = $state("");
  let calcTargetAvg = $state(5.5);
  let calcWeight = $state(1);
  let calcMode = $state<"forward" | "reverse">("forward");
  let calcExpectedGrade = $state(7.0);
  let simulationGrades = $state<{ value: number; weight: number }[]>([]);
  let includeSimInAvg = $state(true);

  function addSimulationGrade() {
    simulationGrades = [...simulationGrades, { value: 5.5, weight: 1 }];
  }

  function removeSimulationGrade(index: number) {
    simulationGrades = simulationGrades.filter((_, i) => i !== index);
  }

  function getRequiredGrade(subject: SubjectSummary): string {
    return calcRequiredGrade({
      totalPoints: subject.totalPoints,
      totalWeight: subject.totalWeight,
      targetAverage: calcTargetAvg,
      gradeWeight: calcWeight,
      simulationGrades,
      decimalPoints: $userSettings.decimalPoints,
    });
  }

  function getPredictedAverage(subject: SubjectSummary): string {
    return calcPredictedAverage({
      totalPoints: subject.totalPoints || 0,
      totalWeight: subject.totalWeight || 0,
      simulationGrades,
      includeSimulation: includeSimInAvg,
      decimalPoints: $userSettings.decimalPoints,
    });
  }

  function getProgressPercent(subject: SubjectSummary): number {
    const predicted = parseFloat(getPredictedAverage(subject));
    return pct(predicted);
  }

  function getMinGradeForPass(subject: SubjectSummary): string | null {
    return calcMinGradeForPass({
      totalPoints: subject.totalPoints,
      totalWeight: subject.totalWeight,
      threshold: passLimit,
    });
  }

  function getNewOverallAverage(subject: SubjectSummary): string {
    return calcNewOverallAverage({
      subjects,
      subjectName: subject.name,
      predictedAverage: getPredictedAverage(subject),
      decimalPoints: $userSettings.decimalPoints,
    });
  }

  /** Reverse mode: given a grade + weight, return the new subject average. */
  function getAverageForGrade(subject: SubjectSummary): string {
    return calcAverageForGrade({
      totalPoints: subject.totalPoints || 0,
      totalWeight: subject.totalWeight || 0,
      grade: calcExpectedGrade,
      weight: calcWeight,
      decimalPoints: $userSettings.decimalPoints,
    });
  }

  /** Reverse mode: new overall average given an expected grade. */
  function getNewOverallForGrade(subject: SubjectSummary): string {
    return calcNewOverallForGrade({
      subjects,
      subjectName: subject.name,
      newAverage: getAverageForGrade(subject),
      decimalPoints: $userSettings.decimalPoints,
    });
  }

  let historicalAverages = $state<{ year: string; avg: number; id: number }[]>(
    [],
  );
  let loadingHistory = $state(false);

  // === Combinatiecijfer (user-configurable subject groups) ===
  let combinations = $state<GradeCombination[]>(loadCombinations());
  let combinationName = $state("");
  let combinationSubjects = $state<string[]>([]);
  $effect(() => saveCombinations(combinations));

  function toggleCombinationSubject(name: string) {
    if (combinationSubjects.includes(name))
      combinationSubjects = combinationSubjects.filter((n) => n !== name);
    else combinationSubjects = [...combinationSubjects, name];
  }

  function addCombination() {
    const name = combinationName.trim();
    if (!name || combinationSubjects.length < 2) return;
    combinations = [
      ...combinations,
      { id: crypto.randomUUID(), name, subjectNames: [...combinationSubjects] },
    ];
    combinationName = "";
    combinationSubjects = [];
  }

  function removeCombination(id: string) {
    combinations = combinations.filter((c) => c.id !== id);
  }

  function removeCombinationSubject(comboId: string, name: string) {
    combinations = combinations
      .map((c) =>
        c.id === comboId
          ? { ...c, subjectNames: c.subjectNames.filter((n) => n !== name) }
          : c,
      )
      .filter((c) => c.subjectNames.length > 0);
  }

  function addCombinationSubject(comboId: string, name: string) {
    combinations = combinations.map((c) =>
      c.id === comboId && !c.subjectNames.includes(name)
        ? { ...c, subjectNames: [...c.subjectNames, name] }
        : c,
    );
  }

  // === Slaag/zak check ===
  let passfailCE = $state<Record<string, string>>({});
  let passfailLO = $state<boolean | null>(null);

  const passfailResult = $derived.by(() => {
    const subjectsForCheck = subjects
      .filter((s) => s.avg > 0)
      .map((s) => ({
        name: s.name,
        avg: s.avg,
        ceGrade: passfailCE[s.name]
          ? parseFloat(passfailCE[s.name].replace(",", "."))
          : null,
      }));
    return checkPassFail({
      subjects: subjectsForCheck,
      loVoldoende: passfailLO,
    });
  });

  // === Totaaldoel (multi-subject target solver) ===
  let overallTarget = $state(6.0);
  let remainingTestsBySubject = $state<Record<string, number>>({});

  function ensureRemainingTests() {
    let changed = false;
    const map = { ...remainingTestsBySubject };
    for (const s of subjects) {
      if (s.avg > 0 && !(s.name in map)) {
        map[s.name] = 0;
        changed = true;
      }
    }
    if (changed) remainingTestsBySubject = map;
  }

  const multiTargetResult = $derived.by(() => {
    return calcMultiSubjectTarget({
      subjects: subjects.map((s) => ({
        name: s.name,
        totalPoints: s.totalPoints,
        totalWeight: s.totalWeight,
      })),
      targetOverall: overallTarget,
      remainingTests: remainingTestsBySubject,
    });
  });

  async function loadHistoricalAverages(force = false) {
    if (historicalAverages.length > 0 && !force) return; // Already loaded
    const pid = $personId;
    if (!pid) return; // Needs personId
    loadingHistory = true;
    const fetcher = async () => {
      const results = [];
      for (const year of schoolyears) {
        if (!year.einde || !year.id) continue;
        try {
          const peildatum = year.einde.split("T")[0];
          const fetchedGrades = await getGrades(pid, year.id, peildatum);

          const subMap = new Map<string, { totalP: number; totalW: number }>();
          for (const grade of fetchedGrades) {
            if (
              !grade.Vak ||
              grade.CijferKolom?.KolomSoort !== 1 ||
              !grade.CijferStr ||
              !grade.TeltMee
            )
              continue;
            const val = parseFloat(grade.CijferStr.replace(",", "."));
            const w = typeof grade.Weging === "number" ? grade.Weging : 1;
            if (!isNaN(val)) {
              const s = subMap.get(grade.Vak.Omschrijving) || {
                totalP: 0,
                totalW: 0,
              };
              s.totalP += val * w;
              s.totalW += w;
              subMap.set(grade.Vak.Omschrijving, s);
            }
          }
          let validAvgCount = 0,
            sumAvgs = 0;
          for (const s of subMap.values()) {
            if (s.totalW > 0) {
              sumAvgs += s.totalP / s.totalW;
              validAvgCount++;
            }
          }
          if (validAvgCount > 0) {
            results.push({
              id: year.id,
              year: year.groep?.code ?? year.studie?.code ?? "?",
              avg: sumAvgs / validAvgCount,
            });
          }
        } catch (e) {
          console.warn(
            `Voortgang jaren: kon cijfers niet laden voor schooljaar ${year.groep?.code ?? year.id}`,
            e,
          );
        }
      }
      return results.sort((a, b) => a.id - b.id);
    };

    historicalAverages = force
      ? await cacheRefresh(`grades_historical_${pid}`, fetcher, 60 * 60 * 1000)
      : await cacheGet(`grades_historical_${pid}`, fetcher, 60 * 60 * 1000);
    loadingHistory = false;
  }
</script>

<div class="flex flex-col bg-surface-950 overflow-x-hidden">
  <!-- Sticky Header -->
  <div
    class="sticky top-0 z-10 bg-surface-950/95 backdrop-blur border-b border-surface-800/50 px-4 py-3 pb-0"
  >
    <!-- Bovenste rij: titel + knoppen links, compacte jaarkiezer rechts.
         De Minpunten-chip zakt op mobiel naar een eigen regel (order-last). -->
    <div
      class="mb-3 flex flex-wrap items-center gap-x-2 gap-y-2 sm:flex-nowrap sm:gap-x-3"
    >
      <h1
        class="shrink-0 whitespace-nowrap text-xl font-black text-white italic tracking-tighter sm:order-1"
      >
        Cijfers
      </h1>
      <IconButton
        onclick={() => loadGrades(true)}
        aria-label="Vernieuwen"
        class="hover:rotate-180 duration-700 sm:order-1"
      >
        <svg
          class="w-4 h-4"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
          stroke-linecap="round"
          stroke-linejoin="round"
          ><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" /><path
            d="M21 3v5h-5"
          /></svg
        >
      </IconButton>
      {#if revealEnabled}
        <IconButton
          onclick={() => gradePeek.update((v) => !v)}
          aria-label={$gradePeek
            ? "Cijfers weer verbergen"
            : "Alle cijfers tonen"}
          aria-pressed={$gradePeek}
          title={$gradePeek ? "Cijfers weer verbergen" : "Alle cijfers tonen"}
          class="{$gradePeek ? 'text-amber-300!' : ''} sm:order-1"
        >
          <svg
            class="w-4 h-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            {#if $gradePeek}
              <path
                d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"
              /><circle cx="12" cy="12" r="3" />
            {:else}
              <path
                d="M17.94 17.94A10.07 10.07 0 0 1 12 19c-6.5 0-10-7-10-7a17.7 17.7 0 0 1 4.06-5.06M9.9 4.24A9.12 9.12 0 0 1 12 4c6.5 0 10 7 10 7a17.6 17.6 0 0 1-2.16 3.19M1 1l22 22"
              />
            {/if}
          </svg>
        </IconButton>
      {/if}
      {#if $userSettings.showMinpunten !== false && compensationList.result.rows.length > 0}
        <div class="order-last basis-full sm:order-2 sm:basis-auto sm:shrink-0">
          <MinpuntenChip
            result={compensationList.result}
            passGrade={$userSettings.compensation.passGrade}
            decimals={$userSettings.decimalPoints ?? 1}
          />
        </div>
      {/if}
      {#if schoolyears.length > 0}
        <!-- Jaar-/klaskeuze: op mobiel een compacte menuknop, vanaf sm als chips -->
        <div
          class="ml-auto flex min-w-0 flex-1 items-center justify-end gap-2 sm:order-3"
        >
          <!-- Vanaf sm: alle schooljaren als chips -->
          <div
            class="hidden min-w-0 flex-wrap items-center justify-end gap-2 sm:flex"
          >
            {#each schoolyears as year}
              <Chip
                variant="filter"
                selected={selectedYear?.id === year.id}
                onclick={() => selectYear(year)}
                class="shrink-0"
              >
                {year.groep?.code ?? year.studie?.code ?? "?"}
              </Chip>
            {/each}
          </div>
          <!-- Op mobiel: één compacte knop met de schooljaren in een menu -->
          <div class="flex min-w-0 items-center justify-end sm:hidden">
            <!-- Interne trigger-wrap ook min-w-0 geven, anders duwt een lange klascode de knop voorbij de viewport. -->
            <DropdownMenu
              bind:open={yearMenuOpen}
              align="right"
              class="min-w-0 max-w-full [&>div]:min-w-0"
            >
              {#snippet trigger(toggle, open)}
                <button
                  type="button"
                  onclick={toggle}
                  aria-haspopup="menu"
                  aria-expanded={open}
                  aria-label="Kies schooljaar"
                  class="inline-flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-m3-sm border px-2.5 text-label-large transition-all active:scale-95 {open
                    ? 'border-transparent bg-secondary-container text-on-secondary-container'
                    : 'border-surface-700/60 bg-transparent text-gray-300'}"
                >
                  <svg
                    class="h-4 w-4 shrink-0"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2.2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    ><rect x="3" y="4" width="18" height="18" rx="2" /><path
                      d="M16 2v4M8 2v4M3 10h18"
                    /></svg
                  >
                  <span class="min-w-0 truncate"
                    >{selectedYear?.groep?.code ??
                      selectedYear?.studie?.code ??
                      "Schooljaar"}</span
                  >
                  <svg
                    class="h-4 w-4 shrink-0 transition-transform {open
                      ? 'rotate-180'
                      : ''}"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2.5"
                    stroke-linecap="round"
                    stroke-linejoin="round"><path d="m6 9 6 6 6-6" /></svg
                  >
                </button>
              {/snippet}
              {#each schoolyears as year}
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={selectedYear?.id === year.id}
                  onclick={() => {
                    yearMenuOpen = false;
                    selectYear(year);
                  }}
                  class="flex w-full items-center gap-3 px-3 py-2.5 text-left text-label-medium transition-colors hover:bg-white/5 {selectedYear?.id ===
                  year.id
                    ? 'text-primary-300'
                    : 'text-gray-200'}"
                >
                  <span class="flex-1 truncate"
                    >{year.groep?.code ?? year.studie?.code ?? "?"}</span
                  >
                  {#if selectedYear?.id === year.id}
                    <svg
                      class="h-4 w-4 shrink-0"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="3"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      ><polyline points="20 6 9 17 4 12" /></svg
                    >
                  {/if}
                </button>
              {/each}
            </DropdownMenu>
          </div>
        </div>
      {/if}
    </div>

    <!-- Tabs – M3 wrap: 2×2 on phones, single row on larger -->
    <div
      class="grid grid-cols-3 sm:flex sm:flex-nowrap items-center gap-1 bg-surface-900 p-1 rounded-2xl border border-white/5 mb-3"
    >
      {#each [{ id: "vakken", label: "Vakken", icon: '<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>' }, { id: "recent", label: "Recent", icon: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>' }, { id: "analytisch", label: "Analytisch", icon: '<path d="M18 20V10M12 20V4M6 20v-6"/><path d="M2 20h20"/>' }, { id: "tools", label: "Tools", icon: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>' }, { id: "kaarten", label: "Kaarten", icon: '<rect x="3" y="6" width="12" height="15" rx="2"/><path d="M8 3h11a2 2 0 0 1 2 2v13"/>' }] as tab}
        <div class="flex justify-center">
          <Chip
            variant="filter"
            selected={currentTab === tab.id}
            onclick={() => (currentTab = tab.id as any)}
            class="w-full justify-center whitespace-nowrap"
          >
            <svg
              class="w-3.5 h-3.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              {@html tab.icon}
            </svg>
            {tab.label}
          </Chip>
        </div>
      {/each}
    </div>
  </div>

  <main class="flex-1 overflow-y-auto overflow-x-hidden p-4 md:p-6 space-y-5">
    {#if revealEnabled && !loading}
      {#if $gradePeek}
        <button
          type="button"
          onclick={() => gradePeek.set(false)}
          class="w-full rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-left text-label-large text-amber-300 transition-colors hover:bg-amber-500/15"
        >
          Alle cijfers zichtbaar · tik om weer te verbergen
        </button>
      {:else if unopenedCards.length > 0 && !showHero && currentTab !== "kaarten"}
        <PendingGradesBanner
          count={unopenedCards.length}
          onopen={openPack}
          onpeek={() => gradePeek.set(true)}
        />
      {/if}
      {#if unopenedCards.length > 0}
        <button
          type="button"
          onclick={openPackAll}
          aria-label="Onthul alle verborgen cijfers"
          class="w-full rounded-2xl border border-white/10 bg-white/5 px-4 py-2.5 text-left text-label-large text-gray-200 transition-colors hover:bg-white/10"
        >
          Onthul alles ({unopenedCards.length})
        </button>
      {/if}
    {/if}

    {#if loading}
      <div class="flex flex-col items-center justify-center py-24 gap-4">
        <div
          class="w-10 h-10 border-4 border-primary-500 border-t-transparent rounded-full animate-spin"
        ></div>
        <p
          class="text-xs text-gray-500 font-bold uppercase tracking-widest animate-pulse"
        >
          Cijfers ophalen...
        </p>
      </div>
    {:else if errorMessage}
      <div
        class="elevation-3 p-8 rounded-[2rem] flex flex-col items-center text-center gap-6 border-red-500/20"
      >
        <div
          class="w-16 h-16 rounded-3xl bg-red-500/10 flex items-center justify-center text-red-500"
        >
          <svg
            class="w-8 h-8"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.5"
            ><circle cx="12" cy="12" r="10" /><line
              x1="12"
              y1="8"
              x2="12"
              y2="12"
            /><line x1="12" y1="16" x2="12.01" y2="16" /></svg
          >
        </div>
        <div class="space-y-2">
          <h3 class="text-xl font-black text-white italic tracking-tighter">
            Oeps! Er ging iets mis
          </h3>
          <p class="text-sm text-gray-500 max-w-xs">{errorMessage}</p>
        </div>
        <Button variant="filled" onclick={() => init(true)} class="px-8">
          Opnieuw Proberen
        </Button>
      </div>
    {:else}
      {#if showHero}
        <div class="hero-pack rounded-[2rem] p-8 text-center space-y-5">
          <div class="fan" aria-hidden="true">
            {#each unopenedCards.slice(0, 3) as c, i (c.id)}
              <div class="fan-card" style="--i:{i}">
                <GradeCardView
                  card={c}
                  scale={7}
                  faceDown
                  calm
                  animateFlip={false}
                />
              </div>
            {/each}
          </div>
          <div class="space-y-1.5">
            <h2 class="text-headline-small text-white">
              Je cijfers zijn verborgen
            </h2>
            <p class="text-body-medium text-gray-400">
              {unopenedCards.length}
              {unopenedCards.length === 1 ? "kaart wacht" : "kaarten wachten"} op
              je. Open een pakketje en onthul ze één voor één.
            </p>
          </div>
          <div class="flex flex-wrap items-center justify-center gap-2">
            <button type="button" class="reveal-btn" onclick={openPack}
              >Open pakket</button
            >
            <button
              type="button"
              class="reveal-btn ghost"
              onclick={() => gradePeek.set(true)}>Alles tonen</button
            >
          </div>
        </div>
      {:else if currentTab === "vakken"}
        <!-- Overall trend graph -->
        {#if subjects.length > 0}
          {@const chronoAll = getAllChronologicalValues()}
          {@const chronoValues = chronoAll.map((g) => g.value)}
          {@const path = getOverallTrendPath(chronoValues)}
          {@const validSubjects = subjects.filter((s) => s.avg > 0)}
          {@const overallAvg =
            validSubjects.length > 0
              ? validSubjects.reduce((a, b) => a + b.avg, 0) /
                validSubjects.length
              : 0}
          {@const gMin = Math.max(1, Math.min(...chronoValues) - 0.5)}
          {@const gMax = Math.min(10, Math.max(...chronoValues) + 0.5)}
          {@const gRange = gMax - gMin || 1}
          <div
            class="glass p-6 rounded-[2rem] space-y-4 overflow-hidden relative shadow-2xl"
          >
            <div
              class="absolute inset-0 bg-gradient-to-br from-primary-500/15 via-transparent to-accent-500/8"
            ></div>
            <div class="flex items-center justify-between relative z-10">
              <div>
                <h2 class="text-xl font-black text-white italic tracking-tight">
                  Cijferverloop
                </h2>
                <p
                  class="text-[10px] font-bold text-gray-500 uppercase tracking-widest mt-0.5"
                >
                  {chronoAll.length} cijfers — totaal gem. {overallAvg.toFixed(
                    2,
                  )}
                </p>
              </div>
              <div class="flex items-center gap-2">
                <span class="text-[10px] font-black text-gray-500 uppercase"
                  >{Math.round(overallAvg * 10) / 10}</span
                >
                <div
                  class="w-1.5 h-1.5 rounded-full {isVoldoende(overallAvg)
                    ? 'bg-accent-400'
                    : 'bg-red-400'}"
                ></div>
              </div>
            </div>
            <div class="relative z-10 mx-auto aspect-[13/5] w-full max-w-2xl">
              <svg
                viewBox="0 0 312 120"
                class="absolute inset-0 h-full w-full overflow-visible"
                preserveAspectRatio="xMidYMid meet"
              >
                <defs>
                  <linearGradient
                    id="gradeGrad"
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="120"
                    gradientUnits="userSpaceOnUse"
                  >
                    <stop
                      offset="0%"
                      stop-color="var(--color-primary-500)"
                      stop-opacity="0.25"
                    />
                    <stop
                      offset="100%"
                      stop-color="var(--color-primary-500)"
                      stop-opacity="0"
                    />
                  </linearGradient>
                  <linearGradient
                    id="lineGrad"
                    x1="0%"
                    y1="0%"
                    x2="100%"
                    y2="0%"
                  >
                    <stop offset="0%" stop-color="var(--color-primary-400)" />
                    <stop offset="100%" stop-color="var(--color-accent-400)" />
                  </linearGradient>
                  <filter id="glow">
                    <feGaussianBlur stdDeviation="2" result="blur" />
                    <feMerge
                      ><feMergeNode in="blur" /><feMergeNode
                        in="SourceGraphic"
                      /></feMerge
                    >
                  </filter>
                </defs>

                <!-- Grid lines -->
                {#each [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as grade}
                  {@const gy = 120 - ((grade - gMin) / gRange) * 120}
                  {#if gy >= 0 && gy <= 120}
                    <line
                      x1="0"
                      y1={gy}
                      x2="300"
                      y2={gy}
                      stroke="var(--color-surface-700)"
                      stroke-width="0.5"
                      opacity="0.4"
                    />
                    <text
                      x="310"
                      y={gy + 3}
                      text-anchor="end"
                      class="text-[6px]"
                      fill="var(--color-gray-600)"
                      opacity="0.6">{grade.toFixed(0)}</text
                    >
                  {/if}
                {/each}

                {#if path}
                  <!-- Average reference line -->
                  {@const avgY = 120 - ((overallAvg - gMin) / gRange) * 120}
                  <line
                    x1="0"
                    y1={avgY}
                    x2="300"
                    y2={avgY}
                    stroke="var(--color-gray-400)"
                    stroke-width="0.8"
                    stroke-dasharray="5 4"
                    opacity="0.5"
                  />

                  <!-- Fill under curve -->
                  <path d="{path} V 120 H 0 Z" fill="url(#gradeGrad)" />

                  <!-- Main line -->
                  <path
                    d={path}
                    fill="none"
                    stroke="url(#lineGrad)"
                    stroke-width="2.5"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    filter="url(#glow)"
                    opacity="0.9"
                  />

                  <!-- Hover guide -->
                  {#if hoveredTrendPoint !== null && chronoAll[hoveredTrendPoint]}
                    {@const hp = chronoAll[hoveredTrendPoint]}
                    {@const hx =
                      chronoAll.length > 1
                        ? (hoveredTrendPoint * 300) / (chronoAll.length - 1)
                        : 150}
                    {@const hy = 120 - ((hp.value - gMin) / gRange) * 120}
                    <line
                      x1={hx}
                      y1="0"
                      x2={hx}
                      y2="120"
                      stroke="var(--color-primary-300)"
                      stroke-width="0.6"
                      stroke-dasharray="2 2"
                      opacity="0.7"
                    />
                    <circle
                      cx={hx}
                      cy={hy}
                      r="3.2"
                      fill="var(--color-primary-300)"
                      stroke="var(--color-surface-950)"
                      stroke-width="1"
                    />
                  {/if}

                  <!-- Tappable points: hover for details, tap to open the subject -->
                  {#each chronoAll as g, idx (g.grade.CijferId)}
                    {@const step =
                      chronoAll.length > 1 ? 300 / (chronoAll.length - 1) : 150}
                    {@const cx = idx * step}
                    {@const cy = 120 - ((g.value - gMin) / gRange) * 120}
                    <g
                      role="button"
                      tabindex="0"
                      aria-label="{g.subject}: {g.grade
                        .CijferStr} op {formatDateShort(g.date)}"
                      class="cursor-pointer focus:outline-none"
                      onpointerenter={() => (hoveredTrendPoint = idx)}
                      onpointerleave={() => (hoveredTrendPoint = null)}
                      onfocus={() => (hoveredTrendPoint = idx)}
                      onblur={() => (hoveredTrendPoint = null)}
                      onclick={() => focusSubject(g.subject)}
                      onkeydown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          focusSubject(g.subject);
                        }
                      }}
                    >
                      <circle {cx} {cy} r="6" fill="transparent" />
                      <circle
                        {cx}
                        {cy}
                        r={hoveredTrendPoint === idx ? 2.8 : 1.5}
                        fill={isVoldoende(g.value)
                          ? "var(--color-primary-300)"
                          : "var(--color-red-400)"}
                        stroke="var(--color-surface-950)"
                        stroke-width="0.6"
                        class="transition-all duration-150"
                      />
                    </g>
                  {/each}
                {/if}
              </svg>

              {#if hoveredTrendPoint !== null && chronoAll[hoveredTrendPoint]}
                {@const hp = chronoAll[hoveredTrendPoint]}
                {@const hx =
                  chronoAll.length > 1
                    ? (hoveredTrendPoint * 300) / (chronoAll.length - 1)
                    : 150}
                {@const hy = 120 - ((hp.value - gMin) / gRange) * 120}
                {@const tipLeft = Math.min(90, Math.max(10, (hx / 312) * 100))}
                {@const tipOffset = hy < 32 ? "14px" : "calc(-100% - 12px)"}
                <div
                  class="pointer-events-none absolute z-20 w-max max-w-[11rem] rounded-xl border border-white/10 bg-surface-950/95 px-2.5 py-2 shadow-xl backdrop-blur"
                  style="left: {tipLeft}%; top: {(hy / 120) *
                    100}%; transform: translate(-50%, {tipOffset});"
                >
                  <p
                    class="max-w-[9rem] truncate text-[9px] font-black uppercase tracking-widest text-gray-400"
                  >
                    {hp.subject}
                  </p>
                  <div class="mt-0.5 flex items-baseline gap-1.5">
                    <span
                      class="text-base font-black {gradeTextClass(
                        hp.grade,
                        'text-primary-300',
                      )}">{hp.grade.CijferStr}</span
                    >
                    <span class="text-[9px] font-bold text-gray-500"
                      >{formatDateShort(hp.date)}</span
                    >
                  </div>
                  {#if hp.grade.Weging}
                    <p class="text-[9px] font-bold text-gray-500">
                      Weging ×{hp.grade.Weging}
                    </p>
                  {/if}
                  <p class="mt-0.5 text-[8px] font-bold text-primary-300/80">
                    Tik om het vak te openen
                  </p>
                </div>
              {/if}
            </div>
            <!-- Legend row -->
            <div
              class="flex items-center justify-between text-[9px] text-gray-600 font-bold uppercase tracking-widest relative z-10"
            >
              <span>▸ {chronoAll[0]?.subject ?? ""}</span>
              <span class="flex items-center gap-3">
                <span class="flex items-center gap-1.5"
                  ><span class="w-2 h-0.5 rounded bg-gray-400"></span>Gem. {overallAvg.toFixed(
                    1,
                  )}</span
                >
                <span>▸ {chronoAll[chronoAll.length - 1]?.subject ?? ""}</span>
              </span>
            </div>
          </div>
        {/if}

        <!-- Period breakdown (cijfer_periode) -->
        {#if periods.length > 0}
          <div
            class="flex items-center gap-2 overflow-x-auto no-scrollbar mt-6"
          >
            <Chip
              variant="filter"
              selected={!selectedPeriod}
              onclick={() => (selectedPeriod = null)}>Alles</Chip
            >
            {#each periods as p}
              <Chip
                variant="filter"
                selected={selectedPeriod?.Id === p.Id}
                onclick={() => (selectedPeriod = p)}>{p.Naam}</Chip
              >
            {/each}
          </div>
        {/if}

        <!-- Subject Filters -->
        <div class="flex items-center justify-between mb-4 mt-6">
          <h3 class="text-xs font-black text-white uppercase tracking-widest">
            Alle Vakken {selectedPeriod ? `(${selectedPeriod.Naam})` : ""}
          </h3>
          <select
            bind:value={subjectSortMode}
            class="bg-surface-800 border border-white/10 rounded-xl px-3 py-1.5 text-xs text-gray-300 focus:outline-none focus:border-primary-500 font-bold block appearance-none text-right"
          >
            <option value="alfabetisch">Op Alfabet (A-Z)</option>
            <option value="nieuwste">Nieuwste Cijfers</option>
            <option value="hoogste">Hoogste Gemiddelde</option>
            <option value="laagste">Laagste Gemiddelde</option>
            <option value="meeste">Meeste Cijfers</option>
            <option value="trend">Trend</option>
          </select>
        </div>

        <!-- Subject list -->
        <div class="space-y-2.5">
          {#each getSortedSubjects() as subject (subject.name)}
            {@const minForPass = getMinGradeForPass(subject)}
            {@const chronoVals = [...subject.grades]
              .filter(
                (g: any) =>
                  g.CijferStr &&
                  g.TeltMee &&
                  !isNaN(getNumericValue(g.CijferStr)),
              )
              .map((g: any) => getNumericValue(g.CijferStr))}
            {@const trendDir = getTrendDirection(chronoVals)}
            <div
              class="glass rounded-2xl overflow-hidden"
              data-subject={subject.name}
            >
              <button
                onclick={() =>
                  (selectedSubject =
                    selectedSubject === subject.name ? null : subject.name)}
                class="w-full flex items-center justify-between p-4 hover:bg-surface-800/20 text-left transition-colors"
              >
                <div class="flex items-center gap-3">
                  <div
                    class="w-10 h-10 rounded-xl bg-primary-500/15 border border-primary-500/20 flex items-center justify-center text-primary-300 font-black text-[11px] shrink-0 shadow-inner"
                  >
                    {subject.abbr.toUpperCase().slice(0, 3)}
                  </div>
                  <div>
                    <p class="text-sm font-bold text-gray-200">
                      {subject.name}
                    </p>
                    <div class="flex items-center gap-2 mt-0.5">
                      <p class="text-xs text-gray-600">
                        {subject.grades.length} cijfer{subject.grades.length !==
                        1
                          ? "s"
                          : ""}
                      </p>
                      {#if subject.seCount > 0}
                        <span
                          class="text-[9px] text-primary-400 bg-primary-500/10 border border-primary-500/20 px-1.5 py-0.5 rounded-md font-black"
                          title={subjectSeTooltip(subject)}
                          >SE {subject.seAvg.toFixed(1)}</span
                        >
                      {/if}
                      {#if trendDir !== 0}
                        <span
                          class="text-[9px] {trendDir > 0
                            ? 'text-emerald-400'
                            : 'text-red-400'} font-black"
                          ><Icon
                            name={trendDir > 0 ? "trend-up" : "trend-down"}
                            size={12}
                          /></span
                        >
                      {/if}
                      {#if minForPass && !isVoldoende(subject.avg)}
                        <span
                          class="text-[9px] text-amber-400 bg-amber-500/10 border border-amber-500/20 px-1.5 py-0.5 rounded-md font-black"
                          >Min. {minForPass} voor voldoende</span
                        >
                      {/if}
                    </div>
                  </div>
                </div>
                <div class="flex items-center gap-3">
                  {#if getSubjectChartData(subject)}
                    {@const sparkData = getSubjectChartData(
                      subject,
                    ) as ChartData}
                    {@const lastP =
                      sparkData.points[sparkData.points.length - 1]}
                    <div class="w-16 h-8 hidden sm:block shrink-0">
                      <svg
                        viewBox="0 0 100 40"
                        class="w-full h-full overflow-visible"
                        preserveAspectRatio="xMidYMid meet"
                        aria-hidden="true"
                      >
                        <defs>
                          <linearGradient
                            id="lineGradSmall"
                            x1="0%"
                            y1="0%"
                            x2="100%"
                            y2="0%"
                          >
                            <stop
                              offset="0%"
                              stop-color="var(--color-primary-400)"
                            />
                            <stop
                              offset="100%"
                              stop-color="var(--color-accent-400)"
                            />
                          </linearGradient>
                        </defs>
                        <path
                          d={buildSmoothPath(sparkData.points)}
                          fill="none"
                          stroke="url(#lineGradSmall)"
                          stroke-width="2.5"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          style="filter: drop-shadow(0px 2px 4px rgba(192, 132, 252, 0.4));"
                        />
                        <circle
                          cx={lastP.x}
                          cy={lastP.y}
                          r="1.8"
                          fill="var(--color-accent-400)"
                        />
                      </svg>
                    </div>
                  {/if}
                  {#if subject.avg > 0}
                    <span
                      class="text-xl font-black {isVoldoende(subject.avg)
                        ? 'text-accent-400'
                        : 'text-red-400'}"
                    >
                      {fmt(subject.avg)}
                    </span>
                  {/if}
                  <svg
                    class="w-4 h-4 text-gray-600 transition-transform {selectedSubject ===
                    subject.name
                      ? 'rotate-180'
                      : ''}"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2.5"><path d="m6 9 6 6 6-6" /></svg
                  >
                </div>
              </button>

              {#if selectedSubject === subject.name}
                {@const subStats = computeStats(chronoVals)}
                {@const subDist = getDistribution(chronoVals)}
                <div class="border-t border-surface-700/50 p-4 space-y-4">
                  {#if schoolCompare(subject)}
                    {@const cmp = schoolCompare(subject)!}
                    <div
                      class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 rounded-xl border text-xs {cmp.matches
                        ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-400'
                        : 'bg-amber-500/10 border-amber-500/30 text-amber-400'}"
                    >
                      <span class="font-black"
                        >{cmp.matches
                          ? "Klopt met Magister"
                          : "Wijkt af van Magister"}</span
                      >
                      <span class="text-gray-400"
                        >{cmp.school.label}: {fmt(cmp.school.value)} · jij: {fmt(
                          cmp.computed,
                        )}{cmp.matches
                          ? ""
                          : ` (${cmp.diff > 0 ? "+" : ""}${cmp.diff.toFixed(Math.max(1, $userSettings.decimalPoints))})`}</span
                      >
                      {#if !cmp.matches}
                        <span
                          class="w-full text-[10px] text-gray-500 leading-snug"
                          >Scholen wegen of ronden soms anders. Controleer de
                          weging, herkansingen en de afronding in Instellingen →
                          Cijfers.</span
                        >
                      {/if}
                    </div>
                  {/if}
                  <!-- Stats row -->
                  {#if chronoVals.length > 0}
                    <div class="grid grid-cols-5 gap-2">
                      <div
                        class="bg-surface-900/50 rounded-xl p-2.5 text-center border border-white/5"
                      >
                        <p
                          class="text-[8px] text-gray-600 font-black uppercase tracking-widest"
                        >
                          Gem.
                        </p>
                        <p
                          class="text-sm font-black {isVoldoende(subject.avg)
                            ? 'text-accent-400'
                            : 'text-red-400'}"
                        >
                          {fmt(subject.avg)}
                        </p>
                      </div>
                      <div
                        class="bg-surface-900/50 rounded-xl p-2.5 text-center border border-white/5"
                      >
                        <p
                          class="text-[8px] text-gray-600 font-black uppercase tracking-widest"
                        >
                          Mediaan
                        </p>
                        <p class="text-sm font-black text-gray-300">
                          {subStats.median.toFixed(1)}
                        </p>
                      </div>
                      <div
                        class="bg-surface-900/50 rounded-xl p-2.5 text-center border border-white/5"
                      >
                        <p
                          class="text-[8px] text-gray-600 font-black uppercase tracking-widest"
                        >
                          Hoogst
                        </p>
                        <p class="text-sm font-black text-emerald-400">
                          {subStats.max.toFixed(1)}
                        </p>
                      </div>
                      <div
                        class="bg-surface-900/50 rounded-xl p-2.5 text-center border border-white/5"
                      >
                        <p
                          class="text-[8px] text-gray-600 font-black uppercase tracking-widest"
                        >
                          Laagst
                        </p>
                        <p class="text-sm font-black text-red-400">
                          {subStats.min.toFixed(1)}
                        </p>
                      </div>
                      <div
                        class="bg-surface-900/50 rounded-xl p-2.5 text-center border border-white/5"
                      >
                        <p
                          class="text-[8px] text-gray-600 font-black uppercase tracking-widest"
                        >
                          Spread
                        </p>
                        <p class="text-sm font-black text-gray-300">
                          {subStats.stdDev.toFixed(2)}
                        </p>
                      </div>
                    </div>
                  {/if}

                  <!-- SE / PTA info -->
                  {#if subject.seCount > 0}
                    <div
                      class="bg-surface-900/50 rounded-xl p-3 border border-primary-500/20 flex items-center justify-between"
                    >
                      <div>
                        <p
                          class="text-[9px] font-black text-primary-400 uppercase tracking-widest"
                        >
                          Schoolexamen (PTA)
                        </p>
                        <p class="text-[9px] text-gray-600 font-bold mt-0.5">
                          {subject.seCount} SE-cijfer{subject.seCount !== 1
                            ? "s"
                            : ""} telt{subject.seCount === 1 ? "" : "en"} mee richting
                          het examencijfer
                        </p>
                      </div>
                      <div class="text-right">
                        <p
                          class="text-xl font-black {isVoldoende(subject.seAvg)
                            ? 'text-primary-400'
                            : 'text-red-400'}"
                        >
                          {fmt(subject.seAvg)}
                        </p>
                        <p
                          class="text-[8px] text-gray-600 font-black uppercase tracking-widest"
                        >
                          SE gem.
                        </p>
                      </div>
                    </div>
                  {/if}

                  <!-- Grade distribution bars -->
                  {#if chronoVals.length > 0}
                    <div
                      class="bg-surface-900/50 rounded-xl p-3 border border-white/5"
                    >
                      <p
                        class="text-[9px] font-black uppercase text-gray-500 mb-2"
                      >
                        Cijferverdeling
                      </p>
                      <div class="space-y-1">
                        {#each subDist as bucket}
                          <div class="flex items-center gap-2">
                            <span
                              class="text-[8px] font-black text-gray-500 w-6 text-right shrink-0"
                              >{bucket.label}</span
                            >
                            <div
                              class="flex-1 h-4 bg-surface-800 rounded-full overflow-hidden border border-surface-700/30"
                            >
                              <div
                                class="h-full rounded-full transition-all duration-700 {parseInt(
                                  bucket.label,
                                ) >= passLimit
                                  ? 'bg-gradient-to-r from-primary-500 to-accent-400'
                                  : 'bg-gradient-to-r from-red-500 to-red-400'}"
                                style="width: {Math.max(
                                  bucket.pct,
                                  bucket.count > 0 ? 4 : 0,
                                )}%"
                              ></div>
                            </div>
                            <span
                              class="text-[9px] font-bold text-gray-400 w-5 text-right shrink-0"
                              >{bucket.count}</span
                            >
                          </div>
                        {/each}
                      </div>
                    </div>
                  {/if}

                  <!-- Detailed Subject Graph -->
                  {#if getTrendPath(subject)}
                    {@const chartD = getSubjectChartData(subject)}
                    {#if chartD}
                      {@const subRange = chartD.maxY - chartD.minY || 1}
                      {@const chartGrades = getSubjectChartGrades(subject)}
                      {@const chartPath = buildSmoothPath(chartD.points)}
                      <div
                        class="relative bg-surface-900/50 rounded-xl p-3 border border-white/5"
                      >
                        <div class="mb-2 flex items-center justify-between">
                          <p
                            class="text-[9px] font-black uppercase text-gray-500"
                          >
                            Cijferverloop
                          </p>
                          <p class="text-[8px] text-gray-600 font-bold">
                            {chartD.maxY.toFixed(1)} — {chartD.minY.toFixed(1)}
                          </p>
                        </div>
                        <div
                          class="relative mx-auto aspect-[5/2] w-full max-w-xl"
                        >
                          <svg
                            viewBox="0 0 100 40"
                            class="absolute inset-0 h-full w-full overflow-visible"
                            preserveAspectRatio="xMidYMid meet"
                          >
                            <defs>
                              <linearGradient
                                id="lineGradDetailed"
                                x1="0%"
                                y1="0%"
                                x2="100%"
                                y2="0%"
                              >
                                <stop
                                  offset="0%"
                                  stop-color="var(--color-primary-400)"
                                />
                                <stop
                                  offset="100%"
                                  stop-color="var(--color-accent-400)"
                                />
                              </linearGradient>
                              <filter id="glowSub">
                                <feGaussianBlur
                                  stdDeviation="1.5"
                                  result="blur"
                                />
                                <feMerge
                                  ><feMergeNode in="blur" /><feMergeNode
                                    in="SourceGraphic"
                                  /></feMerge
                                >
                              </filter>
                            </defs>

                            <!-- Grid lines -->
                            {#each [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as grade}
                              {@const gy =
                                40 - ((grade - chartD.minY) / subRange) * 40}
                              {#if gy >= 0 && gy <= 40}
                                <line
                                  x1="0"
                                  y1={gy}
                                  x2="100"
                                  y2={gy}
                                  stroke="var(--color-surface-700)"
                                  stroke-width="0.3"
                                  opacity="0.3"
                                />
                              {/if}
                            {/each}

                            <path
                              d={chartPath}
                              fill="none"
                              stroke="url(#lineGradDetailed)"
                              stroke-width="2"
                              stroke-linecap="round"
                              stroke-linejoin="round"
                              filter="url(#glowSub)"
                            />

                            <!-- Hover guide -->
                            {#if hoveredSubjectPoint !== null && chartD.points[hoveredSubjectPoint]}
                              {@const hp = chartD.points[hoveredSubjectPoint]}
                              <line
                                x1={hp.x}
                                y1="0"
                                x2={hp.x}
                                y2="40"
                                stroke="var(--color-primary-300)"
                                stroke-width="0.4"
                                stroke-dasharray="1.5 1.5"
                                opacity="0.7"
                              />
                              <circle
                                cx={hp.x}
                                cy={hp.y}
                                r="2.4"
                                fill="var(--color-primary-300)"
                                stroke="var(--color-surface-950)"
                                stroke-width="0.6"
                              />
                            {/if}

                            <!-- Tappable points: hover for details, tap to mark the grade -->
                            {#each chartD.points as p, idx (p.x)}
                              {@const g = chartGrades[idx]}
                              {#if g}
                                <g
                                  role="button"
                                  tabindex="0"
                                  aria-label="{g.CijferStr} op {formatDateShort(
                                    g.DatumIngevoerd,
                                  )}"
                                  class="cursor-pointer focus:outline-none"
                                  onpointerenter={() =>
                                    (hoveredSubjectPoint = idx)}
                                  onpointerleave={() =>
                                    (hoveredSubjectPoint = null)}
                                  onfocus={() => (hoveredSubjectPoint = idx)}
                                  onblur={() => (hoveredSubjectPoint = null)}
                                  onclick={() => focusGrade(g)}
                                  onkeydown={(e) => {
                                    if (e.key === "Enter" || e.key === " ") {
                                      e.preventDefault();
                                      focusGrade(g);
                                    }
                                  }}
                                >
                                  <circle
                                    cx={p.x}
                                    cy={p.y}
                                    r="4.5"
                                    fill="transparent"
                                  />
                                  <circle
                                    cx={p.x}
                                    cy={p.y}
                                    r={hoveredSubjectPoint === idx ? 2 : 1.1}
                                    fill={isVoldoende(g)
                                      ? "var(--color-primary-300)"
                                      : "var(--color-red-400)"}
                                    stroke="var(--color-surface-950)"
                                    stroke-width="0.5"
                                    class="transition-all duration-150"
                                  />
                                  {#if highlightedGradeId === g.CijferId}
                                    <circle
                                      cx={p.x}
                                      cy={p.y}
                                      r="2.2"
                                      fill="none"
                                      stroke="var(--color-accent-400)"
                                      stroke-width="0.7"
                                    />
                                  {/if}
                                </g>
                              {/if}
                            {/each}
                          </svg>

                          {#if hoveredSubjectPoint !== null && chartD.points[hoveredSubjectPoint]}
                            {@const hp = chartD.points[hoveredSubjectPoint]}
                            {@const hg = chartGrades[hoveredSubjectPoint]}
                            {#if hg}
                              {@const tipLeft = Math.min(
                                82,
                                Math.max(18, hp.x),
                              )}
                              {@const tipOffset =
                                hp.y < 12 ? "10px" : "calc(-100% - 8px)"}
                              <div
                                class="pointer-events-none absolute z-20 w-max max-w-[11rem] rounded-xl border border-white/10 bg-surface-950/95 px-2.5 py-2 shadow-xl backdrop-blur"
                                style="left: {tipLeft}%; top: {(hp.y / 40) *
                                  100}%; transform: translate(-50%, {tipOffset});"
                              >
                                <p
                                  class="max-w-[9rem] truncate text-[9px] font-black uppercase tracking-widest text-gray-400"
                                >
                                  {hg.CijferKolom?.KolomOmschrijving ??
                                    "Cijfer"}
                                </p>
                                <div class="mt-0.5 flex items-baseline gap-1.5">
                                  <span
                                    class="text-base font-black {gradeTextClass(
                                      hg,
                                      'text-primary-300',
                                    )}">{hg.CijferStr}</span
                                  >
                                  <span
                                    class="text-[9px] font-bold text-gray-500"
                                    >{formatDateShort(hg.DatumIngevoerd)}</span
                                  >
                                </div>
                                {#if hg.Weging}
                                  <p class="text-[9px] font-bold text-gray-500">
                                    Weging ×{hg.Weging}
                                  </p>
                                {/if}
                                <p
                                  class="mt-0.5 text-[8px] font-bold text-primary-300/80"
                                >
                                  Tik om het cijfer te markeren
                                </p>
                              </div>
                            {/if}
                          {/if}
                        </div>
                      </div>
                    {/if}
                  {/if}

                  <div class="space-y-2">
                    {#each subject.grades as grade (grade.CijferId)}
                      <div
                        class="p-3 rounded-xl border space-y-2 transition-colors duration-300 {highlightedGradeId ===
                        grade.CijferId
                          ? 'bg-primary-500/10 border-primary-400/50 ring-1 ring-primary-400/30'
                          : 'bg-surface-800/50 border-white/4'}"
                        data-grade-id={grade.CijferId}
                        role="presentation"
                        onpointerdown={(e) => openCardLongPress(e, grade)}
                        onpointermove={longPressMove}
                        onpointerup={longPressEnd}
                        onpointercancel={longPressEnd}
                        oncontextmenu={longPressContextMenu}
                      >
                        <div class="flex items-center justify-between gap-2">
                          <div class="min-w-0 flex-1">
                            <p class="text-sm text-gray-300 font-medium">
                              {grade.CijferKolom?.KolomOmschrijving ??
                                grade.CijferKolom?.KolomNaam ??
                                "Cijfer"}
                            </p>
                            <div
                              class="flex items-center gap-2 mt-0.5 flex-wrap"
                            >
                              {#if grade.DatumIngevoerd}
                                <span class="text-xs text-gray-600"
                                  >{formatDateShort(grade.DatumIngevoerd)}</span
                                >
                              {/if}
                              {#if grade.Docent}
                                <span class="text-xs text-gray-600"
                                  >• {formatTeacherName(grade.Docent)}</span
                                >
                              {/if}
                              {#if grade.Weging}
                                <span
                                  class="text-[10px] text-gray-600 bg-surface-700 px-1.5 py-0.5 rounded-md font-bold"
                                  >×{grade.Weging}</span
                                >
                              {/if}
                              {#if grade.hiddenSince}
                                <span
                                  class="text-[10px] font-bold text-amber-300 bg-amber-500/10 border border-amber-500/20 px-1.5 py-0.5 rounded-md"
                                  title="Magister geeft dit cijfer niet meer terug sinds {formatDateShort(
                                    grade.hiddenSince,
                                  )}. Het blijft hier staan tot {hiddenUntil(
                                    grade,
                                  )}.">Verborgen door school</span
                                >
                                <button
                                  type="button"
                                  class="text-[10px] font-bold text-red-400 hover:text-red-300 underline underline-offset-2"
                                  onclick={() => dropHiddenGrade(grade)}
                                  >Verwijderen</button
                                >
                              {/if}
                            </div>
                          </div>
                          <div class="flex items-center gap-2">
                            <!-- Weight bar -->
                            {#if grade.Weging}
                              <div
                                class="w-8 h-1.5 bg-surface-700 rounded-full overflow-hidden hidden sm:block"
                              >
                                <div
                                  class="h-full rounded-full bg-primary-500/50"
                                  style="width: {Math.min(
                                    100,
                                    (grade.Weging / 5) * 100,
                                  )}%"
                                ></div>
                              </div>
                            {/if}
                            <span
                              class="text-lg font-black {gradeTextClass(
                                grade,
                                'text-primary-400',
                              )}"
                            >
                              {grade.CijferStr}
                            </span>
                            {#if approxText(grade)}
                              <span
                                class="text-[10px] font-bold text-gray-500"
                                title="Geschat op basis van je lettertabel"
                                >{approxText(grade)}</span
                              >
                            {/if}
                          </div>
                        </div>
                        <div
                          class="flex items-center justify-between gap-3 pt-2 border-t border-white/5"
                        >
                          <div class="min-w-0">
                            <p class="text-xs font-bold text-gray-300">
                              Telt als SE
                            </p>
                            <p
                              class="text-[10px] text-gray-600 font-bold"
                              title={seReason(grade, seConfig())}
                            >
                              {seReason(grade, seConfig())}
                            </p>
                          </div>
                          <Switch
                            checked={isSchoolexamenGrade(grade, seConfig())}
                            onCheckedChange={(v) => setSeOverride(grade, v)}
                            ariaLabel="Telt als SE"
                          />
                        </div>
                      </div>
                    {/each}
                  </div>
                </div>
              {/if}
            </div>
          {/each}
        </div>

        <!-- SE/CE overview for exam-year subjects -->
        {#if subjects.some((s) => s.seCount > 0)}
          <div class="glass p-5 rounded-3xl border border-primary-500/20 mt-6">
            <div class="flex items-center gap-2 mb-4">
              <div
                class="w-7 h-7 rounded-lg bg-primary-500/15 flex items-center justify-center text-primary-400"
              >
                <svg
                  class="w-4 h-4"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  ><path
                    d="M9 3h6M10 3v4a2 2 0 0 1-2 2H5l7 12 7-12h-3a2 2 0 0 1-2-2V3"
                  /></svg
                >
              </div>
              <h3
                class="text-[11px] font-black text-white uppercase tracking-widest"
              >
                SE / CE Overzicht
              </h3>
              <span
                class="text-[9px] text-gray-600 font-bold uppercase tracking-wider ml-1"
                >Schoolexamen vs. totaal</span
              >
            </div>
            <div class="space-y-2">
              {#each subjects.filter((s) => s.seCount > 0) as s (s.name)}
                <div
                  class="flex items-center justify-between p-3 rounded-xl bg-surface-800/50 border border-white/5"
                >
                  <span class="text-xs font-bold text-gray-200">{s.name}</span>
                  <div class="flex items-center gap-4">
                    <div class="text-right">
                      <p
                        class="text-sm font-black {isVoldoende(s.seAvg)
                          ? 'text-primary-400'
                          : 'text-red-400'}"
                      >
                        {fmt(s.seAvg)}
                      </p>
                      <p
                        class="text-[8px] text-gray-600 font-black uppercase tracking-widest"
                      >
                        SE
                      </p>
                    </div>
                    <div class="text-right">
                      <p
                        class="text-sm font-black {isVoldoende(s.avg)
                          ? 'text-accent-400'
                          : 'text-red-400'}"
                      >
                        {fmt(s.avg)}
                      </p>
                      <p
                        class="text-[8px] text-gray-600 font-black uppercase tracking-widest"
                      >
                        Totaal
                      </p>
                    </div>
                  </div>
                </div>
              {/each}
            </div>
            <p class="text-[9px] text-gray-600 font-bold mt-3">
              SE-cijfers zijn onderdeel van het officiële PTA (schoolexamen) en
              wegen apart mee richting het examencijfer.
            </p>
          </div>
        {/if}

        <!-- ======= RECENT TAB ======= -->
      {:else if currentTab === "kaarten"}
        <CardAlbum
          cards={cardList}
          calm={cardIntensity === "uit"}
          hiddenCount={unopenedCards.length}
          onopen={openCards}
          onpack={openPack}
        />
      {:else if currentTab === "recent"}
        <!-- Date filter chips -->
        <div class="flex items-center gap-2">
          {#each [{ id: "today", label: "Vandaag" }, { id: "week", label: "Deze week" }, { id: "all", label: "Alles" }] as f}
            <Chip
              variant="filter"
              selected={recentFilter === f.id}
              onclick={() => (recentFilter = f.id as any)}
            >
              {f.label}
            </Chip>
          {/each}
          <span class="ml-auto text-xs text-gray-600 font-bold"
            >{getRecentGrades().length} cijfer{getRecentGrades().length !== 1
              ? "s"
              : ""}</span
          >
        </div>

        {#if getRecentGrades().length === 0}
          <div
            class="flex flex-col items-center justify-center py-20 text-center"
          >
            <svg
              class="w-12 h-12 text-gray-700 mb-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              ><circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" /></svg
            >
            <p class="text-gray-600 text-sm font-bold">
              Geen cijfers {recentFilter === "today"
                ? "vandaag"
                : recentFilter === "week"
                  ? "deze week"
                  : ""}
            </p>
          </div>
        {:else}
          <div class="space-y-2.5">
            {#each getRecentGrades() as grade (grade.CijferId)}
              {@const d = new Date(grade.DatumIngevoerd ?? "")}
              <div
                class="glass flex items-center justify-between p-4 rounded-2xl gap-3"
                role="presentation"
                onpointerdown={(e) => openCardLongPress(e, grade)}
                onpointermove={longPressMove}
                onpointerup={longPressEnd}
                onpointercancel={longPressEnd}
                oncontextmenu={longPressContextMenu}
              >
                <div class="flex items-center gap-3.5">
                  <div
                    class="w-12 h-12 rounded-2xl bg-surface-800 border border-surface-700/50 flex flex-col items-center justify-center shrink-0"
                  >
                    <span
                      class="text-[10px] text-gray-500 font-bold uppercase leading-none"
                      >{d.toLocaleDateString("nl-NL", { month: "short" })}</span
                    >
                    <span class="text-lg font-black text-gray-200 leading-tight"
                      >{d.getDate()}</span
                    >
                  </div>
                  <div>
                    <p class="text-sm font-bold text-gray-200">
                      {grade.Vak?.Omschrijving ?? "Onbekend"}
                    </p>
                    <p class="text-xs text-gray-600">
                      {grade.CijferKolom?.KolomOmschrijving ?? "Cijfer"}
                    </p>
                    {#if grade.Weging}
                      <span
                        class="text-[9px] text-gray-600 bg-surface-800 border border-surface-700/50 px-1.5 py-0.5 rounded-md font-bold"
                        >×{grade.Weging}</span
                      >
                    {/if}
                  </div>
                </div>
                <div class="flex flex-col items-end gap-1">
                  <span
                    class="text-2xl font-black {gradeTextClass(
                      grade,
                      'text-accent-400',
                    )}"
                  >
                    {grade.CijferStr}
                  </span>
                  {#if approxText(grade)}
                    <span
                      class="text-[10px] font-bold text-gray-500"
                      title="Geschat op basis van je lettertabel"
                      >{approxText(grade)}</span
                    >
                  {/if}
                  {#if grade.TeltMee === false}
                    <span
                      class="text-[9px] text-gray-600 font-bold bg-surface-800 px-1.5 py-0.5 rounded-md border border-surface-700/50"
                      >Telt niet mee</span
                    >
                  {/if}
                  {#if grade.hiddenSince}
                    <span
                      class="text-[9px] font-bold text-amber-300 bg-amber-500/10 border border-amber-500/20 px-1.5 py-0.5 rounded-md"
                      >Verborgen door school</span
                    >
                    <button
                      type="button"
                      class="text-[10px] font-bold text-red-400 hover:text-red-300 underline underline-offset-2"
                      onclick={() => dropHiddenGrade(grade)}>Verwijderen</button
                    >
                  {/if}
                </div>
              </div>
            {/each}
          </div>
        {/if}

        <!-- ======= ANALYTISCH TAB ======= -->
      {:else if currentTab === "analytisch"}
        <div class="space-y-6 pb-10">
          <!-- Overall stats cards -->
          {#if subjects.length > 0}
            {@const validSubs = subjects.filter((s: any) => s.avg > 0)}
            {@const overallAvg2 =
              validSubs.length > 0
                ? validSubs.reduce((a: number, b: any) => a + b.avg, 0) /
                  validSubs.length
                : 0}
            <div class="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div
                class="glass rounded-2xl p-4 flex flex-col items-center justify-center border border-white/5"
              >
                <p
                  class="text-[8px] text-gray-500 font-black uppercase tracking-widest"
                >
                  Totaal Gem.
                </p>
                <span
                  class="text-2xl font-black {isVoldoende(overallAvg2)
                    ? 'text-accent-400'
                    : 'text-red-400'}">{fmt(overallAvg2)}</span
                >
              </div>
              <div
                class="glass rounded-2xl p-4 flex flex-col items-center justify-center border border-white/5"
              >
                <p
                  class="text-[8px] text-gray-500 font-black uppercase tracking-widest"
                >
                  Mediaan
                </p>
                <span class="text-2xl font-black text-gray-300"
                  >{overallStats().median.toFixed(1)}</span
                >
              </div>
              <div
                class="glass rounded-2xl p-4 flex flex-col items-center justify-center border border-white/5"
              >
                <p
                  class="text-[8px] text-gray-500 font-black uppercase tracking-widest"
                >
                  Std Deviatie
                </p>
                <span class="text-2xl font-black text-gray-300"
                  >{overallStats().stdDev.toFixed(2)}</span
                >
              </div>
              <div
                class="glass rounded-2xl p-4 flex flex-col items-center justify-center border border-white/5"
              >
                <p
                  class="text-[8px] text-gray-500 font-black uppercase tracking-widest"
                >
                  Cijfers
                </p>
                <span class="text-2xl font-black text-gray-300"
                  >{allGradeValues().length}</span
                >
              </div>
            </div>
          {/if}

          <!-- Pass/Fail donut -->
          <div class="glass rounded-3xl p-5 border border-white/5">
            <div class="flex items-baseline justify-between mb-4">
              <h3
                class="text-[10px] font-black text-gray-500 uppercase tracking-widest"
              >
                Slagingspercentage
              </h3>
              {#if resultFilter}
                <button
                  type="button"
                  onclick={() => {
                    resultFilter = null;
                    selectedBucket = null;
                  }}
                  class="text-[9px] font-bold text-gray-500 underline underline-offset-2 hover:text-gray-300"
                >
                  Filter wissen
                </button>
              {/if}
            </div>
            {#if passFailCount().total > 0}
              {@const pf = passFailCount()}
              {@const pctVal = (pf.passing / pf.total) * 100}
              {@const centerPct =
                resultFilter === "fail" ? 100 - pctVal : pctVal}
              <div class="flex flex-wrap items-center justify-center gap-8">
                <div class="relative w-28 h-28">
                  <svg viewBox="0 0 36 36" class="w-full h-full -rotate-90">
                    <circle
                      cx="18"
                      cy="18"
                      r="15.9"
                      fill="none"
                      stroke="var(--color-surface-800)"
                      stroke-width="3"
                    />
                    <g
                      role="button"
                      tabindex="0"
                      aria-label="Filter op voldoende cijfers"
                      aria-pressed={resultFilter === "pass"}
                      class="cursor-pointer focus:outline-none"
                      onclick={() => toggleResultFilter("pass")}
                      onkeydown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          toggleResultFilter("pass");
                        }
                      }}
                    >
                      <title>Voldoende: {pf.passing}</title>
                      <circle
                        cx="18"
                        cy="18"
                        r="15.9"
                        fill="none"
                        stroke="var(--color-accent-400)"
                        stroke-width="3"
                        stroke-dasharray="{pctVal} {100 - pctVal}"
                        stroke-linecap="round"
                        class="transition-all duration-300 drop-shadow-[0_0_8px_rgba(168,85,247,0.4)] {resultFilter ===
                        'fail'
                          ? 'opacity-30'
                          : 'hover:brightness-125'}"
                      />
                    </g>
                    <g
                      role="button"
                      tabindex="0"
                      aria-label="Filter op onvoldoende cijfers"
                      aria-pressed={resultFilter === "fail"}
                      class="cursor-pointer focus:outline-none"
                      onclick={() => toggleResultFilter("fail")}
                      onkeydown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          toggleResultFilter("fail");
                        }
                      }}
                    >
                      <title>Onvoldoende: {pf.failing}</title>
                      <circle
                        cx="18"
                        cy="18"
                        r="15.9"
                        fill="none"
                        stroke="var(--color-red-500)"
                        stroke-width="3"
                        stroke-dasharray="{100 - pctVal} {pctVal}"
                        stroke-dashoffset={-pctVal}
                        stroke-linecap="round"
                        class="transition-all duration-300 {resultFilter ===
                        'pass'
                          ? 'opacity-30'
                          : 'hover:brightness-125'}"
                      />
                    </g>
                  </svg>
                  <div
                    class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center"
                  >
                    <span
                      class="text-2xl font-black text-white"
                      data-donut-center>{Math.round(centerPct)}%</span
                    >
                    <span
                      class="text-[8px] font-black uppercase tracking-widest text-gray-500"
                      >{resultFilter === "fail"
                        ? "onvoldoende"
                        : "voldoende"}</span
                    >
                  </div>
                </div>
                <div class="space-y-1.5">
                  <button
                    type="button"
                    aria-pressed={resultFilter === "pass"}
                    onclick={() => toggleResultFilter("pass")}
                    class="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors {resultFilter ===
                    'pass'
                      ? 'bg-white/10 ring-1 ring-white/15'
                      : 'hover:bg-white/5'}"
                  >
                    <span
                      class="w-3 h-3 rounded-full bg-accent-400 {resultFilter ===
                      'fail'
                        ? 'opacity-30'
                        : ''}"
                    ></span>
                    <span class="text-xs text-gray-400"
                      >Voldoende: <strong class="text-white"
                        >{pf.passing}</strong
                      ></span
                    >
                  </button>
                  <button
                    type="button"
                    aria-pressed={resultFilter === "fail"}
                    onclick={() => toggleResultFilter("fail")}
                    class="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors {resultFilter ===
                    'fail'
                      ? 'bg-white/10 ring-1 ring-white/15'
                      : 'hover:bg-white/5'}"
                  >
                    <span
                      class="w-3 h-3 rounded-full bg-red-500 {resultFilter ===
                      'pass'
                        ? 'opacity-30'
                        : ''}"
                    ></span>
                    <span class="text-xs text-gray-400"
                      >Onvoldoende: <strong class="text-white"
                        >{pf.failing}</strong
                      ></span
                    >
                  </button>
                  <p class="px-2 text-[9px] font-bold text-gray-600">
                    Tik op een segment om te filteren
                  </p>
                </div>
              </div>
            {:else}
              <p class="text-center text-xs text-gray-600 py-6">
                Nog geen cijfers om te vergelijken.
              </p>
            {/if}
          </div>

          <!-- Grade distribution histogram -->
          <div class="glass rounded-3xl p-5 border border-white/5">
            <div class="flex items-baseline justify-between mb-4 gap-3">
              <h3
                class="text-[10px] font-black text-gray-500 uppercase tracking-widest"
              >
                Cijferverdeling
                {resultFilter === "pass"
                  ? "(Voldoende)"
                  : resultFilter === "fail"
                    ? "(Onvoldoende)"
                    : "(Alle vakken)"}
              </h3>
              <span class="text-[9px] text-gray-600 font-bold shrink-0"
                >{filteredAnalyticsGrades.length} cijfers</span
              >
            </div>
            {#if analyticsGrades.length === 0}
              <p class="text-center text-xs text-gray-600 py-6">
                Nog geen cijfers om te verdelen.
              </p>
            {:else}
              <div class="space-y-2">
                {#each analyticsDistribution as bucket (bucket.label)}
                  <button
                    type="button"
                    data-bucket={bucket.label}
                    disabled={bucket.count === 0}
                    aria-pressed={selectedBucket === bucket.label}
                    onclick={() => selectBucket(bucket.label)}
                    class="w-full flex items-center gap-2 group rounded-lg px-1 py-0.5 text-left transition-colors disabled:cursor-default disabled:opacity-40 {selectedBucket ===
                    bucket.label
                      ? 'bg-primary-500/10 ring-1 ring-primary-500/30'
                      : 'hover:bg-white/5'}"
                  >
                    <span
                      class="text-[9px] font-black text-gray-500 w-8 text-right shrink-0"
                      >{bucket.label}</span
                    >
                    <div
                      class="flex-1 h-6 bg-surface-800 rounded-full overflow-hidden relative border border-surface-700/20"
                    >
                      <div
                        class="h-full rounded-full transition-all duration-700 group-hover:brightness-125 {parseInt(
                          bucket.label,
                        ) >= passLimit
                          ? 'bg-gradient-to-r from-primary-500 to-accent-400'
                          : 'bg-gradient-to-r from-red-500 to-red-400'}"
                        style="width: {Math.max(
                          bucket.pct,
                          bucket.count > 0 ? 4 : 0,
                        )}%"
                      ></div>
                      {#if bucket.count > 0}
                        <span
                          class="absolute inset-0 flex items-center justify-start pl-3 text-[10px] font-black text-white drop-shadow-lg"
                          >{bucket.count}</span
                        >
                      {/if}
                    </div>
                    <span
                      class="text-[10px] font-black text-gray-400 w-5 text-left shrink-0"
                      >{bucket.count}</span
                    >
                  </button>
                {/each}
              </div>

              {#if selectedBucket && gradesForBucket(selectedBucket).length > 0}
                <div
                  class="mt-4 rounded-2xl border border-primary-500/20 bg-surface-900/60 p-3"
                  data-bucket-detail={selectedBucket}
                >
                  <div class="mb-2 flex items-center justify-between">
                    <p
                      class="text-[9px] font-black uppercase tracking-widest text-primary-300"
                    >
                      Cijfers {selectedBucket}
                    </p>
                    <button
                      type="button"
                      onclick={() => (selectedBucket = null)}
                      aria-label="Sluit details"
                      class="rounded-md p-1 text-gray-600 transition-colors hover:bg-white/5 hover:text-gray-300"
                    >
                      <svg
                        class="h-3.5 w-3.5"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2.5"
                        ><path d="M18 6 6 18M6 6l12 12" /></svg
                      >
                    </button>
                  </div>
                  <div class="space-y-1">
                    {#each gradesForBucket(selectedBucket) as row (row.grade.CijferId)}
                      <button
                        type="button"
                        onclick={() => focusSubject(row.subject)}
                        class="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-white/5"
                      >
                        <span class="min-w-0 flex-1">
                          <span
                            class="block truncate text-[11px] font-bold text-gray-300"
                            >{row.subject}</span
                          >
                          <span class="block truncate text-[9px] text-gray-600"
                            >{row.grade.CijferKolom?.KolomOmschrijving ??
                              "Cijfer"} ·
                            {formatDateShort(row.grade.DatumIngevoerd)}</span
                          >
                        </span>
                        <span
                          class="text-sm font-black {gradeTextClass(
                            row.grade,
                            'text-primary-300',
                          )}">{row.grade.CijferStr}</span
                        >
                        <svg
                          class="h-3 w-3 shrink-0 text-gray-600"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2.5"><path d="m9 18 6-6-6-6" /></svg
                        >
                      </button>
                    {/each}
                  </div>
                </div>
              {/if}

              {#if filteredAnalyticsGrades.length === 0}
                <p class="mt-4 text-center text-[10px] font-bold text-gray-600">
                  Geen cijfers in deze selectie.
                </p>
              {/if}
            {/if}
          </div>

          <!-- Subject comparison radar (simplified bar chart) -->
          <div class="glass rounded-3xl p-5 border border-white/5">
            <div class="flex items-center justify-between mb-4">
              <h3
                class="text-[10px] font-black text-gray-500 uppercase tracking-widest"
              >
                Vakken Vergelijken
              </h3>
              <span class="text-[9px] text-gray-600 font-bold"
                >{subjects.filter((s: any) => s.avg > 0).length} vakken</span
              >
            </div>
            <div class="space-y-2 max-h-64 overflow-y-auto pr-1">
              {#each [...subjects]
                .filter((s: any) => s.avg > 0)
                .sort((a: any, b: any) => b.avg - a.avg) as subject, idx (subject.name)}
                <button
                  type="button"
                  onclick={() => focusSubject(subject.name)}
                  title="Bekijk {subject.name}"
                  class="w-full flex items-center gap-3 rounded-xl px-2 py-1 -mx-2 text-left transition-colors hover:bg-white/5 focus:outline-none focus-visible:ring-1 focus-visible:ring-primary-500/50"
                >
                  <span class="text-[9px] font-black text-gray-500 w-5 shrink-0"
                    >{idx + 1}.</span
                  >
                  <span
                    class="text-[11px] font-bold text-gray-300 w-24 shrink-0 truncate"
                    >{subject.name}</span
                  >
                  <div
                    class="flex-1 h-4 bg-surface-800 rounded-full overflow-hidden relative"
                  >
                    <div
                      class="h-full rounded-full transition-all duration-700 {isVoldoende(
                        subject.avg,
                      )
                        ? 'bg-gradient-to-r from-primary-600 to-accent-400'
                        : 'bg-gradient-to-r from-red-600 to-red-400'}"
                      style="width: {(subject.avg / 10) * 100}%"
                    ></div>
                    <span
                      class="absolute inset-0 flex items-center justify-end pr-2 text-[8px] font-black text-white/80"
                    >
                      {fmt(subject.avg)}
                    </span>
                  </div>
                  <svg
                    class="h-3 w-3 shrink-0 text-gray-600"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2.5"><path d="m9 18 6-6-6-6" /></svg
                  >
                </button>
              {/each}
            </div>
          </div>

          <!-- Best/Worst subjects -->
          <div class="grid grid-cols-2 gap-3">
            <button
              type="button"
              disabled={!bestSubject}
              onclick={() => bestSubject && focusSubject(bestSubject.name)}
              class="glass rounded-3xl p-5 border border-emerald-500/20 text-left transition-colors hover:border-emerald-400/40 hover:bg-emerald-500/5 disabled:cursor-default"
            >
              <div class="flex items-center gap-2 mb-3">
                <Icon name="trophy" size={18} class="text-emerald-400" />
                <h3
                  class="text-[10px] font-black text-emerald-400 uppercase tracking-widest"
                >
                  Beste Vak
                </h3>
              </div>
              {#if bestSubject}
                <p class="text-lg font-black text-white">{bestSubject.name}</p>
                <p class="text-2xl font-black text-emerald-400 mt-1">
                  {fmt(bestSubject.avg)}
                </p>
                <span
                  class="mt-2 block text-[9px] font-bold text-emerald-400/70"
                  >Bekijk vak →</span
                >
              {:else}
                <p class="text-xs text-gray-600">Nog geen data</p>
              {/if}
            </button>
            <button
              type="button"
              disabled={!worstSubject}
              onclick={() => worstSubject && focusSubject(worstSubject.name)}
              class="glass rounded-3xl p-5 border border-red-500/20 text-left transition-colors hover:border-red-400/40 hover:bg-red-500/5 disabled:cursor-default"
            >
              <div class="flex items-center gap-2 mb-3">
                <Icon name="alert" size={18} class="text-red-400" />
                <h3
                  class="text-[10px] font-black text-red-400 uppercase tracking-widest"
                >
                  Zwakste Vak
                </h3>
              </div>
              {#if worstSubject}
                <p class="text-lg font-black text-white">{worstSubject.name}</p>
                <p class="text-2xl font-black text-red-400 mt-1">
                  {fmt(worstSubject.avg)}
                </p>
                <span class="mt-2 block text-[9px] font-bold text-red-400/70"
                  >Bekijk vak →</span
                >
              {:else}
                <p class="text-xs text-gray-600">Nog geen data</p>
              {/if}
            </button>
          </div>

          <!-- Trend analysis -->
          <div class="glass rounded-3xl p-5 border border-white/5">
            <h3
              class="text-[10px] font-black text-gray-500 uppercase tracking-widest mb-4"
            >
              Trend Analyse
            </h3>
            <div class="space-y-3">
              {#each [...subjects]
                .filter((s: any) => s.avg > 0)
                .sort((a: any, b: any) => Math.abs(getTrendDirection(b.validGrades.map((g: any) => g.value))) - Math.abs(getTrendDirection(a.validGrades.map((g: any) => g.value)))) as subject (subject.name)}
                {@const vals = subject.validGrades.map((g: any) => g.value)}
                {@const dir = getTrendDirection(vals)}
                {#if dir !== 0}
                  <button
                    type="button"
                    onclick={() => focusSubject(subject.name)}
                    title="Bekijk {subject.name}"
                    class="w-full flex items-center justify-between gap-3 p-3 rounded-xl bg-surface-800/50 border border-white/5 text-left transition-colors hover:bg-surface-800/80 hover:border-white/10 focus:outline-none focus-visible:ring-1 focus-visible:ring-primary-500/50"
                  >
                    <div class="flex min-w-0 items-center gap-3">
                      <Icon
                        name={dir > 0 ? "trend-up" : "trend-down"}
                        size={18}
                        class={dir > 0 ? "text-emerald-400" : "text-red-400"}
                      />
                      <div class="min-w-0">
                        <p class="truncate text-sm font-bold text-gray-200">
                          {subject.name}
                        </p>
                        <p class="text-[9px] text-gray-600">
                          {getTrendLabel(dir)}
                        </p>
                      </div>
                    </div>
                    <div class="flex shrink-0 items-center gap-2">
                      <div class="text-right">
                        <p
                          class="text-lg font-black {isVoldoende(subject.avg)
                            ? 'text-accent-400'
                            : 'text-red-400'}"
                        >
                          {fmt(subject.avg)}
                        </p>
                        <p class="text-[9px] text-gray-600">
                          {vals.length} cijfers
                        </p>
                      </div>
                      <svg
                        class="h-3 w-3 text-gray-600"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2.5"><path d="m9 18 6-6-6-6" /></svg
                      >
                    </div>
                  </button>
                {/if}
              {/each}
              {#if [...subjects]
                .filter((s: any) => s.avg > 0)
                .every((s: any) => getTrendDirection(s.validGrades.map((g: any) => g.value)) === 0)}
                <p class="text-center text-xs text-gray-600 py-4">
                  Nog niet genoeg data voor trendanalyse (min. 3 cijfers per
                  vak)
                </p>
              {/if}
            </div>
          </div>
        </div>

        <!-- ======= TOOLS TAB ======= -->
      {:else if currentTab === "tools"}
        <div class="space-y-8 pb-10">
          <!-- Calculator -->
          <div>
            <div class="flex flex-wrap items-center gap-3 mb-4">
              <div
                class="w-8 h-8 rounded-xl bg-primary-500/15 flex items-center justify-center text-primary-400 shrink-0"
              >
                <svg
                  class="w-4 h-4"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  ><rect width="16" height="20" x="4" y="2" rx="2" /><path
                    d="M8 10h8M8 14h8M8 18h8M8 6h8"
                  /></svg
                >
              </div>
              <h2
                class="text-xl font-black text-white italic tracking-tighter flex-1 min-w-[100px]"
              >
                Calculator
              </h2>
              <!-- Mode selector – M3 wrap: wraps to next line on phones -->
              <div
                class="flex flex-wrap items-center bg-surface-800 rounded-xl p-1 gap-1 border border-white/5 w-full sm:w-auto"
              >
                <Chip
                  variant="filter"
                  selected={calcModeAdvanced === "basic"}
                  onclick={() => {
                    calcModeAdvanced = "basic";
                    calcMode = "forward";
                  }}
                  class="shrink-0 whitespace-nowrap">Basis</Chip
                >
                <Chip
                  variant="filter"
                  selected={calcModeAdvanced === "prediction"}
                  onclick={() => (calcModeAdvanced = "prediction")}
                  class="shrink-0 whitespace-nowrap">Voorspelling</Chip
                >
                <Chip
                  variant="filter"
                  selected={calcModeAdvanced === "targets"}
                  onclick={() => (calcModeAdvanced = "targets")}
                  class="shrink-0 whitespace-nowrap">Doelen</Chip
                >
              </div>
            </div>

            <div class="glass p-5 rounded-3xl space-y-5">
              <!-- Subject select -->
              <div>
                <label
                  for="calcSubject"
                  class="block text-[10px] text-gray-500 font-black uppercase tracking-widest mb-1.5"
                  >Kies een vak</label
                >
                <select
                  id="calcSubject"
                  bind:value={calcSubjectName}
                  class="w-full bg-surface-800 border border-surface-600/50 rounded-xl px-4 py-2.5 text-sm text-gray-200 focus:outline-none focus:border-primary-500"
                >
                  <option value="">Selecteer vak...</option>
                  {#each subjects as s}
                    <option value={s.name}
                      >{s.name} (Gem: {(s.avg || 0).toFixed(2)})</option
                    >
                  {/each}
                </select>
              </div>

              {#if calcSubjectName}
                {@const s = subjects.find((x) => x.name === calcSubjectName)}
                {#if s}
                  <!-- ===== BASIC MODE ===== -->
                  {#if calcModeAdvanced === "basic"}
                    {#if calcMode === "forward"}
                      <!-- FORWARD MODE: target avg → required grade -->
                      <!-- Target + Weight inputs -->
                      <div class="grid grid-cols-2 gap-4">
                        <div
                          class="bg-surface-800/40 border border-white/5 rounded-2xl p-3"
                        >
                          <label
                            for="calcTargetAvg"
                            class="block text-[9px] text-gray-500 font-black uppercase tracking-widest mb-2 text-center"
                            >Doelgemiddelde</label
                          >
                          <input
                            id="calcTargetAvg"
                            type="number"
                            step="0.1"
                            min="1"
                            max="10"
                            bind:value={calcTargetAvg}
                            class="w-full bg-surface-900 border border-primary-500/20 rounded-xl px-3 py-2 text-base font-black text-center text-primary-400 focus:outline-none focus:border-primary-500 transition-all"
                          />
                        </div>
                        <div
                          class="bg-surface-800/40 border border-white/5 rounded-2xl p-3"
                        >
                          <label
                            for="calcWeight"
                            class="block text-[9px] text-gray-500 font-black uppercase tracking-widest mb-2 text-center"
                            >Toets weging (×{calcWeight})</label
                          >
                          <div class="flex items-center gap-2 px-1">
                            <input
                              id="calcWeight"
                              type="range"
                              min="1"
                              max="5"
                              step="1"
                              bind:value={calcWeight}
                              class="flex-1 accent-primary-500"
                            />
                          </div>
                        </div>
                      </div>

                      <!-- Required grade result – M3 responsive: prevent clipping on small screens -->
                      <div class="relative group">
                        <div
                          class="absolute -inset-0.5 bg-gradient-to-r from-primary-500 to-accent-500 rounded-3xl blur opacity-20 group-hover:opacity-40 transition duration-1000"
                        ></div>
                        <div
                          class="relative bg-surface-900 border border-white/10 rounded-3xl p-4 sm:p-6 flex flex-col items-center justify-center shadow-2xl overflow-visible min-w-0"
                        >
                          <p
                            class="text-[10px] text-gray-500 font-black uppercase tracking-[0.2em] mb-1 text-center"
                          >
                            Cijfer nodig voor een {calcTargetAvg.toFixed(1)}
                          </p>
                          <span
                            class="text-5xl sm:text-6xl font-black text-transparent bg-clip-text bg-gradient-to-br from-white via-primary-400 to-accent-400 italic tracking-tighter drop-shadow-sm leading-none text-center max-w-full break-words"
                          >
                            {getRequiredGrade(s)}
                          </span>
                        </div>
                      </div>

                      <!-- Progress bar: current → predicted -->
                      <div class="space-y-2">
                        <div
                          class="flex items-center justify-between text-[10px] font-black uppercase tracking-widest"
                        >
                          <span class="text-gray-500"
                            >Huidig: <span class="text-gray-300"
                              >{fmt(s.avg)}</span
                            ></span
                          >
                          <span class="text-gray-500"
                            >Voorspeld: <span
                              class={parseFloat(getPredictedAverage(s)) >=
                              passLimit
                                ? "text-accent-400"
                                : "text-red-400"}>{getPredictedAverage(s)}</span
                            ></span
                          >
                        </div>
                        <div
                          class="relative h-2 bg-surface-800 rounded-full overflow-hidden border border-surface-700/50"
                        >
                          <div
                            class="h-full rounded-full transition-all duration-500 {parseFloat(
                              getPredictedAverage(s),
                            ) >= passLimit
                              ? 'bg-gradient-to-r from-primary-600 to-accent-400'
                              : 'bg-gradient-to-r from-red-600 to-red-400'}"
                            style="width: {getProgressPercent(s)}%"
                          ></div>
                          <div
                            class="absolute top-0 bottom-0 w-0.5 bg-white/80"
                            style="left: calc({pct(s.avg)}% - 1px)"
                            title="Huidig: {fmt(s.avg)}"
                          ></div>
                        </div>

                        <div
                          class="grid grid-cols-2 gap-4 mt-4 pt-2 border-t border-white/5"
                        >
                          <div
                            class="bg-surface-800/30 rounded-2xl p-4 flex flex-col items-center justify-center"
                          >
                            <span
                              class="text-3xl font-black italic tracking-tighter drop-shadow-md {parseFloat(
                                getPredictedAverage(s),
                              ) >= passLimit
                                ? 'text-white'
                                : 'text-red-400'}"
                            >
                              {getPredictedAverage(s)}
                            </span>
                            <p
                              class="text-[8px] text-gray-500 font-black uppercase tracking-widest mt-1 text-center"
                            >
                              Nieuw Vak Gem.
                            </p>
                          </div>
                          <div
                            class="bg-surface-800/30 rounded-2xl p-4 flex flex-col items-center justify-center shadow-inner"
                          >
                            <span
                              class="text-3xl font-black italic tracking-tighter drop-shadow-md text-primary-300"
                            >
                              {getNewOverallAverage(s)}
                            </span>
                            <p
                              class="text-[8px] text-gray-500 font-black uppercase tracking-widest mt-1 text-center"
                            >
                              Nieuw Totaal Gem.
                            </p>
                          </div>
                        </div>
                      </div>

                      <div class="h-px bg-surface-700/40"></div>

                      <!-- Simulation grades -->
                      <div class="space-y-3">
                        <div class="flex items-center justify-between">
                          <span
                            class="text-[10px] text-gray-500 font-black uppercase tracking-widest"
                            >Simulatie Cijfers</span
                          >
                          <div class="flex items-center gap-3">
                            <label
                              class="flex items-center gap-1.5 text-[10px] text-gray-500 font-bold cursor-pointer"
                            >
                              <input
                                type="checkbox"
                                bind:checked={includeSimInAvg}
                                class="accent-primary-500 rounded"
                              />
                              Meenemen in gem.
                            </label>
                            <Button
                              variant="text"
                              onclick={addSimulationGrade}
                              class="px-3"
                            >
                              <svg
                                class="w-3 h-3"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="3"
                                ><path d="M12 5v14M5 12h14" /></svg
                              >
                              Voeg toe
                            </Button>
                          </div>
                        </div>
                        <div class="space-y-2">
                          {#each simulationGrades as sim, idx}
                            <div class="flex items-center gap-2.5">
                              <div class="flex-1 grid grid-cols-2 gap-2">
                                <div>
                                  <label
                                    for="simCijfer{idx}"
                                    class="text-[9px] text-gray-600 font-black uppercase block mb-0.5"
                                    >Cijfer</label
                                  >
                                  <input
                                    id="simCijfer{idx}"
                                    type="number"
                                    step="0.1"
                                    min="1"
                                    max="10"
                                    bind:value={sim.value}
                                    class="w-full bg-surface-800 border border-surface-700 rounded-lg px-2 py-1.5 text-sm text-white font-bold focus:outline-none focus:border-primary-500"
                                  />
                                </div>
                                <div>
                                  <label
                                    for="simWeging{idx}"
                                    class="text-[9px] text-gray-600 font-black uppercase block mb-0.5"
                                    >Weging</label
                                  >
                                  <input
                                    id="simWeging{idx}"
                                    type="number"
                                    step="1"
                                    min="1"
                                    bind:value={sim.weight}
                                    class="w-full bg-surface-800 border border-surface-700 rounded-lg px-2 py-1.5 text-sm text-white font-bold focus:outline-none focus:border-primary-500"
                                  />
                                </div>
                              </div>
                              <IconButton
                                onclick={() => removeSimulationGrade(idx)}
                                aria-label="Verwijder"
                                class="text-red-500! hover:bg-red-500/10! mt-4"
                              >
                                <svg
                                  class="w-4 h-4"
                                  viewBox="0 0 24 24"
                                  fill="none"
                                  stroke="currentColor"
                                  stroke-width="2.5"
                                  ><path
                                    d="M3 6h18m-2 0v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6m3 0V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"
                                  /></svg
                                >
                              </IconButton>
                            </div>
                          {/each}
                        </div>
                      </div>
                    {:else}
                      <!-- REVERSE MODE: expected grade → resulting average -->
                      <div class="grid grid-cols-2 gap-4">
                        <div
                          class="bg-surface-800/40 border border-white/5 rounded-2xl p-3"
                        >
                          <label
                            for="calcExpectedGrade"
                            class="block text-[9px] text-gray-500 font-black uppercase tracking-widest mb-2 text-center"
                            >Verwacht cijfer</label
                          >
                          <input
                            id="calcExpectedGrade"
                            type="number"
                            step="0.1"
                            min="1"
                            max="10"
                            bind:value={calcExpectedGrade}
                            class="w-full bg-surface-900 border border-primary-500/20 rounded-xl px-3 py-2 text-base font-black text-center text-primary-400 focus:outline-none focus:border-primary-500 transition-all"
                          />
                        </div>
                        <div
                          class="bg-surface-800/40 border border-white/5 rounded-2xl p-3"
                        >
                          <label
                            for="calcWeightRev"
                            class="block text-[9px] text-gray-500 font-black uppercase tracking-widest mb-2 text-center"
                            >Toets weging (×{calcWeight})</label
                          >
                          <div class="flex items-center gap-2 px-1">
                            <input
                              id="calcWeightRev"
                              type="range"
                              min="1"
                              max="5"
                              step="1"
                              bind:value={calcWeight}
                              class="flex-1 accent-primary-500"
                            />
                          </div>
                        </div>
                      </div>

                      <!-- Result: new average -->
                      <div class="relative group">
                        <div
                          class="absolute -inset-0.5 bg-gradient-to-r from-accent-500 to-primary-500 rounded-3xl blur opacity-20 group-hover:opacity-40 transition duration-1000"
                        ></div>
                        <div
                          class="relative bg-surface-900 border border-white/10 rounded-3xl p-6 flex flex-col items-center justify-center shadow-2xl"
                        >
                          <p
                            class="text-[10px] text-gray-500 font-black uppercase tracking-[0.2em] mb-1"
                          >
                            Gemiddelde na een {calcExpectedGrade.toFixed(1)}
                          </p>
                          <span
                            class="text-6xl font-black italic tracking-tighter drop-shadow-sm {parseFloat(
                              getAverageForGrade(s),
                            ) >= passLimit
                              ? 'text-transparent bg-clip-text bg-gradient-to-br from-white via-accent-400 to-primary-400'
                              : 'text-red-400'}"
                          >
                            {getAverageForGrade(s)}
                          </span>
                        </div>
                      </div>

                      <!-- Progress bar: current → new average -->
                      <div class="space-y-2">
                        <div
                          class="flex items-center justify-between text-[10px] font-black uppercase tracking-widest"
                        >
                          <span class="text-gray-500"
                            >Huidig: <span class="text-gray-300"
                              >{fmt(s.avg)}</span
                            ></span
                          >
                          <span class="text-gray-500"
                            >Nieuw: <span
                              class={parseFloat(getAverageForGrade(s)) >=
                              passLimit
                                ? "text-accent-400"
                                : "text-red-400"}>{getAverageForGrade(s)}</span
                            ></span
                          >
                        </div>
                        <div
                          class="relative h-2 bg-surface-800 rounded-full overflow-hidden border border-surface-700/50"
                        >
                          <div
                            class="h-full rounded-full transition-all duration-500 {parseFloat(
                              getAverageForGrade(s),
                            ) >= passLimit
                              ? 'bg-gradient-to-r from-accent-600 to-primary-400'
                              : 'bg-gradient-to-r from-red-600 to-red-400'}"
                            style="width: {pct(
                              parseFloat(getAverageForGrade(s)),
                            )}%"
                          ></div>
                          <div
                            class="absolute top-0 bottom-0 w-0.5 bg-white/80"
                            style="left: calc({pct(s.avg)}% - 1px)"
                            title="Huidig: {fmt(s.avg)}"
                          ></div>
                        </div>

                        <div
                          class="grid grid-cols-2 gap-4 mt-4 pt-2 border-t border-white/5"
                        >
                          <div
                            class="bg-surface-800/30 rounded-2xl p-4 flex flex-col items-center justify-center"
                          >
                            <span
                              class="text-3xl font-black italic tracking-tighter drop-shadow-md {parseFloat(
                                getAverageForGrade(s),
                              ) >= passLimit
                                ? 'text-white'
                                : 'text-red-400'}"
                            >
                              {getAverageForGrade(s)}
                            </span>
                            <p
                              class="text-[8px] text-gray-500 font-black uppercase tracking-widest mt-1 text-center"
                            >
                              Nieuw Vak Gem.
                            </p>
                          </div>
                          <div
                            class="bg-surface-800/30 rounded-2xl p-4 flex flex-col items-center justify-center shadow-inner"
                          >
                            <span
                              class="text-3xl font-black italic tracking-tighter drop-shadow-md text-primary-300"
                            >
                              {getNewOverallForGrade(s)}
                            </span>
                            <p
                              class="text-[8px] text-gray-500 font-black uppercase tracking-widest mt-1 text-center"
                            >
                              Nieuw Totaal Gem.
                            </p>
                          </div>
                        </div>
                      </div>
                    {/if}
                    <!-- END BASIC MODE -->

                    <!-- ===== PREDICTION MODE ===== -->
                  {:else if calcModeAdvanced === "prediction"}
                    <div class="space-y-4">
                      <div
                        class="bg-surface-800/30 rounded-2xl p-4 border border-white/5"
                      >
                        <p
                          class="text-[9px] text-gray-500 font-black uppercase tracking-widest mb-2"
                        >
                          Huidig gemiddelde
                        </p>
                        <p
                          class="text-3xl font-black {isVoldoende(s.avg)
                            ? 'text-accent-400'
                            : 'text-red-400'}"
                        >
                          {fmt(s.avg)}
                        </p>
                      </div>

                      <div class="grid grid-cols-2 gap-4">
                        <div
                          class="bg-surface-800/40 border border-white/5 rounded-2xl p-3"
                        >
                          <label
                            for="predictRemainingTests"
                            class="block text-[9px] text-gray-500 font-black uppercase tracking-widest mb-2 text-center"
                            >Resterende toetsen</label
                          >
                          <input
                            id="predictRemainingTests"
                            type="number"
                            min="1"
                            max="20"
                            bind:value={predictRemainingTests}
                            class="w-full bg-surface-900 border border-primary-500/20 rounded-xl px-3 py-2 text-base font-black text-center text-primary-400 focus:outline-none focus:border-primary-500 transition-all"
                          />
                        </div>
                        <div
                          class="bg-surface-800/40 border border-white/5 rounded-2xl p-3"
                        >
                          <label
                            for="predictGrade"
                            class="block text-[9px] text-gray-500 font-black uppercase tracking-widest mb-2 text-center"
                            >Verwacht cijfer (per toets)</label
                          >
                          <input
                            id="predictGrade"
                            type="number"
                            step="0.1"
                            min="1"
                            max="10"
                            bind:value={predictGrade}
                            class="w-full bg-surface-900 border border-primary-500/20 rounded-xl px-3 py-2 text-base font-black text-center text-primary-400 focus:outline-none focus:border-primary-500 transition-all"
                          />
                        </div>
                      </div>

                      <!-- Predicted end result -->
                      <div class="relative group">
                        <div
                          class="absolute -inset-0.5 bg-gradient-to-r from-accent-500 to-emerald-500 rounded-3xl blur opacity-20 group-hover:opacity-40 transition duration-1000"
                        ></div>
                        <div
                          class="relative bg-surface-900 border border-white/10 rounded-3xl p-6 flex flex-col items-center justify-center shadow-2xl"
                        >
                          <p
                            class="text-[10px] text-gray-500 font-black uppercase tracking-[0.2em] mb-1"
                          >
                            Verwacht eindgemiddelde
                          </p>
                          <span
                            class="text-5xl font-black italic tracking-tighter drop-shadow-sm {getPredictedEnd(
                              s,
                            ) >= passLimit
                              ? 'text-transparent bg-clip-text bg-gradient-to-br from-white via-accent-400 to-emerald-400'
                              : 'text-red-400'}"
                          >
                            {fmt(getPredictedEnd(s))}
                          </span>
                        </div>
                      </div>

                      <!-- Progress bar -->
                      <div class="space-y-1">
                        <div
                          class="flex justify-between text-[9px] font-black uppercase tracking-widest"
                        >
                          <span class="text-gray-500"
                            >Huidig: {s.avg.toFixed(1)}</span
                          >
                          <span class="text-gray-500"
                            >Verwacht: {getPredictedEnd(s).toFixed(1)}</span
                          >
                        </div>
                        <div
                          class="relative h-2.5 bg-surface-800 rounded-full overflow-hidden border border-surface-700/50"
                        >
                          <div
                            class="h-full rounded-full bg-gradient-to-r from-primary-600 to-accent-400 transition-all duration-500"
                            style="width: {pct(getPredictedEnd(s))}%"
                          ></div>
                          <div
                            class="absolute top-0 bottom-0 w-0.5 bg-white/80"
                            style="left: calc({pct(s.avg)}% - 1px)"
                            title="Huidig: {s.avg.toFixed(1)}"
                          ></div>
                        </div>
                      </div>

                      <!-- Scenario breakdown -->
                      <div
                        class="bg-surface-800/40 rounded-2xl p-4 border border-white/5"
                      >
                        <p
                          class="text-[9px] text-gray-500 font-black uppercase tracking-widest mb-3"
                        >
                          Scenario overzicht
                        </p>
                        <div class="grid grid-cols-3 gap-3 text-center">
                          <div>
                            <p class="text-xl font-black text-gray-300">
                              {s.grades.length}
                            </p>
                            <p
                              class="text-[7px] text-gray-600 uppercase tracking-widest font-black"
                            >
                              Huidige cijfers
                            </p>
                          </div>
                          <div>
                            <p class="text-xl font-black text-primary-400">
                              {predictRemainingTests}
                            </p>
                            <p
                              class="text-[7px] text-gray-600 uppercase tracking-widest font-black"
                            >
                              Resterend
                            </p>
                          </div>
                          <div>
                            <p class="text-xl font-black text-gray-300">
                              {s.grades.length + predictRemainingTests}
                            </p>
                            <p
                              class="text-[7px] text-gray-600 uppercase tracking-widest font-black"
                            >
                              Totaal
                            </p>
                          </div>
                        </div>
                      </div>

                      <!-- Grade needed for various targets -->
                      <div
                        class="bg-surface-800/40 rounded-2xl p-4 border border-white/5"
                      >
                        <p
                          class="text-[9px] text-gray-500 font-black uppercase tracking-widest mb-2"
                        >
                          Cijfer nodig voor doel
                        </p>
                        <div class="space-y-2">
                          {#each [5.5, 6.0, 7.0, 8.0] as target}
                            {@const weightNow = s.totalWeight || 0}
                            {@const totalNow = s.totalPoints || 0}
                            {@const needed =
                              weightNow > 0
                                ? (target *
                                    (weightNow + predictRemainingTests) -
                                    totalNow) /
                                  predictRemainingTests
                                : 0}
                            {#if needed <= 10}
                              <div
                                class="flex items-center justify-between text-[11px]"
                              >
                                <span class="text-gray-400"
                                  >Voor een {target.toFixed(1)}</span
                                >
                                <span
                                  class="font-black {needed <= 10
                                    ? needed >= 1
                                      ? 'text-gray-200'
                                      : 'text-emerald-400'
                                    : 'text-red-400'}"
                                >
                                  {#if needed >= 1}
                                    {needed.toFixed(1)}
                                  {:else}
                                    <span class="inline-flex items-center gap-1"
                                      ><Icon name="check" size={13} /> Gehaald</span
                                    >
                                  {/if}
                                </span>
                              </div>
                            {/if}
                          {/each}
                        </div>
                      </div>
                    </div>

                    <!-- ===== TARGETS MODE ===== -->
                  {:else if calcModeAdvanced === "targets"}
                    <div class="space-y-4">
                      <div
                        class="bg-surface-800/30 rounded-2xl p-4 border border-white/5"
                      >
                        <p
                          class="text-[9px] text-gray-500 font-black uppercase tracking-widest mb-2"
                        >
                          Huidig gemiddelde
                        </p>
                        <p
                          class="text-3xl font-black {isVoldoende(s.avg)
                            ? 'text-accent-400'
                            : 'text-red-400'}"
                        >
                          {fmt(s.avg)}
                        </p>
                      </div>

                      <div
                        class="bg-surface-800/40 border border-white/5 rounded-2xl p-4"
                      >
                        <label
                          for="targetPeriodGrade"
                          class="block text-[9px] text-gray-500 font-black uppercase tracking-widest mb-2 text-center"
                          >Doel gemiddelde voor dit vak</label
                        >
                        <input
                          id="targetPeriodGrade"
                          type="number"
                          step="0.1"
                          min="1"
                          max="10"
                          bind:value={targetPeriodGrade}
                          class="w-full bg-surface-900 border border-primary-500/20 rounded-xl px-3 py-3 text-2xl font-black text-center text-primary-400 focus:outline-none focus:border-primary-500 transition-all"
                        />
                      </div>

                      <!-- Gap analysis -->
                      <div class="grid grid-cols-2 gap-4">
                        <div
                          class="bg-surface-800/30 rounded-2xl p-4 text-center border border-white/5"
                        >
                          <p
                            class="text-[8px] text-gray-600 font-black uppercase tracking-widest"
                          >
                            Verschil
                          </p>
                          <p
                            class="text-2xl font-black {(() =>
                              targetPeriodGrade - s.avg)() > 0
                              ? 'text-red-400'
                              : 'text-emerald-400'}"
                          >
                            {(() => {
                              const g = targetPeriodGrade - s.avg;
                              return g > 0 ? `+${g.toFixed(2)}` : g.toFixed(2);
                            })()}
                          </p>
                        </div>
                        <div
                          class="bg-surface-800/30 rounded-2xl p-4 text-center border border-white/5"
                        >
                          <p
                            class="text-[8px] text-gray-600 font-black uppercase tracking-widest"
                          >
                            Resterende weging
                          </p>
                          <p class="text-2xl font-black text-gray-300">
                            ~{Math.max(1, 10 - s.totalWeight).toFixed(0)}
                          </p>
                        </div>
                      </div>

                      <!-- What grade on next test? -->
                      <div class="relative group">
                        <div
                          class="absolute -inset-0.5 bg-gradient-to-r from-primary-500 to-accent-500 rounded-3xl blur opacity-20 group-hover:opacity-40 transition duration-1000"
                        ></div>
                        <div
                          class="relative bg-surface-900 border border-white/10 rounded-3xl p-6 flex flex-col items-center justify-center shadow-2xl"
                        >
                          <p
                            class="text-[10px] text-gray-500 font-black uppercase tracking-[0.2em] mb-1"
                          >
                            Cijfer nodig op volgende toets (×1)
                          </p>
                          <span
                            class="text-5xl font-black italic tracking-tighter drop-shadow-sm {(() => {
                              const n =
                                s.totalWeight > 0
                                  ? (targetPeriodGrade * (s.totalWeight + 1) -
                                      s.totalPoints) /
                                    1
                                  : targetPeriodGrade;
                              return n;
                            })() <= 10
                              ? (() => {
                                  const n =
                                    s.totalWeight > 0
                                      ? (targetPeriodGrade *
                                          (s.totalWeight + 1) -
                                          s.totalPoints) /
                                        1
                                      : targetPeriodGrade;
                                  return n;
                                })() >= 1
                                ? 'text-transparent bg-clip-text bg-gradient-to-br from-white via-primary-400 to-accent-400'
                                : 'text-emerald-400'
                              : 'text-red-400'}"
                          >
                            {(() => {
                              const n =
                                s.totalWeight > 0
                                  ? (targetPeriodGrade * (s.totalWeight + 1) -
                                      s.totalPoints) /
                                    1
                                  : targetPeriodGrade;
                              return n <= 10
                                ? n >= 1
                                  ? n.toFixed(1)
                                  : "Gehaald"
                                : "Onmogelijk";
                            })()}
                          </span>
                        </div>
                      </div>

                      <!-- Multiple scenarios -->
                      <div
                        class="bg-surface-800/40 rounded-2xl p-4 border border-white/5"
                      >
                        <p
                          class="text-[9px] text-gray-500 font-black uppercase tracking-widest mb-3"
                        >
                          Scenario's voor hoger doel
                        </p>
                        <div class="space-y-3">
                          {#each [6.0, 7.0, 8.0, 9.0] as target}
                            {@const needed =
                              s.totalWeight > 0
                                ? (target * (s.totalWeight + 1) -
                                    s.totalPoints) /
                                  1
                                : target}
                            {#if needed <= 10}
                              <div class="flex items-center justify-between">
                                <span class="text-[10px] text-gray-400"
                                  >Een {target.toFixed(1)} halen</span
                                >
                                <span
                                  class="text-sm font-black {needed >= 1
                                    ? needed >= s.avg
                                      ? 'text-amber-400'
                                      : 'text-emerald-400'
                                    : 'text-emerald-400'}"
                                >
                                  {#if needed >= 1}
                                    Cijfer {needed.toFixed(1)} nodig
                                  {:else}
                                    <span class="inline-flex items-center gap-1"
                                      ><Icon name="check" size={13} /> al gehaald</span
                                    >
                                  {/if}
                                </span>
                              </div>
                            {/if}
                          {/each}
                        </div>
                      </div>
                    </div>
                  {/if}
                {/if}
              {/if}
            </div>
          </div>

          <div
            class="h-px w-3/4 mx-auto bg-gradient-to-r from-transparent via-surface-600 to-transparent"
          ></div>

          <!-- Scenario's -->
          <div>
            <div class="flex items-center gap-3 mb-4">
              <div
                class="w-8 h-8 rounded-xl bg-primary-500/15 flex items-center justify-center text-primary-400 shrink-0"
              >
                <svg
                  class="w-4 h-4"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  ><path d="M3 17l6-6 4 4 8-8" /><path d="M14 7h7v7" /></svg
                >
              </div>
              <h2
                class="text-xl font-black text-white italic tracking-tighter flex-1"
              >
                Scenario's
              </h2>
            </div>

            <div class="glass p-5 rounded-3xl space-y-5">
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label class="block">
                  <span
                    class="block text-[10px] text-gray-500 font-black uppercase tracking-widest mb-1.5"
                    >Nog te verwachten gewicht</span
                  >
                  <input
                    type="number"
                    min="0"
                    step="0.5"
                    bind:value={scenarioRemainingWeight}
                    class="w-full bg-surface-800 border border-surface-600/50 rounded-xl px-4 py-2.5 text-sm text-gray-200"
                  />
                </label>
                <label class="block">
                  <span
                    class="block text-[10px] text-gray-500 font-black uppercase tracking-widest mb-1.5"
                    >Gewicht volgende toets</span
                  >
                  <input
                    type="number"
                    min="0.5"
                    step="0.5"
                    bind:value={scenarioNextWeight}
                    class="w-full bg-surface-800 border border-surface-600/50 rounded-xl px-4 py-2.5 text-sm text-gray-200"
                  />
                </label>
                <label class="block">
                  <span
                    class="block text-[10px] text-gray-500 font-black uppercase tracking-widest mb-1.5"
                    >Als ik halen zou</span
                  >
                  <input
                    type="number"
                    min="1"
                    max="10"
                    step="0.1"
                    bind:value={scenarioGrade}
                    class="w-full bg-surface-800 border border-surface-600/50 rounded-xl px-4 py-2.5 text-sm text-gray-200"
                  />
                </label>
              </div>

              {#if rescueRows.length > 0}
                <div>
                  <p
                    class="text-[10px] text-gray-500 font-black uppercase tracking-widest mb-2"
                  >
                    Makkelijkste redding (volgende toets)
                  </p>
                  <div class="space-y-1.5">
                    {#each rescueRows as r}
                      <div
                        class="flex items-center justify-between gap-3 px-3 py-2 rounded-xl bg-surface-800/40 border border-white/5"
                      >
                        <span class="text-sm font-bold text-gray-200 truncate"
                          >{r.name}</span
                        >
                        <span class="text-xs text-gray-500 shrink-0"
                          >nu {fmt(r.current)}</span
                        >
                        <span
                          class="text-sm font-black shrink-0 {r.feasible
                            ? 'text-accent-400'
                            : 'text-red-400'}"
                          >{r.feasible
                            ? `${fmt(Math.max(1, r.required))} nodig`
                            : "niet haalbaar"}</span
                        >
                      </div>
                    {/each}
                  </div>
                </div>
              {:else if subjects.length > 0}
                <p class="text-sm text-emerald-400 font-bold">
                  Alle vakken staan op of boven je voldoende-grens.
                </p>
              {/if}

              <div>
                <p
                  class="text-[10px] text-gray-500 font-black uppercase tracking-widest mb-2"
                >
                  Bereik per vak
                </p>
                <div class="space-y-1.5">
                  {#each scenarioRows as row}
                    <div
                      class="px-3 py-2.5 rounded-xl bg-surface-800/40 border border-white/5 space-y-1.5"
                    >
                      <div class="flex items-center justify-between gap-3">
                        <span class="text-sm font-bold text-gray-200 truncate"
                          >{row.s.name}</span
                        >
                        {#if row.range}
                          <span class="text-xs text-gray-400 shrink-0"
                            >{fmt(row.range.worst)} – {fmt(
                              row.range.best,
                            )}</span
                          >
                        {/if}
                      </div>
                      {#if row.range}
                        <div
                          class="relative h-1.5 rounded-full bg-surface-700 overflow-hidden"
                          title="Balk loopt van 1 tot 10. Het gekleurde stuk is het bereik dat nog mogelijk is."
                        >
                          <div
                            class="absolute inset-y-0 rounded-full bg-primary-500/60"
                            style="left: {pct(
                              row.range.worst,
                            )}%; width: {Math.max(
                              1,
                              pct(row.range.best) - pct(row.range.worst),
                            )}%"
                          ></div>
                          {#if row.range.current !== null}
                            <div
                              class="absolute inset-y-0 w-0.5 bg-gray-100"
                              style="left: {pct(row.range.current)}%"
                            ></div>
                          {/if}
                          <div
                            class="absolute inset-y-0 w-px bg-amber-400"
                            style="left: {pct(passLimit)}%"
                            title="Voldoende-grens"
                          ></div>
                        </div>
                      {/if}
                      <p class="text-[11px] text-gray-500">
                        {#if row.needed === 0}
                          Je staat al op of boven de grens.
                        {:else if row.needed === null}
                          Met een {fmt(scenarioGrade)} kom je er niet.
                        {:else}
                          {row.needed}
                          {row.needed === 1 ? "toets" : "toetsen"} met een {fmt(
                            scenarioGrade,
                          )} (gewicht {scenarioNextWeight}) brengen je op de
                          grens.
                        {/if}
                      </p>
                    </div>
                  {/each}
                </div>
              </div>
              <p class="text-[10px] text-gray-600 leading-relaxed">
                Bereik: laagste en hoogste gemiddelde als alle resterende
                toetsen een 1 of een 10 worden.
              </p>
            </div>
          </div>

          <div
            class="h-px w-3/4 mx-auto bg-gradient-to-r from-transparent via-surface-600 to-transparent"
          ></div>

          <!-- Totaaldoel -->
          <div>
            <div class="flex items-center gap-3 mb-4">
              <div
                class="w-8 h-8 rounded-xl bg-emerald-500/15 flex items-center justify-center text-emerald-400"
              >
                <svg
                  class="w-4 h-4"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  ><circle cx="12" cy="12" r="10" /><path
                    d="m9 12 2 2 4-4"
                  /></svg
                >
              </div>
              <h2
                class="text-xl font-black text-white italic tracking-tighter flex-1"
              >
                Totaaldoel
              </h2>
            </div>

            <div class="glass p-5 rounded-3xl space-y-4">
              <p class="text-[10px] text-gray-500 font-bold">
                Bereken welk cijfer je gemiddeld nodig hebt op alle resterende
                toetsen om een bepaald totaal-gemiddelde te halen.
              </p>

              <div>
                <label
                  for="overallTarget"
                  class="block text-[10px] text-gray-500 font-black uppercase tracking-widest mb-1.5"
                  >Doel totaal-gemiddelde</label
                >
                <input
                  id="overallTarget"
                  type="number"
                  step="0.1"
                  min="1"
                  max="10"
                  bind:value={overallTarget}
                  class="w-full bg-surface-800 border border-surface-600/50 rounded-xl px-4 py-2.5 text-sm text-gray-200 focus:outline-none focus:border-primary-500"
                />
              </div>

              <div class="space-y-2">
                {#each subjects.filter((s) => s.avg > 0) as s}
                  <div
                    class="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-surface-800/40 border border-white/5"
                  >
                    <div class="flex items-center gap-2 min-w-0">
                      <span class="text-xs font-bold text-gray-300 truncate"
                        >{s.name}</span
                      >
                      <span class="text-[9px] text-gray-600 font-bold shrink-0"
                        >nu {s.avg.toFixed(1)}</span
                      >
                    </div>
                    <div class="flex items-center gap-2">
                      <label
                        class="text-[9px] text-gray-500 font-black uppercase tracking-wider shrink-0"
                        for="rest_{s.name}">Rest.</label
                      >
                      <input
                        id="rest_{s.name}"
                        type="number"
                        min="0"
                        max="20"
                        step="1"
                        bind:value={remainingTestsBySubject[s.name]}
                        class="w-14 bg-surface-900 border border-surface-700 rounded-lg px-2 py-1 text-sm text-white font-bold text-center focus:outline-none focus:border-primary-500"
                      />
                    </div>
                  </div>
                {/each}
              </div>

              <div
                class="bg-surface-900 border border-white/10 rounded-2xl p-5 text-center"
              >
                <p
                  class="text-[10px] text-gray-500 font-black uppercase tracking-widest mb-1"
                >
                  Cijfer nodig op resterende toetsen
                </p>
                <span
                  class="text-5xl font-black italic tracking-tighter drop-shadow-sm {multiTargetResult.achievable &&
                  multiTargetResult.requiredGrade >= passLimit
                    ? 'text-transparent bg-clip-text bg-gradient-to-br from-white via-emerald-400 to-accent-400'
                    : 'text-red-400'}"
                >
                  {multiTargetResult.achievable
                    ? multiTargetResult.requiredGrade.toFixed(1)
                    : "—"}
                </span>
                {#if !multiTargetResult.achievable}
                  <p class="text-[10px] text-red-400 font-bold mt-2">
                    {multiTargetResult.note}
                  </p>
                {/if}
              </div>

              {#if multiTargetResult.rows.length > 0}
                <div
                  class="bg-surface-800/40 rounded-2xl p-4 border border-white/5"
                >
                  <p
                    class="text-[9px] text-gray-500 font-black uppercase tracking-widest mb-2"
                  >
                    Verwacht eindgemiddelde per vak
                  </p>
                  <div class="space-y-1.5">
                    {#each multiTargetResult.rows as row}
                      <div
                        class="flex items-center justify-between text-[11px]"
                      >
                        <span class="text-gray-400">{row.name}</span>
                        <span class="font-black text-gray-200"
                          >{row.predictedFinalAvg.toFixed(1)}
                          <span class="text-[9px] text-gray-600 font-bold"
                            >({row.currentAvg.toFixed(1)})</span
                          ></span
                        >
                      </div>
                    {/each}
                  </div>
                  <div
                    class="flex items-center justify-between text-[11px] mt-2 pt-2 border-t border-white/10"
                  >
                    <span
                      class="text-gray-400 font-black uppercase tracking-widest text-[9px]"
                      >Totaal</span
                    >
                    <span
                      class="font-black {multiTargetResult.overallAfter >=
                      overallTarget
                        ? 'text-emerald-400'
                        : 'text-red-400'}"
                      >{multiTargetResult.overallAfter.toFixed(2)}</span
                    >
                  </div>
                </div>
              {/if}
            </div>
          </div>

          <div
            class="h-px w-3/4 mx-auto bg-gradient-to-r from-transparent via-surface-600 to-transparent"
          ></div>

          <!-- Combinatiecijfer -->
          <div>
            <div class="flex items-center gap-3 mb-4">
              <div
                class="w-8 h-8 rounded-xl bg-purple-500/15 flex items-center justify-center text-purple-400"
              >
                <svg
                  class="w-4 h-4"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  ><path d="M16 11V7a4 4 0 0 0-8 0v4" /><rect
                    width="16"
                    height="10"
                    x="4"
                    y="11"
                    rx="2"
                  /></svg
                >
              </div>
              <h2
                class="text-xl font-black text-white italic tracking-tighter flex-1"
              >
                Combinatiecijfer
              </h2>
            </div>

            <div class="glass p-5 rounded-3xl space-y-4">
              <p class="text-[10px] text-gray-500 font-bold">
                Groeper vakken (bijv. maatschappijleer, CKV en profielwerkstuk)
                tot één gecombineerd cijfer — het gemiddelde van de gekozen
                vakken telt als één vak mee.
              </p>

              {#if combinations.length === 0}
                <div
                  class="text-center py-8 border border-dashed border-white/10 rounded-2xl"
                >
                  <p class="text-sm text-gray-500 font-bold">
                    Nog geen combinaties
                  </p>
                  <p class="text-[10px] text-gray-600 font-bold mt-1">
                    Maak hieronder je eerste combinatie.
                  </p>
                </div>
              {/if}

              {#each combinations as combo}
                {@const result = calcCombinationAverage(subjects, combo)}
                <div
                  class="bg-surface-800/50 border border-white/5 rounded-2xl p-4"
                >
                  <div class="flex items-center justify-between mb-3">
                    <div>
                      <p class="text-sm font-black text-white">{combo.name}</p>
                      <p class="text-[9px] text-gray-600 font-bold">
                        {combo.subjectNames.length} vak{combo.subjectNames
                          .length !== 1
                          ? "ken"
                          : ""}
                      </p>
                    </div>
                    <div class="flex items-center gap-2">
                      <span
                        class="text-2xl font-black italic {result
                          ? result.avg >= passLimit
                            ? 'text-purple-400'
                            : 'text-red-400'
                          : 'text-gray-600'}"
                        >{result ? result.avg.toFixed(1) : "—"}</span
                      >
                      <IconButton
                        onclick={() => removeCombination(combo.id)}
                        aria-label="Combinatie verwijderen"
                        class="text-red-500! hover:bg-red-500/10!"
                      >
                        <svg
                          class="w-4 h-4"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2.5"
                          ><path
                            d="M3 6h18m-2 0v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6m3 0V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"
                          /></svg
                        >
                      </IconButton>
                    </div>
                  </div>
                  <div class="flex flex-wrap gap-1.5 mb-3">
                    {#each combo.subjectNames as name}
                      <span
                        class="inline-flex items-center gap-1 text-[10px] font-bold text-gray-300 bg-surface-700 px-2 py-1 rounded-lg"
                      >
                        {name}
                        <IconButton
                          size="sm"
                          onclick={() =>
                            removeCombinationSubject(combo.id, name)}
                          aria-label="Vak verwijderen uit combinatie"
                          class="w-6! h-6! text-gray-500 hover:text-red-400!"
                          >×</IconButton
                        >
                      </span>
                    {/each}
                  </div>
                  <select
                    onchange={(e) => {
                      const v = (e.currentTarget as HTMLSelectElement).value;
                      if (v) {
                        addCombinationSubject(combo.id, v);
                        (e.currentTarget as HTMLSelectElement).value = "";
                      }
                    }}
                    class="w-full bg-surface-900 border border-surface-700 rounded-lg px-2 py-1.5 text-xs text-gray-300 focus:outline-none focus:border-primary-500"
                    aria-label="Vak toevoegen aan combinatie"
                  >
                    <option value="">Voeg vak toe...</option>
                    {#each subjects.filter((s) => s.avg > 0 && !combo.subjectNames.includes(s.name)) as s}
                      <option value={s.name}
                        >{s.name} ({s.avg.toFixed(1)})</option
                      >
                    {/each}
                  </select>
                  {#if result?.missing.length}
                    <p class="text-[9px] text-amber-400 font-bold mt-2">
                      Nog geen gemiddelde: {result.missing.join(", ")}
                    </p>
                  {/if}
                </div>
              {/each}

              <div class="h-px bg-surface-700/40"></div>

              <p
                class="text-[9px] text-gray-500 font-black uppercase tracking-widest mb-2"
              >
                Nieuwe combinatie
              </p>
              <input
                type="text"
                placeholder="Naam (bijv. Maatschappijvakken)"
                bind:value={combinationName}
                class="w-full bg-surface-800 border border-surface-600/50 rounded-xl px-3 py-2 text-sm text-gray-200 focus:outline-none focus:border-primary-500"
              />
              <div class="flex flex-wrap gap-1.5">
                {#each subjects.filter((s) => s.avg > 0) as s}
                  <Chip
                    variant="filter"
                    selected={combinationSubjects.includes(s.name)}
                    onclick={() => toggleCombinationSubject(s.name)}
                    >{s.name}</Chip
                  >
                {/each}
              </div>
              <Button
                variant="filled"
                onclick={addCombination}
                disabled={!combinationName.trim() ||
                  combinationSubjects.length < 2}
                class="w-full"
              >
                Combinatie toevoegen ({combinationSubjects.length})
              </Button>
            </div>
          </div>

          <div
            class="h-px w-3/4 mx-auto bg-gradient-to-r from-transparent via-surface-600 to-transparent"
          ></div>

          <!-- Slaag/zak check -->
          <div>
            <div class="flex items-center gap-3 mb-4">
              <div
                class="w-8 h-8 rounded-xl bg-red-500/15 flex items-center justify-center text-red-400"
              >
                <svg
                  class="w-4 h-4"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  ><path d="M9 12l2 2 4-4" /><circle
                    cx="12"
                    cy="12"
                    r="10"
                  /></svg
                >
              </div>
              <h2
                class="text-xl font-black text-white italic tracking-tighter flex-1"
              >
                Slagen/Zak Check
              </h2>
            </div>

            <div class="glass p-5 rounded-3xl space-y-4">
              <div
                class="bg-amber-500/10 border border-amber-500/30 rounded-2xl p-3"
              >
                <p class="text-[10px] text-amber-400 font-bold">
                  Dit is een schatting op basis van je ingevoerde cijfers en de
                  actuele landelijke slaag-zakregeling — geen officiële uitslag.
                  De school bepaalt definitief of je geslaagd bent.
                </p>
              </div>

              <div class="space-y-2">
                {#each passfailResult.checks as check}
                  <div
                    class="flex items-start gap-3 p-3 rounded-xl bg-surface-800/50 border border-white/5"
                  >
                    <span
                      class="mt-0.5 shrink-0 w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-black {check.status ===
                      'ok'
                        ? 'bg-emerald-500/20 text-emerald-400'
                        : check.status === 'fail'
                          ? 'bg-red-500/20 text-red-400'
                          : 'bg-gray-600/30 text-gray-500'}"
                    >
                      {check.status === "ok"
                        ? "✓"
                        : check.status === "fail"
                          ? "✗"
                          : "?"}
                    </span>
                    <div class="min-w-0">
                      <p
                        class="text-xs font-black text-gray-200 uppercase tracking-wider"
                      >
                        {check.label}
                      </p>
                      <p class="text-[11px] text-gray-500 font-medium mt-0.5">
                        {check.detail}
                      </p>
                    </div>
                  </div>
                {/each}
              </div>

              <div class="h-px bg-surface-700/40"></div>

              <p
                class="text-[9px] text-gray-500 font-black uppercase tracking-widest"
              >
                Centraal-examencijfers (optioneel)
              </p>
              <div class="space-y-2">
                {#each subjects.filter((s) => s.avg > 0) as s}
                  <div class="flex items-center justify-between gap-3">
                    <div class="flex items-center gap-2 min-w-0">
                      <span class="text-xs font-bold text-gray-300 truncate"
                        >{s.name}</span
                      >
                      <span class="text-[9px] text-gray-600 font-bold shrink-0"
                        >eindcijfer ≈ {roundEindcijfer(s.avg)}</span
                      >
                    </div>
                    <input
                      type="number"
                      step="0.1"
                      min="1"
                      max="10"
                      placeholder="CE"
                      bind:value={passfailCE[s.name]}
                      class="w-16 bg-surface-900 border border-surface-700 rounded-lg px-2 py-1 text-sm text-white font-bold text-center focus:outline-none focus:border-primary-500"
                      aria-label="Centraal-examencijfer {s.name}"
                    />
                  </div>
                {/each}
              </div>

              <label
                class="flex items-center gap-2 text-xs text-gray-300 font-bold cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={passfailLO === true}
                  onchange={(e) =>
                    (passfailLO = (e.currentTarget as HTMLInputElement)
                      .checked)}
                  class="accent-primary-500 rounded"
                />
                LO (lichamelijke opvoeding) afgesloten met voldoende/goed
              </label>
            </div>
          </div>

          <div
            class="h-px w-3/4 mx-auto bg-gradient-to-r from-transparent via-surface-600 to-transparent"
          ></div>

          {#if $userSettings.compensationEnabled}
            <!-- Compensatiepunten -->
            <div>
              <div class="flex items-center gap-3 mb-4">
                <div
                  class="w-8 h-8 rounded-xl bg-accent-500/15 flex items-center justify-center text-accent-400 shrink-0"
                >
                  <svg
                    class="w-4 h-4"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"><path d="M12 3v18M3 12h18" /></svg
                  >
                </div>
                <h2
                  class="text-xl font-black text-white italic tracking-tighter flex-1"
                >
                  Compensatiepunten
                </h2>
              </div>
              <div class="glass p-5 rounded-3xl space-y-4">
                <div
                  class="flex items-center justify-between gap-3 px-4 py-3 rounded-2xl border {compensationList
                    .result.ok
                    ? 'bg-emerald-500/10 border-emerald-500/30'
                    : 'bg-red-500/10 border-red-500/30'}"
                >
                  <div>
                    <p
                      class="text-sm font-black {compensationList.result.ok
                        ? 'text-emerald-400'
                        : 'text-red-400'}"
                    >
                      {compensationList.result.ok
                        ? "Voldoet aan de regels"
                        : "Voldoet niet"}
                    </p>
                    {#each compensationList.result.reasons as reason}
                      <p class="text-[11px] text-gray-400">{reason}</p>
                    {/each}
                  </div>
                  <div class="text-right">
                    <p class="text-2xl font-black text-white">
                      {compensationList.result.total > 0
                        ? "+"
                        : ""}{compensationList.result.total}
                    </p>
                    <p class="text-[10px] text-gray-500">
                      {compensationList.result.insufficientCount} onvoldoende
                    </p>
                  </div>
                </div>

                <div class="space-y-1.5">
                  {#each compensationList.list as item}
                    <label
                      class="flex items-center gap-3 px-3 py-2 rounded-xl bg-surface-800/40 border border-white/5 {item.included
                        ? ''
                        : 'opacity-50'}"
                    >
                      <input
                        type="checkbox"
                        class="accent-primary-500 rounded"
                        checked={item.included}
                        onchange={() => toggleCompensationSubject(item.name)}
                      />
                      <span
                        class="text-sm font-bold text-gray-200 truncate flex-1"
                        >{item.name}</span
                      >
                      {#if item.row}
                        <span class="text-xs text-gray-500"
                          >{fmt(item.row.average)} → {item.row.whole}</span
                        >
                        <span
                          class="text-sm font-black w-8 text-right {item.row
                            .points < 0
                            ? 'text-red-400'
                            : item.row.points > 0
                              ? 'text-accent-400'
                              : 'text-gray-500'}"
                          >{item.row.points > 0 ? "+" : ""}{item.row
                            .points}</span
                        >
                      {:else}
                        <span class="text-xs text-gray-600">telt niet mee</span>
                      {/if}
                    </label>
                  {/each}
                </div>
                <p class="text-[10px] text-gray-600 leading-relaxed">
                  Gebaseerd op je huidige gemiddelden, afgerond op hele cijfers.
                  Vink vakken uit die bij jouw school niet meetellen (bijv. LO).
                  De regels pas je aan in Instellingen → Cijfers.
                </p>
              </div>
            </div>

            <div
              class="h-px w-3/4 mx-auto bg-gradient-to-r from-transparent via-surface-600 to-transparent"
            ></div>
          {/if}

          <!-- Vergelijk Schooljaren -->
          <div>
            <div class="flex items-center justify-between mb-4">
              <div class="flex items-center gap-3">
                <div
                  class="w-8 h-8 rounded-xl bg-accent-500/15 flex items-center justify-center text-accent-400"
                >
                  <svg
                    class="w-4 h-4"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"><path d="M12 20V10M18 20V4M6 20v-4" /></svg
                  >
                </div>
                <h2
                  class="text-xl font-black text-white italic tracking-tighter"
                >
                  Voortgang Jaren
                </h2>
              </div>
              {#if historicalAverages.length === 0}
                <Button
                  variant="tonal"
                  onclick={() => loadHistoricalAverages()}
                  disabled={loadingHistory}
                  class="px-4"
                >
                  {loadingHistory ? "Laden..." : "Laad Data"}
                </Button>
              {/if}
            </div>

            <div
              class="glass p-5 rounded-3xl min-h-[160px] flex flex-col justify-center"
            >
              {#if historicalAverages.length === 0}
                <p
                  class="text-center text-xs text-gray-500 font-bold max-w-xs mx-auto"
                >
                  Krijg een compleet totaaloverzicht van je prestaties door de
                  jaren heen.
                </p>
              {:else}
                {@const maxAvg = Math.max(
                  ...historicalAverages.map((h) => h.avg),
                  7,
                )}
                {@const minAvg = Math.min(
                  ...historicalAverages.map((h) => h.avg),
                  5,
                )}
                <div class="flex items-end justify-between gap-2 h-36 px-2">
                  {#each historicalAverages as hist (hist.year)}
                    {@const heightPct = Math.max(
                      10,
                      ((hist.avg - minAvg + 0.5) / (maxAvg - minAvg + 1)) * 100,
                    )}
                    <div
                      role="button"
                      tabindex="0"
                      aria-pressed={selectedHistoryYear === hist.year}
                      aria-label="Schooljaar {hist.year}: gemiddelde {hist.avg.toFixed(
                        2,
                      )}"
                      class="flex flex-col items-center flex-1 h-full group cursor-pointer rounded-lg transition-colors hover:bg-white/5 focus-visible:bg-white/5 focus:outline-none"
                      onclick={() =>
                        (selectedHistoryYear =
                          selectedHistoryYear === hist.year ? null : hist.year)}
                      onkeydown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          selectedHistoryYear =
                            selectedHistoryYear === hist.year
                              ? null
                              : hist.year;
                        }
                      }}
                    >
                      <span
                        class="flex h-5 items-end text-xs font-black text-white transition duration-300 {selectedHistoryYear ===
                        hist.year
                          ? 'opacity-100'
                          : 'opacity-0 group-hover:opacity-100 group-focus:opacity-100'}"
                        >{hist.avg.toFixed(2)}</span
                      >
                      <div
                        class="flex w-full flex-1 items-end justify-center min-h-0"
                      >
                        <div
                          class="w-full max-w-[40px] bg-gradient-to-t from-primary-600/50 to-primary-400 rounded-t-xl transition-all duration-700 hover:brightness-125 {selectedHistoryYear ===
                          hist.year
                            ? 'ring-2 ring-primary-300/60'
                            : ''}"
                          style="height: {heightPct}%"
                        ></div>
                      </div>
                      <span
                        class="text-[9px] font-black uppercase tracking-tighter mt-2 truncate w-full text-center {selectedHistoryYear ===
                        hist.year
                          ? 'text-primary-300'
                          : 'text-gray-400'}">{hist.year}</span
                      >
                    </div>
                  {/each}
                </div>
              {/if}
            </div>
          </div>

          <!-- Gewichtsanalyse -->
          <div>
            <div class="flex items-center gap-3 mb-4">
              <div
                class="w-8 h-8 rounded-xl bg-orange-500/15 flex items-center justify-center text-orange-400"
              >
                <svg
                  class="w-4 h-4"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  ><path d="M12 2v20M2 12h20" /><circle
                    cx="12"
                    cy="12"
                    r="10"
                  /></svg
                >
              </div>
              <h2
                class="text-xl font-black text-white italic tracking-tighter flex-1"
              >
                Gewichtsanalyse
              </h2>
            </div>

            <div class="glass p-5 rounded-3xl space-y-4">
              <select
                bind:value={weightViewSubject}
                class="w-full bg-surface-800 border border-surface-600/50 rounded-xl px-4 py-2.5 text-sm text-gray-200 focus:outline-none focus:border-primary-500"
              >
                <option value="">Selecteer vak...</option>
                {#each subjects as s}
                  <option value={s.name}>{s.name}</option>
                {/each}
              </select>

              {#if weightViewSubject}
                {@const sub = subjects.find(
                  (x) => x.name === weightViewSubject,
                )}
                {#if sub}
                  <div class="space-y-3">
                    <div
                      class="bg-surface-800/30 rounded-2xl p-4 border border-white/5 text-center"
                    >
                      <p
                        class="text-[9px] text-gray-500 font-black uppercase tracking-widest"
                      >
                        Totale weging
                      </p>
                      <p class="text-3xl font-black text-white">
                        {sub.totalWeight}
                      </p>
                    </div>
                    <div class="space-y-2 max-h-60 overflow-y-auto pr-1">
                      {#each sub.grades.filter((g: any) => g.CijferStr && g.TeltMee) as grade (grade.CijferId)}
                        {@const val = gradeValue(grade)}
                        {@const w =
                          typeof grade.Weging === "number" ? grade.Weging : 1}
                        {@const weightPct =
                          sub.totalWeight > 0 ? (w / sub.totalWeight) * 100 : 0}
                        <div
                          class="flex items-center gap-3 p-2.5 rounded-xl bg-surface-800/40 border border-white/5"
                        >
                          <div class="flex-1 min-w-0">
                            <p class="text-xs text-gray-300 truncate">
                              {grade.CijferKolom?.KolomOmschrijving ?? "Cijfer"}
                            </p>
                            <div class="flex items-center gap-2 mt-1">
                              <div
                                class="flex-1 h-2 bg-surface-800 rounded-full overflow-hidden"
                              >
                                <div
                                  class="h-full rounded-full bg-gradient-to-r from-orange-600 to-accent-400"
                                  style="width: {weightPct}%"
                                ></div>
                              </div>
                              <span class="text-[9px] text-gray-500 font-bold"
                                >{weightPct.toFixed(0)}%</span
                              >
                            </div>
                          </div>
                          <span
                            class="text-lg font-black {gradeTextClass(
                              grade,
                              'text-accent-400',
                            )}">{grade.CijferStr}</span
                          >
                        </div>
                      {/each}
                    </div>
                    <div
                      class="bg-surface-800/30 rounded-2xl p-4 border border-white/5"
                    >
                      <p
                        class="text-[9px] text-gray-500 font-black uppercase tracking-widest mb-2"
                      >
                        Impact analyse
                      </p>
                      <div class="grid grid-cols-2 gap-3">
                        <div class="text-center">
                          <p
                            class="text-[8px] text-gray-600 uppercase font-black tracking-widest"
                          >
                            Gewogen gem.
                          </p>
                          <p class="text-lg font-black text-gray-200">
                            {fmt(
                              sub.totalWeight > 0
                                ? sub.totalPoints / sub.totalWeight
                                : 0,
                            )}
                          </p>
                        </div>
                        <div class="text-center">
                          <p
                            class="text-[8px] text-gray-600 uppercase font-black tracking-widest"
                          >
                            Ongewogen gem.
                          </p>
                          <p class="text-lg font-black text-gray-200">
                            {fmt(
                              sub.validGrades.reduce(
                                (a: number, b: any) => a + b.value,
                                0,
                              ) / Math.max(sub.validGrades.length, 1),
                            )}
                          </p>
                        </div>
                      </div>
                    </div>
                  </div>
                {/if}
              {/if}
            </div>
          </div>
        </div>
      {/if}
    {/if}
  </main>
</div>

{#if revealQueue}
  <PackReveal
    queue={revealQueue}
    collection={cardList}
    intensity={cardIntensity}
    sound={$userSettings.cardSound === true}
    openMode={revealStyle}
    predictEnabled={revealPredict}
    onclose={() => (revealQueue = null)}
  />
{/if}

<style>
  .glass {
    background: rgba(30, 41, 59, 0.45);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    border: 1px solid rgba(255, 255, 255, 0.06);
    box-shadow: 0 8px 32px 0 rgba(0, 0, 0, 0.3);
  }
  .hero-pack {
    background:
      radial-gradient(
        80% 60% at 50% 0%,
        color-mix(in srgb, var(--color-primary-500) 22%, transparent),
        transparent 70%
      ),
      var(--color-surface-900);
    border: 1px solid rgba(255, 255, 255, 0.07);
  }
  .fan {
    position: relative;
    height: 11.5rem;
    display: flex;
    justify-content: center;
  }
  .fan-card {
    position: absolute;
    top: 0.4rem;
    transform: translateX(calc((var(--i) - 1) * 4.4rem))
      rotate(calc((var(--i) - 1) * 9deg));
    transform-origin: 50% 110%;
    animation: fan-in 0.7s cubic-bezier(0.2, 1.2, 0.4, 1) both;
    animation-delay: calc(var(--i) * 90ms);
  }
  @keyframes fan-in {
    from {
      transform: translateX(0) rotate(0) scale(0.6);
      opacity: 0;
    }
  }
  .reveal-btn {
    height: 3rem;
    padding: 0 1.8rem;
    border-radius: 9999px;
    font-size: 0.9375rem;
    font-weight: 700;
    background: var(--m3-primary, #d8b4fe);
    color: var(--m3-on-primary, #4c1d95);
    box-shadow: 0 8px 28px -8px
      color-mix(in srgb, var(--color-primary-500) 70%, transparent);
    transition:
      filter 0.15s,
      transform 0.15s;
  }
  .reveal-btn:hover {
    filter: brightness(1.08);
  }
  .reveal-btn:active {
    transform: scale(0.96);
  }
  .reveal-btn.ghost {
    background: rgba(255, 255, 255, 0.08);
    color: #d1d5db;
    box-shadow: none;
  }
  .no-scrollbar::-webkit-scrollbar {
    display: none;
  }
  .no-scrollbar {
    -ms-overflow-style: none;
    scrollbar-width: none;
  }
</style>
