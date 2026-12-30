<script lang="ts">
  import { userSettings, personId } from "#lib/stores.ts";
  import {
    effectsPreference,
    setEffectsPreference,
    type EffectsPreference,
  } from "#lib/effects-tier.ts";
  import {
    offlineStatus,
    offlineStorageState,
    clearOffline,
    getOfflineStorageInfo,
    loadLastRun,
    pruneOfflineFiles,
    type OfflineLastRun,
    type OfflineStorageInfo,
  } from "#lib/offline.ts";
  import { runOfflineSync } from "#lib/offline-sync.ts";
  import { calendarChangesPopup } from "#lib/calendar-changes.ts";
  import {
    currentPage,
    START_PAGE_OPTIONS,
    getStartPage,
  } from "#lib/stores.ts";
  import {
    triggerTestNotification,
    notifyNewMessage,
    notifyNewGrade,
    notifyDeadline,
    notifyCalendarChange,
    triggerSync,
    getDebugInfo,
    getSyncStateDebug,
    clearSyncState,
    setSyncInterval,
    getSyncInterval,
    getNightSleepConfig,
    setNightSleepConfig,
    getDisableAllNotifications,
    setDisableAllNotifications,
    getDndAccessStatus,
    getDndStatus,
    type DndStatus,
    triggerDndTest,
    exportAllData,
    exportDebugLog,
    clearDebugLogs,
    isWebBuild,
  } from "#lib/api.ts";
  import {
    getDefaultNotifyAdapter,
    isAndroidTauri,
  } from "#lib/notify-adapters.ts";
  import {
    isIOSApp as isIOSAppRuntime,
    isIOSDevice as isIOSDeviceRuntime,
  } from "#lib/backend.ts";
  import { refreshIosScheduledNotifications } from "#lib/ios-notify.ts";
  import {
    getAiConfig,
    setAiConfig,
    validateAiKey,
    aiChatWithTools,
    listAiModels,
    getAiDiagnostics,
    clearAiDiagnostics,
    type AiConfig,
    type AiProviderType,
    AI_PROVIDERS,
  } from "#lib/ai.ts";
  import { diagnosticsText, type AiDiagEntry } from "#lib/ai-diagnostics.ts";
  import type { AiMode } from "#lib/ai-profile.ts";
  import {
    NOTES_MAX_CHARS,
    clearNotes,
    getNotes,
    getNotesHistory,
    restoreNotesRevision,
    saveNotes,
    type NotesRevision,
  } from "#lib/ai-notes.ts";
  import { clearAllConversations } from "#lib/ai-chats.ts";
  import {
    isSyncUnlocked,
    loadSyncSettings,
    resetSyncMeta,
    runSync,
    saveSyncSettings,
    syncStatus,
    unlockSync,
  } from "#lib/sync-service.ts";
  import type { SyncCategory, SyncSettings } from "#lib/sync-types.ts";
  import { sectionIcon } from "#lib/icons.ts";
  import {
    updateStatus,
    refreshUpdateStatus,
    getCurrentVersion,
  } from "#lib/updates.ts";
  import { openUrl } from "@tauri-apps/plugin-opener";
  import ColorSwatchPicker from "#lib/components/ColorSwatchPicker.svelte";
  import Switch from "#lib/components/Switch.svelte";
  import SyncHealthCard from "#lib/components/SyncHealthCard.svelte";
  import SyncLogCard from "#lib/components/SyncLogCard.svelte";
  import DashboardLayoutEditor from "#lib/components/settings/DashboardLayoutEditor.svelte";
  import UpdatePrefs from "#lib/components/settings/UpdatePrefs.svelte";
  import McpLanAccess from "#lib/components/settings/McpLanAccess.svelte";
  import DesktopNotifier from "#lib/components/settings/DesktopNotifier.svelte";
  import LetterGradesEditor from "#lib/components/LetterGradesEditor.svelte";
  import CompensationEditor from "#lib/components/CompensationEditor.svelte";
  import TeacherNamesEditor from "#lib/components/TeacherNamesEditor.svelte";
  import Button from "#lib/components/Button.svelte";
  import ErrorLogButton from "#lib/components/ErrorLogButton.svelte";
  import Icon from "#lib/components/Icon.svelte";
  import Chip from "#lib/components/Chip.svelte";
  import IconButton from "#lib/components/IconButton.svelte";
  import PackReveal from "#lib/components/PackReveal.svelte";
  import { buildCards } from "#lib/cards.ts";
  import {
    resetCollection,
    resetCollectionNotice,
    dismissResetCollectionNotice,
  } from "#lib/grade-reveal.ts";
  import { fade, fly, slide } from "svelte/transition";
  import { onMount, onDestroy } from "svelte";
  import { open } from "@tauri-apps/plugin-dialog";
  import {
    getNativeFolderBridge,
    pickFolderViaBridge,
    isAndroidWebView,
    folderLabelFromUri,
  } from "#lib/folder-picker.ts";
  import {
    enterDemo,
    exitDemo,
    isDemoMode,
    resetDemo,
  } from "#lib/demo-mode.ts";
  import { capabilities, currentCapabilities } from "#lib/provider.ts";
  import {
    filterSettingsSections,
    filterStartPageOptions,
    pickDefaultSettingsSection,
  } from "#lib/capability-ui.ts";

  let isMobile = $state(false);
  let testingNotification = $state<string | null>(null);
  let notifyTestResult = $state<{ ok: boolean; text: string } | null>(null);
  let notifyPermission = $state<
    "granted" | "denied" | "default" | "unsupported"
  >("default");
  let activeSection = $state(
    pickDefaultSettingsSection(
      isWebBuild(),
      currentCapabilities().settingsSections,
    ),
  );
  // Layout: viewport-based (matches the app's `md` breakpoint), used for sidebar vs master–detail.
  let isDesktopLayout = $state(true);
  // Mobile master–detail: 'list' shows the section list, 'detail' shows a section page
  let mobilePanel = $state<"list" | "detail">("list");
  let syncSettings = $state<SyncSettings>(loadSyncSettings());
  let syncBusy = $state(false);
  let syncPassphrase = $state("");
  let syncKeyReady = $state(isSyncUnlocked());
  const syncCategoryOptions: Array<{ id: SyncCategory; label: string }> = [
    { id: "settings", label: "Instellingen" },
    { id: "plan", label: "Friday's Plan (inclusief planinstellingen)" },
    { id: "friends", label: "Vrienden en gedeelde roosters" },
    { id: "notes", label: "AI-geheugen" },
    { id: "quests", label: "XP en missies" },
    { id: "casino", label: "Blackjack-statistieken" },
    { id: "stocks", label: "Aandelen (speelbeurs)" },
    { id: "cards", label: "Cijferkaarten en collectie" },
    { id: "ai", label: "AI-instellingen (zonder API-sleutel)" },
    { id: "letterScan", label: "Automatisch gevonden lettercijfers" },
    { id: "calendar", label: "Lokale agendabewerkingen" },
    { id: "grades", label: "Cijfercombinaties" },
    { id: "chats", label: "AI-gesprekken" },
    { id: "todos", label: "Te doen (staat standaard uit)" },
  ];

  // MCP (built-in loopback server; Rust `set_mcp_server` in mcp_server.rs).
  let mcpStatus = $state<string | null>(null);
  let mcpTokenVisible = $state(false);
  let mcpCopied = $state(false);
  function generateMcpToken(): string {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  function setMcpEnabled(v: boolean): void {
    if (!currentCapabilities().features.mcp) return;
    userSettings.update((s) => ({
      ...s,
      mcpEnabled: v,
      mcpToken: v && !s.mcpToken ? generateMcpToken() : s.mcpToken,
    }));
    if (v) mcpTokenVisible = true;
  }
  async function refreshMcpStatus(): Promise<void> {
    if (!currentCapabilities().features.mcp) return;
    if (isWeb) {
      mcpStatus =
        "Alleen beschikbaar in de app (desktop/Android/iOS), niet in de webversie.";
      return;
    }
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const s = await invoke<{ running: boolean; address: string }>(
        "get_mcp_server_status",
      );
      mcpStatus = s.running ? `Actief op ${s.address}` : "Uit";
    } catch (e) {
      mcpStatus = `Status ophalen mislukt: ${e}`;
    }
  }

  function patchSync(patch: Partial<SyncSettings>): void {
    syncSettings = { ...syncSettings, ...patch };
    saveSyncSettings(syncSettings);
  }

  function setSyncCategory(category: SyncCategory, enabled: boolean): void {
    patchSync({
      categories: {
        ...syncSettings.categories,
        [category]: { enabled },
      },
    });
  }

  async function doSync(direction: "both" | "push" | "pull"): Promise<void> {
    if (!currentCapabilities().features.crossDeviceSync) return;
    if ($personId == null) return;
    syncBusy = true;
    try {
      if (
        (syncSettings.encrypted || syncSettings.remoteEncrypted) &&
        !isSyncUnlocked()
      ) {
        if (!syncPassphrase.trim()) {
          syncStatus.set({
            state: "error",
            message: "Voer eerst je sync-wachtwoord in.",
            at: Date.now(),
            lastResult: null,
          });
          return;
        }
        try {
          await unlockSync(syncPassphrase);
          syncPassphrase = "";
          syncKeyReady = true;
        } catch (err) {
          syncStatus.set({
            state: "error",
            message: `Sync ontgrendelen mislukt: ${err}`,
            at: Date.now(),
            lastResult: null,
          });
          return;
        }
      }
      await runSync($personId, { direction, trigger: "manual" });
    } catch {
      // syncStatus already carries the error message
    } finally {
      syncBusy = false;
      // A fresh device may have adopted the remote date from the index.
      syncSettings = loadSyncSettings();
      syncKeyReady = isSyncUnlocked();
    }
  }

  // Auto-sync can discover that the remote document is encrypted (or that a
  // fresh device adopted a remote date) while this section is open. Reload the
  // persisted settings whenever sync status changes so the password field and
  // date reflect reality without requiring a manual refresh.
  $effect(() => {
    if (!$capabilities.features.crossDeviceSync) return;
    const state = $syncStatus.state;
    if (state === "error" || state === "ok") {
      syncSettings = loadSyncSettings();
      syncKeyReady = isSyncUnlocked();
    }
  });

  // Section navigation items (sidebar on desktop, list on mobile)
  // Web build additionally hides native-only sections (hideOnWeb).
  const demo = isDemoMode();
  const isWeb = isWebBuild();
  const isAndroidApp = !demo && isAndroidTauri();
  const isIOSApp = !demo && isIOSAppRuntime();
  // Device-wide (also true in Safari on iPhone/iPad): drives UI that the
  // iOS app and mobile Safari both cannot honour (permission button,
  // download-folder picker, "gedeeld" export copy).
  const isIOSDevice = !demo && isIOSDeviceRuntime();
  const isDesktopApp = !isWeb && !isAndroidApp && !isIOSApp;
  const startPageOptions = $derived(
    filterStartPageOptions(START_PAGE_OPTIONS, $capabilities.pages),
  );
  const navItems = $derived.by(() => {
    const items = filterSettingsSections(
      sections,
      $capabilities.settingsSections,
    )
      .filter((s) => !s.hideOnWeb || !isWeb)
      .map((s) => ({ id: s.id, title: s.title }));
    items.push({ id: "about", title: "Over de app" });
    items.push({ id: "demo", title: "Demo-modus" });
    return items;
  });
  const activeSectionTitle = $derived(
    navItems.find((n) => n.id === activeSection)?.title ?? "Instellingen",
  );

  // If the active section is gated out for the current provider, fall back to
  // a visible section. The `about`/`demo` pseudo-sections stay reachable.
  $effect(() => {
    const items = navItems;
    if (items.length === 0) return;
    if (items.some((n) => n.id === activeSection)) return;
    const fallback = pickDefaultSettingsSection(
      isWeb,
      $capabilities.settingsSections,
    );
    activeSection = items.some((n) => n.id === fallback)
      ? fallback
      : items[0].id;
    if (!isDesktopLayout) mobilePanel = "list";
  });

  function selectSection(id: string) {
    if (!navItems.some((n) => n.id === id)) return;
    activeSection = id;
    if (!isDesktopLayout) {
      mobilePanel = "detail";
    } else {
      // Scroll the content area back to top for a clean section switch
      document.querySelector(".settings-scroll")?.scrollTo({ top: 0 });
    }
  }

  function goToSectionList() {
    mobilePanel = "list";
  }

  // --- Debug panel state ---
  let debugOpen = $state(false);
  let debugInfo = $state<Record<string, any> | null>(null);
  let debugLoading = $state(false);
  let syncStateRaw = $state<string | null>(null);
  let syncStateVisible = $state(false);
  let clearStateResult = $state<string | null>(null);
  let forceSyncBusy = $state(false);
  let intervalSeconds = $state(900); // 15 min default (WorkManager minimum)
  let intervalResult = $state<string | null>(null);
  let disableSyncAtNight = $state(false);
  let disableSyncAtNightStart = $state(22);
  let disableSyncAtNightEnd = $state(7);
  let disableAllNotifications = $state(false);
  let dndAccessGranted = $state<boolean | null>(null);
  let dndStatus = $state<DndStatus | null>(null);
  let logs = $state<
    { time: string; level: "info" | "warn" | "error"; msg: string }[]
  >([]);
  let exportBusy = $state(false);
  let exportResult = $state<string | null>(null);
  let exportOk = $state(true);
  let logExportBusy = $state(false);
  let logExportResult = $state<string | null>(null);
  let logExportOk = $state(true);
  let logClearBusy = $state(false);
  let offlineBusy = $state(false);
  let offlineMsg = $state<string | null>(null);
  let lastOfflineRun = $state<OfflineLastRun | null>(null);
  let offlineInfo = $state<OfflineStorageInfo | null>(null);
  let offlineCleanBusy = $state(false);

  function bytesText(bytes: number | null | undefined): string {
    if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "—";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024)
      return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }

  async function refreshOfflineInfo() {
    if (!currentCapabilities().features.offlineSave) return;
    try {
      offlineInfo = await getOfflineStorageInfo();
    } catch {
      offlineInfo = null;
    }
  }

  function offlineWhen(ts: number | null): string {
    if (!ts) return "nog niet opgeslagen";
    return new Date(ts).toLocaleString("nl-NL", {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  /** Compacte lijst met mislukte onderdelen van de laatste opslagronde. */
  function offlineFailed(run: OfflineLastRun | null): string {
    if (!run?.failed.length) return "";
    const shown = run.failed.slice(0, 6).join(", ");
    const rest = run.failed.length - 6;
    return rest > 0 ? `${shown} en ${rest} meer` : shown;
  }

  async function doOfflineSync() {
    if (!currentCapabilities().features.offlineSave) return;
    const pid = $personId;
    if (!pid || offlineBusy) return;
    offlineBusy = true;
    offlineMsg = null;
    try {
      const r = await runOfflineSync(pid, { force: true });
      lastOfflineRun = {
        at: Date.now(),
        done: r.done,
        failed: r.failed,
        offline: r.offline,
      };
      offlineMsg = r.offline
        ? "Geen verbinding met Magister — je bewaarde gegevens blijven beschikbaar."
        : r.failed.length
          ? `Opgeslagen, maar ${r.failed.length} onderdeel/onderdelen lukten niet.`
          : "Alles is opgeslagen.";
    } catch (e) {
      offlineMsg = `Opslaan mislukt: ${e}`;
    } finally {
      offlineBusy = false;
      void refreshOfflineInfo();
    }
  }

  async function doOfflineCleanup() {
    if (!currentCapabilities().features.offlineSave) return;
    if (offlineCleanBusy) return;
    offlineCleanBusy = true;
    offlineMsg = null;
    try {
      const removed = await pruneOfflineFiles();
      offlineMsg =
        removed > 0
          ? `${removed} oude bijlage(n) opgeruimd.`
          : "Er waren geen oude bijlagen om op te ruimen.";
      await refreshOfflineInfo();
    } catch (e) {
      offlineMsg = `Opruimen mislukt: ${e}`;
    } finally {
      offlineCleanBusy = false;
    }
  }

  async function doOfflineClear() {
    if (!currentCapabilities().features.offlineSave) return;
    if (
      !confirm(
        "Opgeslagen offline-gegevens wissen? Je kunt ze daarna pas weer offline bekijken nadat ze opnieuw zijn opgeslagen.",
      )
    )
      return;
    await clearOffline();
    lastOfflineRun = null;
    offlineMsg = "Offline-opslag gewist.";
    void refreshOfflineInfo();
  }
  let logClearResult = $state<string | null>(null);
  let logClearOk = $state(true);
  let pickingDir = $state(false);
  let dirError = $state<string | null>(null);

  // --- AI config state ---
  let aiApiKey = $state("");
  let aiBaseUrl = $state("https://api.openai.com/v1");
  let aiModel = $state("gpt-4.1-mini");
  let aiEnabled = $state(false);
  let aiProvider = $state<AiProviderType>("openai");
  let aiMode = $state<AiMode>("auto");
  let aiUseDataAccess = $state(true); // Whether to use tool calling with Magister data
  let aiTesting = $state(false);
  let aiToolsTesting = $state(false);
  let aiTestResult = $state<string | null>(null);
  let aiTestSuccess = $state(false);
  let aiSaving = $state(false);
  let aiLoaded = $state(false);
  let aiShowKey = $state(false);
  /** True when an API key is stored on-device (the key itself is never sent to the frontend). */
  let aiHasKey = $state(false);
  let aiNotesAiCanEdit = $state(true);
  let aiNotesUseInChats = $state(true);
  /** Provider model list for the datalist; never overwrites aiModel. */
  let aiModelOptions = $state<string[]>([]);
  let aiModelsLoading = $state(false);
  let aiModelsNote = $state<string | null>(null);

  // --- AI Geheugen (notes) state ---
  let notesText = $state("");
  let notesLoadedText = $state("");
  let notesRevision = $state(0);
  let notesUpdatedAt = $state("");
  let notesUpdatedBy = $state("user");
  let notesLoading = $state(false);
  let notesSaving = $state(false);
  let notesError = $state<string | null>(null);
  /** AI changed the notes while the user was editing — banner, text kept. */
  let notesConflict = $state(false);
  let notesShowHistory = $state(false);
  let notesHistory = $state<NotesRevision[]>([]);
  let notesHistoryLoading = $state(false);
  let chatsCleared = $state(false);

  // --- AI Diagnose (diagnostics ring buffer) state ---
  let diagEntries = $state<AiDiagEntry[]>([]);
  let diagLoading = $state(false);
  let diagCopied = $state(false);

  // --- AI Schedule settings state ---
  let blockedDay = $state("monday");
  let blockedStart = $state("16:00");
  let blockedEnd = $state("18:00");

  // --- GitHub repo info ---
  let repoStats = $state<{
    stars: number;
    forks: number;
    openIssues: number;
  } | null>(null);
  let repoStatsError = $state<string | null>(null);

  // --- App version (dynamic, from Tauri) ---
  let appVersion = $state("");

  async function openReleasePage(url: string) {
    try {
      await openUrl(url);
    } catch (e) {
      console.error("Release openen mislukt:", e);
    }
  }

  function addLog(level: "info" | "warn" | "error", msg: string) {
    const time = new Date().toLocaleTimeString("nl-NL", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    logs = [{ time, level, msg }, ...logs].slice(0, 50);
  }

  onMount(() => {
    const features = currentCapabilities().features;
    if (features.offlineSave) {
      void loadLastRun().then((run) => {
        lastOfflineRun = run;
      });
      void refreshOfflineInfo();
    }

    isMobile =
      /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(
        navigator.userAgent,
      );

    // Viewport-based layout detection (matches the app's `md` Tailwind breakpoint = 768px)
    const mq = window.matchMedia("(min-width: 768px)");
    isDesktopLayout = mq.matches;
    const onMqChange = (e: MediaQueryListEvent) => {
      isDesktopLayout = e.matches;
    };
    mq.addEventListener("change", onMqChange);
    window.addEventListener("resize", onMqChange as any);

    if (features.notifications) {
      // Load sync interval from native
      getSyncInterval()
        .then((interval) => {
          if (interval && interval > 0) {
            intervalSeconds = interval;
            if (isAndroidApp) {
              const minutes = Math.round(interval / 60);
              if ([5, 10, 15, 30, 60].includes(minutes)) {
                userSettings.update((s) => ({
                  ...s,
                  notifyIntervalMinutes: minutes,
                }));
              }
            }
          }
        })
        .catch((e) => {
          console.error("Failed to load sync interval", e);
        });

      getNightSleepConfig()
        .then((config) => {
          if (config) {
            disableSyncAtNight = config.enabled;
            disableSyncAtNightStart = config.startHour;
            disableSyncAtNightEnd = config.endHour;
            if (isAndroidApp) {
              userSettings.update((s) => ({
                ...s,
                notifyNightSleep: config.enabled === true,
                notifyNightSleepStart: config.startHour,
                notifyNightSleepEnd: config.endHour,
              }));
            }
          }
        })
        .catch((e) => {
          console.error("Failed to load night sleep config", e);
        });

      getDisableAllNotifications()
        .then((disabled) => {
          disableAllNotifications = disabled;
          if (isAndroidApp) {
            userSettings.update((s) => ({
              ...s,
              notifyEnabled: !disabled,
            }));
          }
        })
        .catch((e) => {
          console.error("Failed to load disable all notifications config", e);
        });

      if (!isAndroidApp) {
        void getDefaultNotifyAdapter()
          .permission()
          .then((permission) => {
            notifyPermission = permission;
          })
          .catch(() => {
            notifyPermission = "unsupported";
          });
      }

      getDndAccessStatus()
        .then((granted) => {
          dndAccessGranted = granted;
        })
        .catch((e) => {
          console.error("Failed to load DND access status", e);
        });

      if (isAndroidApp) {
        void refreshDndStatus();
      }

      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          getDndAccessStatus()
            .then((granted) => {
              dndAccessGranted = granted;
            })
            .catch(() => {});
          if (isAndroidApp) void refreshDndStatus();
          if (!isAndroidApp) {
            void getDefaultNotifyAdapter()
              .permission()
              .then((permission) => {
                notifyPermission = permission;
              })
              .catch(() => {});
          }
        }
      });
    }

    // Fetch GitHub repo stats (never in the demo: zero network calls).
    if (!demo) {
      fetch("https://api.github.com/repos/JPDeerenberg/friday")
        .then((r) => {
          if (!r.ok) throw new Error(`Status ${r.status}`);
          return r.json();
        })
        .then((data) => {
          repoStats = {
            stars: data.stargazers_count,
            forks: data.forks_count,
            openIssues: data.open_issues_count,
          };
        })
        .catch((e) => {
          repoStatsError = `Kon repo info niet laden: ${e.message || e}`;
        });
    }

    // Load running app version (dynamic — replaces the old hardcoded footer)
    getCurrentVersion()
      .then((v) => {
        appVersion = v;
      })
      .catch(() => {});

    // Load AI config only when the provider supports AI.
    if (features.aiChat) {
      getAiConfig()
        .then((config: AiConfig) => {
          aiApiKey = config.api_key;
          aiHasKey = config.has_api_key;
          aiBaseUrl = config.base_url;
          aiModel = config.model;
          aiEnabled = config.enabled;
          aiProvider = config.provider || "openai";
          aiMode = config.ai_mode ?? "auto";
          aiUseDataAccess = config.use_data_access ?? true;
          aiNotesAiCanEdit = config.ai_notes_ai_can_edit ?? true;
          aiNotesUseInChats = config.ai_notes_use_in_chats ?? true;
          aiModelOptions = [];
          aiLoaded = true;
          // Best-effort: a 404/offline just keeps the static suggestions.
          if (config.enabled && (config.has_api_key || config.api_key)) {
            void refreshAiModelOptions();
          }
        })
        .catch((e) => {
          console.error("Failed to load AI config", e);
          aiLoaded = true;
        });
    }
  });

  function goBack() {
    currentPage.set(getStartPage());
  }

  // Demo pack for the card reveal (nothing gets recorded).
  let showRevealPreview = $state(false);
  const sampleCards = (() => {
    const rows: Array<[number, string, string]> = [
      [-2, "6,2", "Nederlands"],
      [-3, "3,8", "Scheikunde"],
      [-7, "7,1", "Engels"],
      [-1, "8,0", "Wiskunde B"],
      [-5, "9,0", "Natuurkunde"],
      [-6, "10", "Biologie"],
      [-8, "V", "Geschiedenis"],
    ];
    const grades = rows.map(([id, value, subject], i) => ({
      CijferId: id,
      CijferStr: value,
      IsVoldoende: value === "V" || Number(value.replace(",", ".")) >= 5.5,
      DatumIngevoerd: `2026-09-0${i + 1}T10:00:00`,
      Weging: i === 5 ? 3 : 1,
      CijferKolom: {
        Id: 1,
        KolomNaam: "Toets",
        KolomOmschrijving: "Voorbeeld",
        KolomSoort: 1,
      },
      Vak: { Id: i, Afkorting: "", Omschrijving: subject, Volgnr: i },
    })) as unknown as Parameters<typeof buildCards>[0];
    return [...buildCards(grades, { threshold: 5.5 }).values()];
  })();

  // Two-step reset: first tap arms it, second tap (within 4s) hides the collection again.
  let resetArmed = $state(false);
  function armOrResetCollection() {
    if (resetArmed) {
      resetCollection();
      resetArmed = false;
      return;
    }
    resetArmed = true;
    setTimeout(() => (resetArmed = false), 4000);
  }

  function updateToggle(id: string, value: boolean) {
    userSettings.update((s) => ({ ...s, [id]: value }));
    if (id === "notifyAutoDnd" || id === "notifyDndIncludeOther") {
      scheduleDndStatusRefresh();
    }
  }

  function updateNumber(id: string, value: string) {
    const num = parseFloat(value);
    if (!isNaN(num)) {
      if (id === "notifyNightSleepStart" || id === "notifyNightSleepEnd") {
        const hour = Math.min(23, Math.max(0, Math.trunc(num)));
        userSettings.update((s) => ({ ...s, [id]: hour }));
        return;
      }
      userSettings.update((s) => ({ ...s, [id]: num }));
    }
  }

  /** Popup met voorbeeldgegevens (werkt ook zonder Android). */
  function previewCalendarChanges() {
    const at = (h: number, m = 0, plusDays = 0) => {
      const d = new Date();
      d.setDate(d.getDate() + plusDays);
      d.setHours(h, m, 0, 0);
      return d.toISOString();
    };
    calendarChangesPopup.set([
      {
        id: 1,
        title: "wisk - 4A",
        start: at(10, 0),
        end: at(10, 50),
        kinds: ["cancelled"],
      },
      {
        id: 2,
        title: "enta - 4A",
        start: at(13, 10, 1),
        end: at(14, 0, 1),
        kinds: ["moved", "room"],
        oldStart: at(11, 0, 1),
        oldEnd: at(11, 50, 1),
        oldRoom: "A1.04",
        newRoom: "B2.11",
      },
      {
        id: 3,
        title: "bio - 4A",
        start: at(9, 0, 1),
        end: at(9, 50, 1),
        kinds: ["teacher"],
        oldTeacher: "Jansen",
        newTeacher: "de Vries",
      },
    ]);
  }

  async function testNotificationType(
    type: string,
    title: string,
    message: string,
  ) {
    if (!currentCapabilities().features.notifications) return;
    testingNotification = type;
    notifyTestResult = null;
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      let result;
      switch (type) {
        case "message":
          result = await notifyNewMessage(title, message, "Test Sender");
          break;
        case "grade":
          result = await notifyNewGrade(title, message, "12345");
          break;
        case "deadline":
          result = await notifyDeadline(title, message, "67890");
          break;
        case "calendar":
          result = await notifyCalendarChange(title, message, "event_123");
          break;
        default:
          result = await triggerTestNotification();
      }
      if (result && result.shown === false) {
        notifyTestResult = {
          ok: false,
          text:
            result.reason === "error"
              ? `Melding niet verstuurd: ${result.error ?? "onbekende fout"}.`
              : result.reason === "permission"
                ? notifyPermission === "denied"
                  ? "Meldingen zijn geblokkeerd. Zet ze aan met de knop hierboven."
                  : "Meldingen staan nog niet aan. Zet ze aan met de knop hierboven en probeer opnieuw."
                : result.reason === "unsupported" && isIOSDevice
                  ? "Meldingen zijn op dit apparaat niet beschikbaar."
                  : result.reason === "unsupported"
                    ? "Deze omgeving ondersteunt geen meldingen (de meldingsplugin is niet beschikbaar)."
                    : `Melding niet verstuurd (${result.reason ?? "onbekend"}).`,
        };
      } else {
        notifyTestResult = { ok: true, text: "Testmelding verstuurd." };
      }
    } catch (e) {
      notifyTestResult = { ok: false, text: `Mislukt: ${String(e)}` };
    } finally {
      testingNotification = null;
    }
  }

  function notifyPermissionLabel(): string {
    return notifyPermission === "granted"
      ? "Meldingen staan aan"
      : "Meldingen aanzetten";
  }

  function notifyPermissionDescription(): string {
    // First, before the web/desktop remediation texts below: on iOS neither
    // the browser instructions nor the Windows/Linux system-settings paths
    // apply.
    if (isIOSApp) {
      return "Op iPhone en iPad plant Friday alleen vooraf een melding voor deadlines en toetsen. Nieuwe cijfers of berichten kan de app niet detecteren terwijl hij gesloten is.";
    }
    if (isIOSDevice) {
      return "Meldingen werken alleen in de Friday-app op iPhone en iPad.";
    }
    if (notifyPermission === "granted") {
      return isWeb
        ? "Meldingen werken zolang Friday in deze browser open is. Sluit je het tabblad, dan stopt het controleren."
        : "Friday controleert op de achtergrond nieuwe cijfers, berichten, opdrachten en agendawijzigingen.";
    }
    if (notifyPermission === "denied") {
      return isWeb
        ? "Meldingen zijn geblokkeerd. Klik op het slotje in de adresbalk en zet Meldingen op Toestaan (Chrome/Edge: Instellingen → Website-instellingen → Meldingen; Firefox: Instellingen → Privacy → Meldingen)."
        : "Meldingen zijn geblokkeerd in je systeeminstellingen. Windows: Instellingen → Systeem → Meldingen. Linux: meldingsinstellingen van je desktopomgeving.";
    }
    if (notifyPermission === "unsupported") {
      return "Deze omgeving ondersteunt geen systeemmeldingen. De meldingenpagina blijft wel werken.";
    }
    return "Zet meldingen aan om nieuwe cijfers, berichten, deadlines en agendawijzigingen te ontvangen.";
  }

  async function requestNotifyPermission() {
    if (!currentCapabilities().features.notifications) return;
    notifyTestResult = null;
    try {
      const permission = await getDefaultNotifyAdapter().request();
      notifyPermission = permission;
      if (permission === "granted") {
        if (isIOSApp && $personId != null) {
          void refreshIosScheduledNotifications($personId, {
            enabled: $userSettings.notifyEnabled !== false,
            requestPermission: false,
          });
        }
        notifyTestResult = { ok: true, text: "Meldingen staan nu aan." };
      } else if (permission === "denied") {
        notifyTestResult = {
          ok: false,
          text: "Meldingen zijn geweigerd. Volg de instructies hierboven om ze alsnog aan te zetten.",
        };
      } else {
        notifyTestResult = {
          ok: false,
          text: "Meldingen zijn nog niet toegestaan.",
        };
      }
    } catch (e) {
      notifyTestResult = {
        ok: false,
        text: `Kon meldingen niet aanvragen: ${String(e)}`,
      };
    }
  }

  function isTestBusy(id: string) {
    const type =
      id === "testBasic"
        ? "test"
        : id.startsWith("test")
          ? id.slice(4).toLowerCase()
          : null;
    return type !== null && testingNotification === type;
  }

  function getCompactAction(section: any, settingId: string) {
    return section.settings.find(
      (setting: any) => setting.compactFor === settingId,
    );
  }

  async function refreshDndStatus() {
    try {
      dndStatus = await getDndStatus();
    } catch {
      dndStatus = null;
    }
  }

  function scheduleDndStatusRefresh() {
    if (!isAndroidApp) return;
    setTimeout(() => void refreshDndStatus(), 800);
  }

  function formatDndTime(ms: number): string {
    try {
      const date = new Date(ms);
      const today = new Date();
      const sameDay = date.toDateString() === today.toDateString();
      const time = date.toLocaleTimeString("nl-NL", {
        hour: "2-digit",
        minute: "2-digit",
      });
      if (sameDay) return time;
      const day = date.toLocaleDateString("nl-NL", {
        weekday: "short",
        day: "numeric",
        month: "short",
      });
      return `${day} ${time}`;
    } catch {
      return "";
    }
  }

  async function openDndSettings() {
    if (!currentCapabilities().features.notifications) return;
    try {
      if (dndAccessGranted === true) {
        await triggerDndTest();
      } else {
        const { invoke } = await import("@tauri-apps/api/core");
        await invoke("open_notification_policy_settings");
      }
    } catch (e) {
      alert("Kan instellingen niet openen: " + e);
    }
  }

  function dndActionLabel() {
    return dndAccessGranted === true ? "Test DND" : "DND Toegang";
  }

  function dndActionDescription() {
    return dndAccessGranted === true
      ? "Zet Niet Storen vijf seconden aan en daarna weer uit."
      : "Open Android instellingen voor Niet Storen toegang.";
  }

  // --- Debug actions ---
  async function loadDebugInfo() {
    if (
      !currentCapabilities().features.crossDeviceSync &&
      !currentCapabilities().features.notifications
    )
      return;
    debugLoading = true;
    addLog("info", "Fetching debug info...");
    try {
      const raw = await getDebugInfo();
      debugInfo = JSON.parse(raw);
      addLog(
        "info",
        `Debug info loaded. Token: ${debugInfo?.tokenFile?.exists ? "aanwezig" : "ontbreekt"}`,
      );
    } catch (e) {
      addLog("error", `Failed to load debug info: ${e}`);
      debugInfo = null;
    } finally {
      debugLoading = false;
    }
  }

  async function loadSyncState() {
    if (
      !currentCapabilities().features.crossDeviceSync &&
      !currentCapabilities().features.notifications
    )
      return;
    addLog("info", "Fetching sync_state.json...");
    try {
      const result = await getSyncStateDebug();
      syncStateRaw = result;
      syncStateVisible = true;
      if (result.startsWith("STATE_FILE_NOT_FOUND")) {
        const paths = result.split("\n").slice(2).join(", ");
        addLog("warn", `State file not found. Checked: ${paths}`);
      } else {
        const pathLine = result.split("\n")[0] ?? "";
        addLog(
          "info",
          `State file gevonden — ${pathLine} (${result.length} chars)`,
        );
      }
    } catch (e) {
      addLog("error", `Failed to read state: ${e}`);
      syncStateRaw = `Error: ${e}`;
      syncStateVisible = true;
    }
  }

  async function doClearState() {
    if (
      !currentCapabilities().features.crossDeviceSync &&
      !currentCapabilities().features.notifications
    )
      return;
    addLog("warn", "Clearing sync state...");
    try {
      clearStateResult = await clearSyncState();
      addLog("info", `State cleared: ${clearStateResult}`);
      syncStateRaw = null;
      syncStateVisible = false;
      await new Promise((r) => setTimeout(r, 800));
      await loadDebugInfo();
    } catch (e) {
      clearStateResult = `Error: ${e}`;
      addLog("error", `Clear state failed: ${e}`);
    }
  }

  async function doForceSync() {
    if (
      !currentCapabilities().features.crossDeviceSync &&
      !currentCapabilities().features.notifications
    )
      return;
    forceSyncBusy = true;
    addLog("info", "Triggering force sync...");
    try {
      await triggerSync();
      addLog("info", "Force sync triggered — wachten op resultaat...");
      await new Promise((r) => setTimeout(r, 5000));
      addLog("info", "Auto-refresh na sync...");
      await loadDebugInfo();
      await loadSyncState();
    } catch (e) {
      addLog("error", `Force sync failed: ${e}`);
    } finally {
      forceSyncBusy = false;
    }
  }

  async function applyInterval() {
    if (!currentCapabilities().features.notifications) return;
    const clamped = Math.max(900, intervalSeconds); // WorkManager 15-min floor
    addLog(
      "info",
      `Setting interval to ${clamped}s (${Math.round(clamped / 60)} min)...`,
    );
    try {
      intervalResult = await setSyncInterval(clamped);
      const minutes = Math.round(clamped / 60);
      if ([5, 10, 15, 30, 60].includes(minutes)) {
        userSettings.update((s) => ({ ...s, notifyIntervalMinutes: minutes }));
      }
      addLog("info", `Interval set: ${intervalResult}`);
    } catch (e) {
      intervalResult = `Error: ${e}`;
      addLog("error", `Set interval failed: ${e}`);
    }
  }

  async function applyNightSleep() {
    if (!currentCapabilities().features.notifications) return;
    addLog(
      "info",
      `Setting night sleep to ${disableSyncAtNight} (${disableSyncAtNightStart}-${disableSyncAtNightEnd})...`,
    );
    try {
      const result = await setNightSleepConfig(
        disableSyncAtNight,
        disableSyncAtNightStart,
        disableSyncAtNightEnd,
      );
      userSettings.update((s) => ({
        ...s,
        notifyNightSleep: disableSyncAtNight,
        notifyNightSleepStart: disableSyncAtNightStart,
        notifyNightSleepEnd: disableSyncAtNightEnd,
      }));
      addLog("info", `Night sleep set: ${result}`);
    } catch (e) {
      addLog("error", `Set night sleep failed: ${e}`);
    }
  }

  async function applyDisableAllNotifications() {
    if (!currentCapabilities().features.notifications) return;
    addLog(
      "info",
      `Setting disable all notifications to ${disableAllNotifications}...`,
    );
    try {
      const result = await setDisableAllNotifications(disableAllNotifications);
      userSettings.update((s) => ({
        ...s,
        notifyEnabled: !disableAllNotifications,
      }));
      addLog("info", `Disable notifications set: ${result}`);
    } catch (e) {
      addLog("error", `Set disable notifications failed: ${e}`);
    }
  }

  async function doExport() {
    if (!currentCapabilities().features.exportData) return;
    exportBusy = true;
    exportResult = null;
    addLog("info", "Exporteren gestart...");
    try {
      const result = await exportAllData($userSettings.downloadDir || "");
      if (result.success) {
        // Warnings (e.g. "cijfers: ...") used to be dropped here, so a partial
        // export looked like a complete one. Always show them.
        const warning = result.error ? `\nLet op: ${result.error}` : "";
        if (isMobile) {
          const zipFile = result.files[0] ?? "friday-export.zip";
          exportOk = true;
          if (result.location === "shared") {
            // iOS: the Rust side presented the native share sheet.
            exportResult = `1 zip-bestand gedeeld: ${zipFile}${warning}`;
            addLog("info", `Export voltooid: ${zipFile} gedeeld`);
          } else if (result.location) {
            // Android: the Rust side shared/saved the zip and reports where.
            exportResult = `1 zip-bestand in ${result.location}: ${zipFile}${warning}`;
            addLog("info", `Export voltooid: ${zipFile} in ${result.location}`);
          } else if (demo) {
            // Demo mode takes the web Blob download path, never the Rust
            // share sheet — don't claim a share that didn't happen.
            exportResult = `Export gestart (demo): ${zipFile}${warning}`;
            addLog("info", `Export gestart (demo): ${zipFile}`);
          } else if (isIOSDevice) {
            // iOS: the zip exists on-device but nothing was shared/saved
            // yet (Rust only sets `location` on Android) — don't claim a
            // share that never happened.
            exportResult = `Export gemaakt op dit apparaat (delen volgt in een update): ${zipFile}${warning}`;
            addLog("info", `Export voltooid: ${zipFile} (nog niet gedeeld)`);
          } else {
            exportResult = `1 zip-bestand gedeeld: ${zipFile}${warning}`;
            addLog("info", `Export voltooid: ${zipFile} gedeeld`);
          }
        } else {
          const fileList = result.files.join(", ");
          exportOk = true;
          exportResult = `${result.files.length} bestanden geëxporteerd: ${fileList}${warning}`;
          addLog("info", `Export voltooid: ${result.files.length} bestanden`);
        }
        if (result.error)
          addLog("warn", `Export met waarschuwingen: ${result.error}`);
      } else {
        exportOk = false;
        exportResult = `Fout: ${result.error ?? "Onbekende fout"}`;
        addLog("error", `Export mislukt: ${result.error}`);
      }
    } catch (e) {
      exportOk = false;
      exportResult = `Fout: ${e}`;
      addLog("error", `Export mislukt: ${e}`);
    } finally {
      exportBusy = false;
    }
  }

  async function doExportLog() {
    if (!currentCapabilities().features.exportData) return;
    logExportBusy = true;
    logExportResult = null;
    addLog("info", "Logbestand exporteren gestart...");
    try {
      const result = await exportDebugLog($userSettings.downloadDir || "");
      if (result.success) {
        logExportOk = true;
        // LogExportResult has no location/share field: the Rust side shares
        // the zip on Android (JNI) and iOS (UIActivityViewController).
        logExportResult = isIOSDevice
          ? `Logbestand gedeeld: ${result.file_name}`
          : isMobile
            ? `Logbestand gedeeld: ${result.file_name}`
            : `Logbestand geëxporteerd: ${result.file_name}`;
        addLog("info", `Log-export voltooid: ${result.file_name}`);
      } else if (result.error) {
        logExportOk = false;
        logExportResult = `Fout: ${result.error}`;
        addLog("error", `Log-export mislukt: ${result.error}`);
      }
      // else: user cancelled the folder picker on desktop — no message needed
    } catch (e) {
      logExportOk = false;
      logExportResult = `Fout: ${e}`;
      addLog("error", `Log-export mislukt: ${e}`);
    } finally {
      logExportBusy = false;
    }
  }

  async function doClearLogs() {
    if (!currentCapabilities().features.exportData) return;
    if (
      !confirm(
        "Weet je zeker dat je alle logbestanden wilt wissen? Oude logs zijn daarna niet meer terug te halen.",
      )
    ) {
      return;
    }
    logClearBusy = true;
    logClearResult = null;
    addLog("info", "Logbestanden wissen gestart...");
    try {
      const result = await clearDebugLogs();
      if (result.success) {
        logClearOk = true;
        logClearResult = `${result.cleared} logbestand(en) gewist — nieuwe logs beginnen schoon.`;
        addLog("info", `Logs gewist: ${result.cleared} bestand(en)`);
      } else if (result.error) {
        logClearOk = false;
        logClearResult = `Fout: ${result.error}`;
        addLog("error", `Log-wissen mislukt: ${result.error}`);
      }
    } catch (e) {
      logClearOk = false;
      logClearResult = `Fout: ${e}`;
      addLog("error", `Log-wissen mislukt: ${e}`);
    } finally {
      logClearBusy = false;
    }
  }

  async function pickDownloadDir() {
    if (
      !currentCapabilities().features.offlineSave &&
      !currentCapabilities().features.exportData
    )
      return;
    pickingDir = true;
    dirError = null;
    try {
      // Android: the dialog plugin cannot pick a folder there, so the app has
      // its own picker (see FridayBridge.pickFolder). The chosen folder is
      // stored as a content:// URI and downloads/exports are saved into it.
      const bridge = getNativeFolderBridge();
      if (bridge) {
        const folder = await pickFolderViaBridge(bridge);
        if (folder) {
          userSettings.update((s) => ({ ...s, downloadDir: folder.uri }));
          addLog("info", `Downloadmap gekozen: ${folder.name}`);
        }
        return;
      }
      if (isAndroidWebView()) {
        dirError =
          "Deze versie van de app kan nog geen map kiezen. Werk de app bij en probeer het opnieuw.";
        return;
      }
      const selected = await open({
        directory: true,
        multiple: false,
        title: "Kies downloadmap",
      });
      if (selected && typeof selected === "string") {
        userSettings.update((s) => ({ ...s, downloadDir: selected }));
      }
    } catch (e) {
      console.error("Map kiezen mislukt:", e);
      dirError = `Map kiezen mislukt: ${e instanceof Error ? e.message : e}`;
      addLog("error", `Map kiezen mislukt: ${e}`);
    } finally {
      pickingDir = false;
    }
  }

  function clearDownloadDir() {
    dirError = null;
    userSettings.update((s) => ({ ...s, downloadDir: "" }));
  }

  function toggleDebug() {
    if (
      !currentCapabilities().features.crossDeviceSync &&
      !currentCapabilities().features.notifications
    )
      return;
    debugOpen = !debugOpen;
    if (debugOpen && !debugInfo) loadDebugInfo();
  }

  /**
   * Fetch the provider's model list for the datalist. Uses the saved config
   * (so save first when you just changed the provider) and never touches
   * `aiModel`: a 404 or an empty list only falls back to the static examples.
   */
  async function refreshAiModelOptions() {
    if (!currentCapabilities().features.aiChat) return;
    aiModelsLoading = true;
    aiModelsNote = null;
    try {
      const models = await listAiModels();
      if (models.length > 0) {
        aiModelOptions = models;
        aiModelsNote = `${models.length} modellen gevonden.`;
      } else {
        aiModelOptions = AI_PROVIDERS[aiProvider].models;
        aiModelsNote =
          "Geen modellenlijst ontvangen; de voorbeelden hieronder blijven staan.";
      }
    } catch {
      aiModelOptions = AI_PROVIDERS[aiProvider].models;
      aiModelsNote =
        "Kon de modellenlijst niet ophalen; de voorbeelden hieronder blijven staan.";
    } finally {
      aiModelsLoading = false;
    }
  }

  async function saveAiConfig() {
    if (!currentCapabilities().features.aiChat) return;
    aiSaving = true;
    try {
      await setAiConfig(
        aiApiKey,
        aiBaseUrl,
        aiModel,
        aiEnabled,
        aiProvider,
        aiUseDataAccess,
        aiNotesAiCanEdit,
        aiNotesUseInChats,
        aiMode,
      );
      aiTestResult = null;
    } catch (e) {
      aiTestResult = `Opslaan mislukt: ${e}`;
      aiTestSuccess = false;
    } finally {
      aiSaving = false;
    }
  }

  async function testAiConnection() {
    if (!currentCapabilities().features.aiChat) return;
    aiTesting = true;
    aiTestResult = null;
    try {
      // Save first, then test
      await setAiConfig(
        aiApiKey,
        aiBaseUrl,
        aiModel,
        true,
        aiProvider,
        aiUseDataAccess,
        aiNotesAiCanEdit,
        aiNotesUseInChats,
        aiMode,
      );
      const valid = await validateAiKey();
      if (valid) {
        aiTestResult = "Verbinding succesvol! AI is klaar voor gebruik.";
        aiTestSuccess = true;
      } else {
        aiTestResult = "Verbinding mislukt. Controleer je API-sleutel en URL.";
        aiTestSuccess = false;
      }
    } catch (e) {
      aiTestResult = `Fout: ${e}`;
      aiTestSuccess = false;
    } finally {
      aiTesting = false;
    }
  }

  /** Probeert één tool-aanroep: alleen bruikbaar met data-toegang en een persoon. */
  async function testAiTools() {
    if (!currentCapabilities().features.aiChat) return;
    const pid = $personId;
    if (pid == null) {
      aiTestResult = "Log eerst in om tools te testen (persoon-ID ontbreekt).";
      aiTestSuccess = false;
      return;
    }
    if (!aiUseDataAccess) {
      aiTestResult =
        "Zet eerst 'Toegang tot schoolgegevens' aan om tools te testen.";
      aiTestSuccess = false;
      return;
    }
    aiToolsTesting = true;
    aiTestResult = null;
    try {
      // Save first, then test — same contract as testAiConnection.
      await setAiConfig(
        aiApiKey,
        aiBaseUrl,
        aiModel,
        true,
        aiProvider,
        aiUseDataAccess,
        aiNotesAiCanEdit,
        aiNotesUseInChats,
        aiMode,
      );
      const result = await aiChatWithTools(
        [
          {
            role: "user",
            content:
              "Roep de tool get_today_summary aan en antwoord daarna met precies: OK.",
          },
        ],
        "Test vanuit Instellingen: controleer of tool calling werkt.",
        pid,
      );
      const toolCalls = result.trace.reduce(
        (total, turn) => total + turn.calls.length,
        0,
      );
      if (toolCalls > 0) {
        aiTestResult = "Tool-aanroep gelukt! Het model kan tools gebruiken.";
        aiTestSuccess = true;
      } else {
        aiTestResult =
          "Model ondersteunt geen tools of de test gaf geen tool-aanroep.";
        aiTestSuccess = false;
      }
    } catch (e) {
      aiTestResult = `Fout: ${e}`;
      aiTestSuccess = false;
    } finally {
      aiToolsTesting = false;
    }
  }

  // --- AI Geheugen (notes) ---
  function applyNotesSnapshot(snap: {
    content: string;
    revision: number;
    updated_at: string;
    updated_by: string;
  }) {
    notesText = snap.content;
    notesLoadedText = snap.content;
    notesRevision = snap.revision;
    notesUpdatedAt = snap.updated_at;
    notesUpdatedBy = snap.updated_by;
    notesConflict = false;
    notesError = null;
  }

  async function loadNotes() {
    if (!currentCapabilities().features.aiChat) return;
    notesLoading = true;
    try {
      applyNotesSnapshot(await getNotes());
    } catch (e) {
      notesError = `Notities laden mislukt: ${e}`;
    } finally {
      notesLoading = false;
    }
  }

  function notesDirty(): boolean {
    return notesText !== notesLoadedText;
  }

  function notesCount(): number {
    return Array.from(notesText).length;
  }

  function notesLastUpdated(): string {
    if (!notesUpdatedAt) return "—";
    const d = new Date(notesUpdatedAt);
    if (Number.isNaN(d.getTime())) return "—";
    return d.toLocaleString("nl-NL", {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  async function saveNotesUi() {
    if (!currentCapabilities().features.aiChat) return;
    notesSaving = true;
    try {
      applyNotesSnapshot(await saveNotes(notesText, notesRevision));
    } catch (e) {
      const msg = String(e);
      if (/conflict/i.test(msg)) {
        // Keep the user's text in the box — nothing is lost.
        notesConflict = true;
        notesError = null;
      } else {
        notesError = `Opslaan mislukt: ${e}`;
      }
    } finally {
      notesSaving = false;
    }
  }

  async function toggleNotesHistory() {
    if (!currentCapabilities().features.aiChat) return;
    notesShowHistory = !notesShowHistory;
    if (notesShowHistory && notesHistory.length === 0) {
      notesHistoryLoading = true;
      try {
        notesHistory = await getNotesHistory();
      } catch (e) {
        notesError = `Geschiedenis laden mislukt: ${e}`;
      } finally {
        notesHistoryLoading = false;
      }
    }
  }

  async function restoreNotesUi(revision: number) {
    if (!currentCapabilities().features.aiChat) return;
    notesSaving = true;
    try {
      applyNotesSnapshot(await restoreNotesRevision(revision));
      notesHistory = await getNotesHistory();
    } catch (e) {
      notesError = `Herstellen mislukt: ${e}`;
    } finally {
      notesSaving = false;
    }
  }

  async function clearNotesUi() {
    if (!currentCapabilities().features.aiChat) return;
    if (
      !confirm(
        "Weet je zeker dat je alle notities wilt wissen? Dit kan niet ongedaan worden gemaakt.",
      )
    ) {
      return;
    }
    notesSaving = true;
    try {
      applyNotesSnapshot(await clearNotes());
      notesHistory = await getNotesHistory();
    } catch (e) {
      notesError = `Wissen mislukt: ${e}`;
    } finally {
      notesSaving = false;
    }
  }

  async function clearChatsUi() {
    if (!currentCapabilities().features.aiChat) return;
    if (
      !confirm(
        "Weet je zeker dat je alle bewaarde gesprekken wilt wissen? Dit kan niet ongedaan worden gemaakt.",
      )
    ) {
      return;
    }
    try {
      await clearAllConversations();
      chatsCleared = true;
      setTimeout(() => (chatsCleared = false), 3000);
    } catch {
      // Clearing is best-effort here; logout always clears.
    }
  }

  async function loadDiag() {
    if (!currentCapabilities().features.aiChat) return;
    diagLoading = true;
    try {
      diagEntries = await getAiDiagnostics();
    } catch {
      diagEntries = [];
    } finally {
      diagLoading = false;
    }
  }

  async function copyDiag() {
    try {
      await navigator.clipboard.writeText(diagnosticsText());
      diagCopied = true;
      setTimeout(() => (diagCopied = false), 2000);
    } catch {
      // Clipboard unavailable — entries stay visible below.
    }
  }

  async function clearDiagUi() {
    if (!currentCapabilities().features.aiChat) return;
    try {
      await clearAiDiagnostics();
      diagEntries = [];
    } catch {
      // Best-effort.
    }
  }

  /** Live update while Settings is open (plan 4.6). */
  function onNotesChangedExternally() {
    if (!currentCapabilities().features.aiChat) return;
    if (notesDirty() || document.activeElement?.id === "aiNotesText") {
      // Never clobber unsaved edits — banner instead.
      notesConflict = true;
      return;
    }
    void loadNotes();
    if (notesShowHistory) {
      getNotesHistory()
        .then((h) => (notesHistory = h))
        .catch(() => {});
    }
  }

  let notesUnlisten: (() => void) | null = null;

  onMount(() => {
    if (!currentCapabilities().features.aiChat) return;
    void loadNotes();
    if (isWeb) {
      const handler = () => onNotesChangedExternally();
      window.addEventListener("friday:ai-notes-changed", handler);
      notesUnlisten = () =>
        window.removeEventListener("friday:ai-notes-changed", handler);
    } else {
      import("@tauri-apps/api/event")
        .then(({ listen }) =>
          listen("ai-notes-changed", () => onNotesChangedExternally()),
        )
        .then((unlisten) => {
          notesUnlisten = unlisten;
        })
        .catch(() => {});
    }
  });

  onDestroy(() => {
    notesUnlisten?.();
    notesUnlisten = null;
  });

  const sections: any[] = [
    {
      id: "ai",
      title: "AI Assistent",
      description:
        "Configureer AI voor studiedvies, cijferanalyse, samenvattingen en meer.",
      isAi: true,
      // Web uses your own provider key (BYO), proxied per-request and never
      // stored server-side — same Settings form works on both builds.
    },
    {
      id: "aiSchedule",
      title: "AI Planning",
      description:
        "Beheer slaaptijden en blokkades voor de AI-planning (Friday's Plan).",
      isAiSchedule: true,
    },
    {
      id: "sync",
      title: "Synchronisatie",
      description:
        "Kies welke gegevens tussen je apparaten synchroniseren via een verborgen Magister-afspraak.",
      isSync: true,
    },
    {
      id: "mcp",
      title: "MCP (AI-agents)",
      description:
        "Koppel een AI-agent aan Friday via de ingebouwde MCP-server op dit apparaat.",
      isMcp: true,
    },
    {
      id: "dashboard",
      title: "Dashboard",
      description:
        "Kies welke blokken je op het dashboard ziet en in welke volgorde.",
      settings: [],
    },
    {
      id: "widgets",
      title: "Widgets",
      description:
        "Kies wat er op je beginscherm-widgets staat (Android en iPhone). Op Android kun je dit per widget verder aanpassen bij het plaatsen.",
      settings: [
        {
          id: "widgetLessons",
          label: "Lessen",
          description: "Eerstvolgende lessen met tijd en lokaal.",
          type: "toggle",
        },
        {
          id: "widgetHomework",
          label: "Huiswerk",
          description: "Openstaand huiswerk dat binnenkort af moet.",
          type: "toggle",
        },
        {
          id: "widgetTodos",
          label: "Taken",
          description: "Je openstaande taken (Te doen) met deadline.",
          type: "toggle",
        },
        {
          id: "widgetXp",
          label: "Level en XP",
          description: "Je huidige level en XP-saldo in de widgetkop.",
          type: "toggle",
        },
        {
          id: "widgetGrades",
          label: "Cijfers (alleen geopende)",
          description:
            "Toon alleen cijfers die je al geopend hebt als kaart. Verborgen cijfers komen nooit in de widget. Standaard uit.",
          type: "toggle",
        },
      ],
    },
    {
      id: "algemeen",
      title: "Algemeen",
      settings: [
        {
          id: "startPage",
          label: "Startpagina",
          description: "De pagina die opent als je de app start.",
          type: "select",
          options: START_PAGE_OPTIONS,
        },
        {
          id: "teacherNames",
          label: "Docentnamen",
          description: "Geef docenten een eigen naam. Geldt overal in de app.",
          type: "teachers-editor",
        },
        {
          id: "gamesEnabled",
          label: "Spelletjes",
          description:
            "Toon de Spellen-pagina met Blackjack en de speelbeurs. Uit: de spelletjes zijn verborgen; op de Spellen-pagina zelf lees je hoe je ze weer aanzet.",
          type: "toggle",
        },
      ],
    },
    {
      id: "agenda",
      title: "Agenda",
      settings: [
        {
          id: "showWeekend",
          label: "Toon Weekend",
          description: "Laat zaterdag en zondag zien in de agenda.",
          type: "toggle",
        },
        {
          id: "weekView",
          label: "Weekweergave",
          description:
            "Toon een weekoverzicht met tijdlijn. Op mobiel past de hele week op het scherm, net als op desktop.",
          type: "select",
          options: [
            { value: "auto", label: "Automatisch (weekweergave op desktop)" },
            { value: "on", label: "Altijd aan" },
            { value: "off", label: "Altijd uit" },
          ],
        },
        {
          id: "weekViewStyle",
          label: "Weekweergave-stijl",
          description:
            "Tijdlijn toont de week in kolommen met tijdas. Lijst toont per dag de lessen onder elkaar (handig op mobiel).",
          type: "select",
          options: [
            { value: "grid", label: "Tijdlijn" },
            { value: "list", label: "Lijst per dag" },
          ],
        },
        {
          id: "hideCancelled",
          label: "Uitgevallen lessen verbergen",
          description: "Verberg lessen die als uitgevallen zijn gemarkeerd.",
          type: "toggle",
        },
        {
          id: "combineLessons",
          label: "Lessen combineren",
          description: "Combineer opeenvolgende lessen van hetzelfde vak.",
          type: "toggle",
        },
        {
          id: "showBreakSeparator",
          label: "Pauze Indicatie",
          description: "Toon pauzes tussen lessen met hun duur.",
          type: "toggle",
        },
        {
          id: "breakThresholdMinutes",
          label: "Pauze Drempel (min)",
          description:
            "Aantal minuten pauze voordat lessen worden gesplitst op de homepagina.",
          type: "number",
          min: 1,
          max: 120,
          step: 1,
        },
      ],
    },
    {
      id: "cijfers",
      title: "Cijfers",
      settings: [
        {
          id: "showMinpunten",
          label: "Minpunten tonen",
          description:
            "Een klein knopje bovenaan je cijfers met je minpunten en waar je het snelst winst haalt.",
          type: "toggle",
        },
        {
          id: "roundedGraphs",
          label: "Afgeronde Grafieken",
          description: "Maak de lijnen in de grafieken gladder.",
          type: "toggle",
        },
        {
          id: "highlightFailing",
          label: "Onvoldoendes Markeren",
          description: "Geef onvoldoendes een rode kleur.",
          type: "toggle",
        },
        {
          id: "gradeReveal",
          label: "Cijfers verbergen als kaarten",
          description:
            "Al je cijfers blijven verborgen tot je ze opent als verzamelkaart. Met het oog-icoon bij Cijfers zie je alles tijdelijk zonder iets te openen. Zet dit uit om cijfers altijd te tonen.",
          type: "toggle",
        },
        {
          id: "cardIntensity",
          label: "Kaartanimaties",
          description:
            "Uit: tikken en klaar. Normaal: lichtere effecten. Vol: alle effecten, ook op zeldzame kaarten.",
          type: "select",
          options: [
            { value: "uit", label: "Uit" },
            { value: "normaal", label: "Normaal" },
            { value: "vol", label: "Vol" },
          ],
        },
        {
          id: "cardSound",
          label: "Geluid bij kaarten",
          description: "Korte, zelfgemaakte geluidjes tijdens het openen.",
          type: "toggle",
        },
        {
          id: "previewGradeReveal",
          label: "Voorbeeldpakket",
          description:
            "Open een voorbeeldpakket met alle zeldzaamheden. Er wordt niets opgeslagen.",
          type: "action",
          action: () => (showRevealPreview = true),
        },
        {
          id: "resetCardCollection",
          label: "Verzameling resetten",
          description:
            "Verberg al je cijfers opnieuw en wis je kaarten en prestaties op dit apparaat. Je XP blijft behouden.",
          type: "action",
          action: armOrResetCollection,
        },
        {
          id: "decimalPoints",
          label: "Decimalen",
          description: "Aantal decimalen voor gemiddelden.",
          type: "number",
          min: 0,
          max: 2,
        },
        {
          id: "insufficientThreshold",
          label: "Onvoldoende Grens",
          description: "Cijfer waaronder iets als onvoldoende wordt gezien.",
          type: "number",
          step: 0.1,
          min: 1,
          max: 10,
        },
        {
          id: "seDetection",
          label: "SE-herkenning",
          description:
            "Bepaalt welke cijfers als schoolexamen (SE) tellen. Automatisch kijkt naar de PTA-markering én de kolomnaam; Alleen Magister-PTA volgt enkel Magister.",
          type: "select",
          options: [
            { value: "auto", label: "Automatisch" },
            { value: "magister", label: "Alleen Magister-PTA" },
            { value: "off", label: "Uit" },
          ],
        },
        {
          id: "gradeRounding",
          label: "Afronding van gemiddelden",
          description:
            "Hoe gemiddelden worden getoond. Decimalen volgt de instelling hierboven; hele of halve cijfers rondt af zoals een eindcijfer.",
          type: "select",
          options: [
            { value: "decimals", label: "Decimalen" },
            { value: "whole", label: "Hele cijfers" },
            { value: "half", label: "Halve cijfers" },
          ],
        },
        {
          id: "judgeRounded",
          label: "Beoordeel het afgeronde cijfer",
          description:
            "Een 5,45 die als 5,5 wordt getoond, telt dan als voldoende. Uit: het exacte gemiddelde beslist.",
          type: "toggle",
        },
        {
          id: "retakeRule",
          label: "Herkansingen",
          description:
            "Hoe een herkansing meetelt. Magister volgt precies wat Magister stuurt. De andere opties koppelen een herkansing op kolomnaam aan het origineel.",
          type: "select",
          options: [
            { value: "magister", label: "Zoals Magister" },
            { value: "best", label: "Hoogste telt" },
            { value: "replace", label: "Herkansing vervangt" },
            { value: "ignore", label: "Herkansingen negeren" },
          ],
        },
        {
          id: "letterGradeRules",
          label: "Letters in je cijfers",
          description:
            "Letters als V, O of A+ staan bij je cijfers. Hier bepaal je wat ze betekenen. Onbekende letters zijn neutraal en worden nooit rood.",
          type: "letters-editor",
        },
        {
          id: "lettersGetCards",
          label: "Kaarten voor letters",
          description:
            "Geef letters ook een kaart in de pakketten. Uit: alleen cijfers met een getal krijgen een kaart.",
          type: "toggle",
        },
        {
          id: "compensationEnabled",
          label: "Compensatiepunten",
          description:
            "Toon op de Cijfers-pagina een rekenhulp voor schoolregels met compensatiepunten (bijv. bevordering).",
          type: "toggle",
        },
        {
          id: "compensation",
          label: "Regels compensatiepunten",
          description: "Punten per cijfer en de eisen van jouw school.",
          type: "compensation-editor",
        },
      ],
    },
    {
      id: "thema",
      title: "Thema",
      settings: [
        {
          id: "themeColor",
          label: "Primaire Kleur",
          description: "Kies de hoofdkleur van de app.",
          type: "theme-picker",
        },
        {
          id: "backgroundMode",
          label: "Achtergrond",
          description:
            "Kies tussen donker, zwart (AMOLED), licht of de instelling van je apparaat.",
          type: "select",
          options: [
            { value: "normal", label: "Donker (Getint)" },
            { value: "amoled", label: "AMOLED (Zwart)" },
            { value: "light", label: "Licht" },
            { value: "system", label: "Automatisch (systeem)" },
          ],
        },
        {
          id: "motionStyle",
          label: "Animaties",
          description:
            "Expressief: veerkrachtige animaties. Rustig: zacht, zonder stuiteren. Uit: geen animaties. Staat ook uit als je telefoon 'minder beweging' vraagt.",
          type: "select",
          options: [
            { value: "expressief", label: "Expressief" },
            { value: "rustig", label: "Rustig" },
            { value: "uit", label: "Uit" },
          ],
        },
        {
          id: "effectsTier",
          label: "Minder effecten",
          description:
            "Beperkt zware blur-, gloed- en deeltjeseffecten voor een vloeiendere app op oudere telefoons. Automatisch laat Friday zelf kiezen; Uit zet alle decoratieve effecten uit.",
          type: "effects-select",
          options: [
            { value: "auto", label: "Automatisch" },
            { value: "full", label: "Vol" },
            { value: "lite", label: "Beperkt" },
            { value: "off", label: "Uit" },
          ],
        },
        {
          id: "uiHaptics",
          label: "Trillingen bij tikken",
          description:
            "Korte trilling bij het menu en schakelaars. Werkt alleen op Android.",
          type: "toggle",
        },
      ],
    },
    {
      id: "meldingen",
      title: "Meldingen",
      settings: [
        {
          id: "notifyEnabled",
          label: "Meldingen aan",
          description:
            "Hoofdschakelaar voor alle meldingen over nieuwe cijfers, berichten, deadlines en je agenda.",
          type: "toggle",
        },
        {
          id: "notifyPermission",
          label: "Meldingen aanzetten",
          description:
            "Vraagt toestemming aan je browser of besturingssysteem.",
          type: "action",
          action: () => requestNotifyPermission(),
          hideOnAndroid: true,
          hideOnIOS: false,
        },
        {
          id: "notifyIntervalMinutes",
          label: "Controle-interval",
          description:
            "Hoe vaak Friday Magister controleert. 15 minuten is een goede balans; op Android geldt minimaal 15 minuten.",
          type: "select",
          options: [
            { value: "5", label: "Elke 5 minuten" },
            { value: "10", label: "Elke 10 minuten" },
            { value: "15", label: "Elke 15 minuten" },
            { value: "30", label: "Elke 30 minuten" },
            { value: "60", label: "Elk uur" },
          ],
        },
        {
          id: "notifyNightSleep",
          label: "Nachtrust",
          description:
            "Pauzeer meldingen en controles 's nachts. Werkt ook over middernacht (bijvoorbeeld 22:00–07:00).",
          type: "toggle",
        },
        {
          id: "notifyNightHours",
          label: "Nachtrust-uren",
          description: "Van welk uur tot welk uur Friday stil blijft.",
          type: "notify-hours",
        },
        {
          id: "notifyCloseToTray",
          label: "Sluiten naar systeemvak",
          description:
            "Blijf op de achtergrond meldingen controleren als je het venster sluit. Via het systeemvak open je Friday weer.",
          type: "toggle",
          desktopOnly: true,
        },
        {
          id: "notifyStartAtLogin",
          label: "Starten bij inloggen",
          description:
            "Start Friday automatisch (verborgen in het systeemvak) als je inlogt. Standaard uit.",
          type: "toggle",
          desktopOnly: true,
        },
        {
          id: "notifyMessages",
          label: "Berichten",
          description: "Melding bij nieuwe berichten.",
          type: "toggle",
          notificationType: "message",
        },
        {
          id: "testMessage",
          label: "Bericht Notificatie",
          description: "Test bericht notificatie.",
          type: "action",
          compactFor: "notifyMessages",
          action: () =>
            testNotificationType(
              "message",
              "Nieuw Bericht",
              "Je hebt een nieuw bericht van Test Sender",
            ),
        },
        {
          id: "notifyGrades",
          label: "Nieuwe Cijfers",
          description: "Melding bij nieuwe cijfers.",
          type: "toggle",
          notificationType: "grade",
        },
        {
          id: "testGrade",
          label: "Cijfer Notificatie",
          description: "Test cijfer notificatie.",
          type: "action",
          compactFor: "notifyGrades",
          action: () =>
            testNotificationType(
              "grade",
              "Nieuw Cijfer",
              "Er is een nieuw cijfer toegevoegd",
            ),
        },
        {
          id: "notifyDeadlines",
          label: "Deadlines",
          description: "Melding bij opdrachten en deadlines.",
          type: "toggle",
          notificationType: "deadline",
        },
        {
          id: "testDeadline",
          label: "Deadline Notificatie",
          description: "Test deadline notificatie.",
          type: "action",
          compactFor: "notifyDeadlines",
          action: () =>
            testNotificationType(
              "deadline",
              "Deadline Aankomst",
              "Een opdracht deadline nadert",
            ),
        },
        {
          id: "notifyCalendar",
          label: "Agenda Wijzigingen",
          description: "Melding bij agenda wijzigingen.",
          type: "toggle",
          notificationType: "calendar",
        },
        {
          id: "testCalendar",
          label: "Agenda Notificatie",
          description: "Test agenda notificatie.",
          type: "action",
          compactFor: "notifyCalendar",
          action: () =>
            testNotificationType(
              "calendar",
              "Agenda Gewijzigd",
              "Er is een wijziging in je agenda",
            ),
        },
        {
          id: "previewCalendarChanges",
          label: "Voorbeeld agenda-wijzigingen",
          description:
            "Toont de popup die je ziet als je op een agenda-notificatie tikt, met voorbeeldgegevens.",
          type: "action",
          compactFor: "notifyCalendar",
          action: () => previewCalendarChanges(),
        },
        {
          id: "notifyAutoDnd",
          label: "Autom. Niet Storen",
          description:
            "Zet DND aan tijdens lessen (Android DND toegang nodig).",
          type: "toggle",
          hideOnWeb: true,
          androidOnly: true,
        },
        {
          id: "notifyDndLeadMinutes",
          label: "Niet storen starten",
          description:
            "Hoe lang voor het begin van de les Niet Storen al aan gaat.",
          type: "select",
          options: [
            { value: "0", label: "Bij begin van de les" },
            { value: "2", label: "2 minuten ervoor" },
            { value: "5", label: "5 minuten ervoor" },
            { value: "10", label: "10 minuten ervoor" },
          ],
          hideOnWeb: true,
          androidOnly: true,
        },
        {
          id: "notifyDndIncludeOther",
          label: "Ook bij toetsen en andere afspraken",
          description:
            "Zet Niet Storen ook aan voor agenda-afspraken zonder lesuur, zoals toetsen. Nooit voor hele-dag-afspraken of Friday Sync.",
          type: "toggle",
          hideOnWeb: true,
          androidOnly: true,
        },
        {
          id: "testBasic",
          label: "Basis Test",
          description: "Standaard test notificatie.",
          type: "action",
          action: () =>
            testNotificationType(
              "test",
              "Test Notificatie",
              "Dit is een test van het Friday meldingen systeem!",
            ),
        },
        {
          id: "openDndSettings",
          label: "DND Toegang",
          description: "Open Android instellingen voor Niet Storen toegang.",
          type: "action",
          action: () => openDndSettings(),
          hideOnWeb: true,
          androidOnly: true,
        },
      ],
    },
    {
      id: "data",
      title: "Data & Downloads",
      settings: [
        {
          id: "offlineStorage",
          label: "Automatisch offline opslaan",
          description:
            "Bewaart je agenda (4 weken terug, 8 vooruit), cijfers, berichten, opdrachten en kleine bijlagen (< 5 MB) op dit apparaat. Is Magister down, blokkeert de school je tijdelijk of heb je geen internet, dan blijft alles gewoon geladen. Uitzetten wist de opgeslagen kopie.",
          type: "toggle",
        },
        {
          id: "restoreHiddenGrades",
          label: "Verborgen cijfers terughalen",
          description:
            'Verbergt je school tijdelijk een cijfer, dan blijft het 10 dagen zichtbaar met het label "verborgen door school". Cijfers die echt zijn verwijderd kun je zelf bij het cijfer weghalen; na 10 dagen verdwijnen ze vanzelf. Uitzetten wist dit geheugen.',
          type: "toggle",
        },
        {
          id: "offlineStatus",
          label: "Offline-opslag",
          description: "",
          type: "offline-status",
        },
        {
          id: "exportAll",
          label: "Alles Exporteren",
          description:
            "Exporteer al je data (lessen, cijfers, opdrachten, etc.) naar JSON-bestanden.",
          type: "action",
          action: () => doExport(),
        },
        {
          id: "exportLog",
          label: "Logbestand Exporteren",
          description:
            "Exporteer het interne logbestand — handig om een probleem te melden, ook als het al even geleden is gebeurd. Persoonlijke nummers en schooladressen worden automatisch verborgen.",
          type: "action",
          action: () => doExportLog(),
        },
        {
          id: "clearLogs",
          label: "Logbestanden Wissen",
          description:
            "Wis alle opgeslagen logs, zodat je na een update met een schone lei begint en oude regels nieuwe niet vervuilen.",
          type: "action",
          action: () => doClearLogs(),
        },
        {
          id: "downloadDir",
          label: "Downloadmap",
          description:
            "Kies waar gedownloade bestanden en exports worden opgeslagen. Leeg = systeemstandaard (op Android: Download/Friday).",
          type: "download-dir",
          hideOnWeb: true,
          hideOnIOS: true,
        },
      ],
    },
  ];

  const themeColors = [
    { id: "violet", bg: "bg-[#a855f7]", label: "Violet" },
    { id: "pink", bg: "bg-[#ec4899]", label: "Roze" },
    { id: "red", bg: "bg-[#ef4444]", label: "Rood" },
    { id: "orange", bg: "bg-[#fb923c]", label: "Oranje" },
    { id: "yellow", bg: "bg-[#eab308]", label: "Geel" },
    { id: "green", bg: "bg-[#22c55e]", label: "Groen" },
    { id: "cyan", bg: "bg-[#06b6d4]", label: "Cyaan" },
    { id: "blue", bg: "bg-[#3b82f6]", label: "Blauw" },
  ];

  function updateSetting(id: string, value: any) {
    if (id === "notifyDndLeadMinutes") {
      const n = Number(value);
      userSettings.update((s) => ({
        ...s,
        notifyDndLeadMinutes: [0, 2, 5, 10].includes(n) ? n : 2,
      }));
      scheduleDndStatusRefresh();
      return;
    }
    if (id === "notifyIntervalMinutes") {
      const n = Number(value);
      userSettings.update((s) => ({
        ...s,
        notifyIntervalMinutes: [5, 10, 15, 30, 60].includes(n) ? n : 15,
      }));
      return;
    }
    userSettings.update((s) => ({ ...s, [id]: value }));
  }

  function updateAiSchedule(partial: Partial<typeof $userSettings.aiSchedule>) {
    userSettings.update((s) => ({
      ...s,
      aiSchedule: { ...s.aiSchedule, ...partial },
    }));
  }

  function addBlockedTime() {
    if (!blockedDay || !blockedStart || !blockedEnd) return;
    const nt = { day: blockedDay, start: blockedStart, end: blockedEnd };
    userSettings.update((s) => ({
      ...s,
      aiSchedule: {
        ...s.aiSchedule,
        blockedTimes: [...s.aiSchedule.blockedTimes, nt],
      },
    }));
  }

  function removeBlockedTime(idx: number) {
    userSettings.update((s) => ({
      ...s,
      aiSchedule: {
        ...s.aiSchedule,
        blockedTimes: s.aiSchedule.blockedTimes.filter((_, i) => i !== idx),
      },
    }));
  }

  function intervalLabel(s: number) {
    if (s < 120) return `${s}s`;
    if (s < 3600) return `${Math.round(s / 60)} min`;
    return `${(s / 3600).toFixed(1)} uur`;
  }
</script>

<div class="flex flex-col h-full bg-surface-950">
  <!-- Header -->
  <header
    class="shrink-0 z-20 border-b border-surface-800/50 bg-surface-950/95 backdrop-blur px-4 py-3"
  >
    <div class="flex items-center gap-3">
      <IconButton
        onclick={() =>
          !isDesktopLayout && mobilePanel === "detail"
            ? goToSectionList()
            : goBack()}
        class="-ml-2"
        aria-label="Terug"
      >
        <svg
          class="w-6 h-6"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
          stroke-linecap="round"
          stroke-linejoin="round"><path d="m15 18-6-6 6-6" /></svg
        >
      </IconButton>
      <h1 class="text-title-large text-gray-100 truncate">
        {!isDesktopLayout && mobilePanel === "detail"
          ? activeSectionTitle
          : "Instellingen"}
      </h1>
    </div>
  </header>

  {#if !isDesktopLayout && mobilePanel === "list"}
    <!-- Mobile: section list (master) -->
    <nav class="flex-1 min-h-0 overflow-y-auto p-3 space-y-1">
      {#each navItems as item}
        {@const icon = sectionIcon(item.id)}
        <button
          onclick={() => selectSection(item.id)}
          class="w-full flex items-center gap-3 px-3 py-3.5 rounded-m3-md transition-all text-left border border-transparent hover:bg-surface-800/60 active:scale-[0.99]"
        >
          <span
            class="text-primary-400 flex items-center justify-center w-8 h-8 rounded-m3-sm bg-primary-500/10 shrink-0"
          >
            {#if icon}
              <Icon name={icon} size={16} />
            {/if}
          </span>
          <span class="flex-1 text-title-small text-gray-100">{item.title}</span
          >
          {#if item.id === "about" && $updateStatus.status === "available"}
            <span
              class="w-2 h-2 rounded-full bg-primary-500 shrink-0"
              title="Update beschikbaar"
            ></span>
          {/if}
          <svg
            class="w-4 h-4 text-gray-600 shrink-0"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.5"
            stroke-linecap="round"
            stroke-linejoin="round"><path d="m9 18 6-6-6-6" /></svg
          >
        </button>
      {/each}
    </nav>
  {:else}
    <div class="flex flex-1 min-h-0">
      <!-- Desktop: section navigation sidebar -->
      <aside
        class="hidden md:flex flex-col w-56 shrink-0 border-r border-surface-800/50 bg-surface-900/40 h-full"
      >
        <nav class="flex-1 min-h-0 py-4 px-2 space-y-1 overflow-y-auto no-scrollbar">
          {#each navItems as item}
            {@const icon = sectionIcon(item.id)}
            <button
              onclick={() => selectSection(item.id)}
              class="w-full flex items-center gap-3 px-3 py-2.5 rounded-m3-sm text-label-large transition-all text-left {activeSection ===
              item.id
                ? 'bg-primary-container text-on-primary-container'
                : 'text-gray-400 hover:bg-surface-800 hover:text-gray-200'}"
            >
              {#if icon}
                <Icon name={icon} size={16} />
              {/if}
              <span class="truncate">{item.title}</span>
              {#if item.id === "about" && $updateStatus.status === "available"}
                <span
                  class="w-2 h-2 rounded-full bg-primary-500 shrink-0 ml-auto"
                  title="Update beschikbaar"
                ></span>
              {/if}
            </button>
          {/each}
        </nav>
      </aside>

      <main class="settings-scroll flex-1 min-h-0 overflow-y-auto">
        <div class="max-w-3xl mx-auto w-full p-6 space-y-10 pb-20">
          <!-- Desktop: active section title -->
          <div class="hidden md:flex items-center justify-between">
            <div>
              <h1 class="text-title-large text-gray-100">
                {activeSectionTitle}
              </h1>
              <p class="text-label-medium text-gray-500 mt-1">
                {sections.find((s) => s.id === activeSection)?.description ||
                  "Diagnoseer synchronisatie, notificaties en systeemstatus."}
              </p>
            </div>
          </div>

          {#each sections as section, i}
            {#if (!section.hideOnWeb || !isWeb) && $capabilities.settingsSections.includes(section.id) && section.id === activeSection}
              <section
                id="settings-{section.id}"
                in:fly={{ y: 20, delay: 0 }}
                class="space-y-4"
              >
                {#if section.isAi}
                  <!-- AI Configuration Card -->
                  {#if aiLoaded}
                    <div
                      class="glass p-6 rounded-m3-md border-primary-500/20 space-y-5 transition-all hover:bg-surface-800/40"
                    >
                      <p class="text-body-medium text-gray-500 leading-relaxed">
                        Configureer AI voor studiedvies, cijferanalyse,
                        samenvattingen en meer.
                      </p>

                      <!-- Enable toggle -->
                      <div class="flex items-center justify-between gap-4">
                        <div class="min-w-0">
                          <p class="text-title-small text-gray-100">
                            AI Assistent inschakelen
                          </p>
                          <p class="text-label-medium text-gray-500 mt-1">
                            Zet AI aan voor alle pagina's
                          </p>
                        </div>
                        <Switch
                          checked={aiEnabled}
                          onCheckedChange={(v) => {
                            aiEnabled = v;
                            saveAiConfig();
                          }}
                          ariaLabel="AI Assistent inschakelen"
                        />
                      </div>

                      <div class="w-full h-px bg-white/5"></div>

                      <!-- API Key -->
                      <div class="space-y-2">
                        <label
                          for="aiApiKey"
                          class="text-label-medium text-gray-500"
                          >API Sleutel</label
                        >
                        <div class="flex gap-2">
                          <input
                            id="aiApiKey"
                            type={aiShowKey ? "text" : "password"}
                            bind:value={aiApiKey}
                            placeholder={aiHasKey
                              ? "•••••••• (opgeslagen)"
                              : "sk-..."}
                            class="min-w-0 flex-1 bg-surface-800/80 border border-white/10 rounded-m3-xs px-4 py-3 text-body-medium text-white placeholder-gray-600 focus:outline-none focus:border-primary-500/50 transition-all font-mono"
                          />
                          <Button
                            variant="text"
                            onclick={() => (aiShowKey = !aiShowKey)}
                            disabled={!aiApiKey}
                            class="px-4 shrink-0"
                          >
                            {aiShowKey ? "Verberg" : "Toon"}
                          </Button>
                        </div>
                        {#if aiHasKey && !aiApiKey}
                          <p class="text-label-small text-gray-500">
                            Er is al een sleutel opgeslagen. Laat dit veld leeg
                            om de huidige te behouden, of voer een nieuwe
                            sleutel in om deze te vervangen.
                          </p>
                        {/if}
                      </div>

                      <!-- Base URL -->
                      <div class="space-y-2">
                        <label
                          for="aiBaseUrl"
                          class="text-label-medium text-gray-500"
                          >API Basis URL</label
                        >
                        <input
                          id="aiBaseUrl"
                          type="text"
                          bind:value={aiBaseUrl}
                          class="w-full bg-surface-800/80 border border-white/10 rounded-m3-xs px-4 py-3 text-body-medium text-white placeholder-gray-600 focus:outline-none focus:border-primary-500/50 transition-all font-mono"
                        />
                        <p class="text-label-small text-gray-600">
                          Alleen nodig voor een eigen proxy of een lokaal model.
                          De provider hierboven vult dit automatisch in.
                        </p>
                      </div>

                      <!-- Provider -->
                      <div class="space-y-2">
                        <span class="text-label-medium text-gray-500"
                          >AI Provider</span
                        >
                        <div
                          class="grid grid-cols-1 gap-2 min-[420px]:grid-cols-2"
                        >
                          {#each Object.entries(AI_PROVIDERS) as [key, info]}
                            <Chip
                              variant="filter"
                              selected={aiProvider === key}
                              onclick={() => {
                                aiProvider = key as AiProviderType;
                                aiBaseUrl = info.defaultBaseUrl;
                                aiModel = info.defaultModel;
                                aiModelOptions = info.models;
                                aiModelsNote = null;
                              }}
                              class="h-auto! w-full min-w-0 flex-col items-start gap-0 py-3 px-4 text-left whitespace-normal! break-words"
                            >
                              <span class="block text-label-medium"
                                >{info.label}</span
                              >
                              <span
                                class="block text-label-small opacity-70 mt-0.5"
                                >{info.description}</span
                              >
                            </Chip>
                          {/each}
                        </div>
                      </div>

                      <!-- Model -->
                      <div class="space-y-2">
                        <div class="flex items-center justify-between gap-3">
                          <label
                            for="aiModel"
                            class="text-label-medium text-gray-500">Model</label
                          >
                          <Button
                            variant="text"
                            size="sm"
                            onclick={refreshAiModelOptions}
                            disabled={aiModelsLoading ||
                              (!aiApiKey && !aiHasKey)}
                          >
                            {#if aiModelsLoading}<Icon
                                name="loader"
                                size={13}
                                class="animate-spin"
                              /> Ophalen...{:else}Modellen ophalen{/if}
                          </Button>
                        </div>
                        <input
                          id="aiModel"
                          type="text"
                          bind:value={aiModel}
                          list="aiModelSuggestions"
                          placeholder={AI_PROVIDERS[aiProvider].defaultModel}
                          class="w-full bg-surface-800/80 border border-white/10 rounded-m3-xs px-4 py-3 text-body-medium text-white placeholder-gray-600 focus:outline-none focus:border-primary-500/50 transition-all"
                        />
                        <datalist id="aiModelSuggestions">
                          {#each aiModelOptions.length > 0 ? aiModelOptions : AI_PROVIDERS[aiProvider].models as model}
                            <option value={model}></option>
                          {/each}
                        </datalist>
                        <p class="text-label-small text-gray-600">
                          Suggesties zijn voorbeelden; elk model-ID dat je
                          provider accepteert werkt. {aiModelsNote ?? ""}
                        </p>
                      </div>

                      <!-- Model profile -->
                      <div class="space-y-2">
                        <label
                          for="aiMode"
                          class="text-label-medium text-gray-500"
                          >AI-modus</label
                        >
                        <select
                          id="aiMode"
                          bind:value={aiMode}
                          class="w-full bg-surface-800/80 border border-white/10 rounded-m3-xs px-4 py-3 text-body-medium text-white focus:outline-none focus:border-primary-500/50 transition-all"
                        >
                          <option value="auto">Automatisch</option>
                          <option value="lite">Zuinig (kleine modellen)</option>
                          <option value="standard">Normaal</option>
                          <option value="full">Uitgebreid</option>
                        </select>
                        <p class="text-label-small text-gray-600">
                          Automatisch kiest een klein contextbudget voor Groq en
                          8B-klasse modellen. Kies Zuinig als je provider klaagt
                          over te veel tokens.
                        </p>
                      </div>

                      <div class="w-full h-px bg-white/5"></div>

                      <!-- Data Access Toggle -->
                      <div class="flex items-center justify-between gap-4">
                        <div class="min-w-0">
                          <p class="text-title-small text-gray-100">
                            Toegang tot schoolgegevens
                          </p>
                          <p
                            class="text-label-medium text-gray-500 mt-1 leading-relaxed"
                          >
                            Laat AI je rooster, cijfers, opdrachten en berichten
                            uitlezen via tool calling
                          </p>
                        </div>
                        <Switch
                          checked={aiUseDataAccess}
                          onCheckedChange={(v) => (aiUseDataAccess = v)}
                          ariaLabel="Toegang tot schoolgegevens"
                        />
                      </div>

                      {#if aiUseDataAccess}
                        <div
                          class="min-w-0 break-words rounded-m3-md px-4 py-3 bg-primary-500/5 border border-primary-500/10 text-body-medium text-gray-400 leading-relaxed"
                        >
                          <span class="text-label-medium text-primary-400"
                            >✓ Data-toegang ingeschakeld</span
                          ><br />
                          De AI kan nu o.a.:
                          <ul class="mt-1 space-y-1 list-disc list-inside">
                            <li>
                              Je lesrooster ophalen voor vandaag of morgen
                            </li>
                            <li>Recente cijfers en gemiddelden bekijken</li>
                            <li>Huiswerk en opdrachten opzoeken</li>
                            <li>Berichten en absentie checken</li>
                            <li>Een compleet dagoverzicht geven</li>
                            <li>Je AI Geheugen lezen en (als aan) bijwerken</li>
                          </ul>
                        </div>
                      {:else}
                        <div
                          class="min-w-0 break-words rounded-m3-md px-4 py-3 bg-amber-500/5 border border-amber-500/10 text-body-medium text-gray-400 leading-relaxed"
                        >
                          <span
                            class="text-label-medium text-amber-400 inline-flex items-center gap-1"
                            ><Icon name="alert" size={13} /> Data-toegang uitgeschakeld</span
                          ><br />
                          De AI kan alleen algemene vragen beantwoorden zonder je
                          schoolgegevens te zien.
                        </div>
                      {/if}

                      <!-- Actions -->
                      <div class="flex flex-wrap gap-3 pt-2">
                        <Button
                          variant="filled"
                          onclick={saveAiConfig}
                          disabled={aiSaving}
                          class="flex-1 min-w-[8rem]"
                        >
                          {#if aiSaving}<Icon
                              name="loader"
                              size={14}
                              class="animate-spin"
                            /> Opslaan...{:else}Opslaan{/if}
                        </Button>
                        <Button
                          variant="tonal"
                          onclick={testAiConnection}
                          disabled={aiTesting || (!aiApiKey && !aiHasKey)}
                          class="flex-1 min-w-[8rem] bg-emerald-500/10! text-emerald-400! border border-emerald-500/20! hover:bg-emerald-500/20!"
                        >
                          {#if aiTesting}<Icon
                              name="loader"
                              size={14}
                              class="animate-spin"
                            /> Testen...{:else}Test verbinding{/if}
                        </Button>
                        <Button
                          variant="tonal"
                          onclick={testAiTools}
                          disabled={aiToolsTesting ||
                            !aiUseDataAccess ||
                            $personId == null ||
                            (!aiApiKey && !aiHasKey)}
                          class="flex-1 min-w-[8rem]"
                        >
                          {#if aiToolsTesting}<Icon
                              name="loader"
                              size={14}
                              class="animate-spin"
                            /> Tools testen...{:else}Test met tools{/if}
                        </Button>
                      </div>

                      {#if aiTestResult}
                        <div
                          class="rounded-m3-md px-5 py-3 text-body-small flex items-start gap-2 {aiTestSuccess
                            ? 'bg-emerald-500/10 border border-emerald-500/20 text-emerald-400'
                            : 'bg-red-500/10 border border-red-500/20 text-red-400'}"
                        >
                          <Icon
                            name={aiTestSuccess ? "check-circle" : "x-circle"}
                            size={14}
                            class="mt-0.5"
                          />
                          <span class="min-w-0 break-words">{aiTestResult}</span
                          >
                        </div>
                      {/if}
                    </div>

                    <!-- AI Geheugen (notes the AI can read and edit) -->
                    <div
                      class="glass mt-4 space-y-5 rounded-m3-md border-primary-500/20 p-6 transition-all hover:bg-surface-800/40"
                    >
                      <div>
                        <p class="text-title-small text-gray-100">
                          AI Geheugen
                        </p>
                        <p
                          class="text-label-medium mt-1 leading-relaxed text-gray-500"
                        >
                          Eén document met feiten over jou dat in elke nieuwe
                          chat wordt meegestuurd. Jij kunt het hier bewerken, de
                          AI met zijn tools. Laatst bijgewerkt door
                          {notesUpdatedBy === "ai"
                            ? "AI"
                            : "jou"}{notesUpdatedAt
                            ? ` op ${notesLastUpdated()}`
                            : ""}.
                        </p>
                      </div>

                      <div class="h-px w-full bg-white/5"></div>

                      <div class="flex items-center justify-between gap-4">
                        <div class="min-w-0">
                          <p class="text-title-small text-gray-100">
                            AI mag notities bewerken
                          </p>
                          <p
                            class="text-label-medium mt-1 leading-relaxed text-gray-500"
                          >
                            Uit = de AI kan alleen lezen (schrijftools worden
                            niet aangeboden)
                          </p>
                        </div>
                        <Switch
                          checked={aiNotesAiCanEdit}
                          onCheckedChange={(v) => {
                            aiNotesAiCanEdit = v;
                            saveAiConfig();
                          }}
                          ariaLabel="AI mag notities bewerken"
                        />
                      </div>

                      <div class="flex items-center justify-between gap-4">
                        <div class="min-w-0">
                          <p class="text-title-small text-gray-100">
                            Notities gebruiken in nieuwe chats
                          </p>
                          <p
                            class="text-label-medium mt-1 leading-relaxed text-gray-500"
                          >
                            Uit = geen geheugenblok in de systeemprompt en geen
                            notitietools
                          </p>
                        </div>
                        <Switch
                          checked={aiNotesUseInChats}
                          onCheckedChange={(v) => {
                            aiNotesUseInChats = v;
                            saveAiConfig();
                          }}
                          ariaLabel="Notities gebruiken in nieuwe chats"
                        />
                      </div>

                      <div class="h-px w-full bg-white/5"></div>

                      <!-- Chat privacy (Phase 5 item 3) -->
                      <div class="flex items-center justify-between gap-4">
                        <div class="min-w-0">
                          <p class="text-title-small text-gray-100">
                            Gesprekken bewaren
                          </p>
                          <p
                            class="text-label-medium mt-1 leading-relaxed text-gray-500"
                          >
                            Bewaar chats op dit apparaat (altijd lokaal, nooit
                            naar de server)
                          </p>
                        </div>
                        <Switch
                          checked={$userSettings.saveAiChats}
                          onCheckedChange={(v) =>
                            updateToggle("saveAiChats", v)}
                          ariaLabel="Gesprekken bewaren"
                        />
                      </div>

                      {#if $userSettings.saveAiChats}
                        <div class="flex flex-col gap-2">
                          <div class="min-w-0">
                            <p class="text-title-small text-gray-100">
                              Bewaartermijn
                            </p>
                            <p
                              class="text-label-medium mt-1 leading-relaxed text-gray-500"
                            >
                              Oudere gesprekken worden automatisch gewist
                            </p>
                          </div>
                          <select
                            value={$userSettings.aiChatsRetentionDays ?? ""}
                            onchange={(e) => {
                              const v = e.currentTarget.value;
                              userSettings.update((s) => ({
                                ...s,
                                aiChatsRetentionDays:
                                  v === "" ? null : Number(v),
                              }));
                            }}
                            class="w-full bg-surface-800/80 border border-white/10 rounded-m3-xs px-3 py-3 text-body-medium text-white focus:outline-none focus:border-primary-500/50"
                            aria-label="Bewaartermijn gesprekken"
                          >
                            <option value={30}>30 dagen</option>
                            <option value={90}>90 dagen</option>
                            <option value="">Altijd bewaren</option>
                          </select>
                        </div>

                        <div>
                          <Button
                            variant="text"
                            onclick={clearChatsUi}
                            class="text-red-400!"
                          >
                            Wis alle gesprekken
                          </Button>
                          {#if chatsCleared}
                            <p class="text-label-medium text-emerald-400 mt-1">
                              Alle gesprekken gewist.
                            </p>
                          {/if}
                        </div>
                      {/if}

                      <div class="h-px w-full bg-white/5"></div>

                      {#if notesConflict}
                        <div
                          class="rounded-m3-md border border-amber-500/20 bg-amber-500/5 px-4 py-3 text-body-medium leading-relaxed text-gray-300"
                        >
                          <span class="text-label-medium text-amber-400"
                            ><Icon name="alert" size={13} /> De AI heeft de notities
                            net aangepast, herlaad</span
                          ><br />
                          Jouw tekst staat er nog — er is niets verloren gegaan.
                          <div class="mt-2">
                            <Button variant="tonal" onclick={loadNotes}
                              >Opnieuw laden</Button
                            >
                          </div>
                        </div>
                      {/if}

                      {#if notesError}
                        <div
                          class="min-w-0 break-words rounded-m3-md border border-red-500/20 bg-red-500/10 px-5 py-3 text-body-small text-red-400"
                        >
                          {notesError}
                        </div>
                      {/if}

                      <div class="space-y-2">
                        <div class="flex items-baseline justify-between">
                          <label
                            for="aiNotesText"
                            class="text-label-medium text-gray-500"
                            >Notities (Markdown)</label
                          >
                          <span
                            class="text-label-small {notesCount() >
                            NOTES_MAX_CHARS - 500
                              ? 'text-red-400'
                              : 'text-gray-600'}"
                          >
                            {notesCount()} / {NOTES_MAX_CHARS}
                          </span>
                        </div>
                        <textarea
                          id="aiNotesText"
                          bind:value={notesText}
                          rows={10}
                          disabled={notesLoading}
                          class="w-full bg-surface-800/80 border border-white/10 rounded-m3-xs px-4 py-3 text-body-medium text-white placeholder-gray-600 focus:outline-none focus:border-primary-500/50 transition-all disabled:opacity-50"
                          placeholder={"## Over mij\n\n## Voorkeuren\n"}
                        ></textarea>
                        {#if notesDirty()}
                          <p class="text-label-small text-amber-400">
                            Je hebt niet-opgeslagen wijzigingen.
                          </p>
                        {/if}
                      </div>

                      <div class="flex flex-wrap gap-2">
                        <Button
                          variant="filled"
                          onclick={saveNotesUi}
                          disabled={notesSaving || notesLoading}
                          class="flex-1"
                        >
                          {#if notesSaving}<Icon
                              name="loader"
                              size={14}
                              class="animate-spin"
                            /> Opslaan...{:else}Opslaan{/if}
                        </Button>
                        <Button
                          variant="tonal"
                          onclick={loadNotes}
                          disabled={notesSaving || notesLoading}
                        >
                          Ongedaan maken
                        </Button>
                        <Button
                          variant="tonal"
                          onclick={toggleNotesHistory}
                          disabled={notesLoading}
                        >
                          {notesShowHistory
                            ? "Verberg geschiedenis"
                            : "Geschiedenis"}
                        </Button>
                        <Button
                          variant="text"
                          onclick={clearNotesUi}
                          disabled={notesSaving || notesLoading}
                          class="text-red-400!"
                        >
                          Alles wissen
                        </Button>
                      </div>

                      {#if notesShowHistory}
                        <div class="space-y-2">
                          {#if notesHistoryLoading}
                            <p class="text-label-medium text-gray-500">
                              Geschiedenis laden...
                            </p>
                          {:else if notesHistory.length === 0}
                            <p class="text-label-medium text-gray-500">
                              Nog geen eerdere revisies.
                            </p>
                          {:else}
                            {#each [...notesHistory].reverse() as entry (entry.revision)}
                              <div
                                class="flex items-center justify-between gap-2 rounded-m3-xs border border-white/5 bg-surface-800/60 px-3 py-2"
                              >
                                <div class="min-w-0">
                                  <p class="text-label-medium text-gray-200">
                                    Revisie {entry.revision} — door {entry.updated_by ===
                                    "ai"
                                      ? "AI"
                                      : "jou"}
                                  </p>
                                  <p
                                    class="truncate text-label-small text-gray-500"
                                  >
                                    {(
                                      entry.content
                                        .split("\n")
                                        .find((l) => l.trim()) ?? ""
                                    ).slice(0, 80)}
                                  </p>
                                </div>
                                <Button
                                  variant="text"
                                  onclick={() => restoreNotesUi(entry.revision)}
                                  disabled={notesSaving}
                                  class="shrink-0"
                                >
                                  Herstel
                                </Button>
                              </div>
                            {/each}
                          {/if}
                        </div>
                      {/if}
                    </div>

                    <!-- Diagnose (Phase 6 item 12) -->
                    <div
                      class="glass mt-4 space-y-4 rounded-m3-md border-primary-500/20 p-6 transition-all hover:bg-surface-800/40"
                    >
                      <div>
                        <p class="text-title-small text-gray-100">Diagnose</p>
                        <p
                          class="text-label-medium mt-1 leading-relaxed text-gray-500"
                        >
                          Laatste {diagEntries.length} AI-verzoeken — alleen metadata
                          (tijd, provider, status, duur, tools), nooit inhoud of sleutels.
                        </p>
                      </div>

                      <div class="flex flex-wrap gap-2">
                        <Button
                          variant="tonal"
                          onclick={loadDiag}
                          disabled={diagLoading}
                        >
                          {diagLoading ? "Laden..." : "Vernieuwen"}
                        </Button>
                        <Button
                          variant="tonal"
                          onclick={copyDiag}
                          disabled={diagEntries.length === 0}
                        >
                          {diagCopied ? "Gekopieerd!" : "Kopieer"}
                        </Button>
                        <Button
                          variant="text"
                          onclick={clearDiagUi}
                          disabled={diagEntries.length === 0}
                          class="text-red-400!"
                        >
                          Wissen
                        </Button>
                      </div>

                      {#if diagEntries.length === 0}
                        <p class="text-label-medium text-gray-500">
                          Nog geen verzoeken gemeten. Open de AI-assistent, stel
                          een vraag en vernieuw.
                        </p>
                      {:else}
                        <div
                          class="max-h-64 space-y-1.5 overflow-y-auto no-scrollbar"
                        >
                          {#each diagEntries as entry (entry.ts)}
                            <div
                              class="rounded-m3-xs border border-white/5 bg-surface-800/60 px-3 py-2"
                            >
                              <p
                                class="min-w-0 break-words text-label-medium text-gray-200"
                              >
                                <span
                                  class="font-bold {entry.status === 'ok'
                                    ? 'text-emerald-400'
                                    : entry.status === 'error'
                                      ? 'text-red-400'
                                      : 'text-amber-400'}">{entry.status}</span
                                >
                                <span class="text-gray-500">
                                  {entry.provider}/{entry.model} · {entry.op} ·
                                  {entry.durationMs}ms
                                </span>
                              </p>
                              <p
                                class="min-w-0 break-words text-label-small text-gray-500"
                              >
                                {new Date(entry.ts).toLocaleString("nl-NL", {
                                  day: "numeric",
                                  month: "short",
                                  hour: "2-digit",
                                  minute: "2-digit",
                                  second: "2-digit",
                                })}
                                {#if entry.errorClass}
                                  <span> · fout: {entry.errorClass}</span>
                                {/if}
                                {#if entry.toolNames && entry.toolNames.length > 0}
                                  <span>
                                    · tools: {entry.toolNames.join(", ")}</span
                                  >
                                {/if}
                                {#if entry.profile}
                                  <span>
                                    · profiel: {entry.profile} · ~{entry.estTokensSystem ??
                                      0} sys / {entry.estTokensTools ?? 0} tools /
                                    {entry.estTokensHistory ?? 0}
                                    hist · {entry.nTools ?? 0} tools
                                  </span>
                                {/if}
                              </p>
                            </div>
                          {/each}
                        </div>
                      {/if}
                    </div>
                  {:else}
                    <div
                      class="glass p-8 rounded-m3-md border-white/5 flex items-center justify-center"
                    >
                      <div
                        class="w-6 h-6 border-2 border-primary-500 border-t-transparent rounded-full animate-spin"
                      ></div>
                    </div>
                  {/if}
                {:else if section.isAiSchedule}
                  <div
                    class="glass p-6 rounded-m3-md border-primary-500/20 space-y-6"
                  >
                    <p class="text-body-medium text-gray-500 leading-relaxed">
                      Configureer je AI-planning: wanneer je slaapt en wanneer
                      je niet beschikbaar bent (sport, werk). De planner houdt
                      hier altijd rekening mee.
                    </p>

                    <!-- Enabled toggle -->
                    <div class="flex items-center justify-between">
                      <div>
                        <p class="text-title-small text-gray-100">
                          AI Planning inschakelen
                        </p>
                        <p class="text-label-medium text-gray-500 mt-1">
                          Toon en gebruik Friday's Plan
                        </p>
                      </div>
                      <Switch
                        checked={$userSettings.aiSchedule.enabled}
                        onCheckedChange={(v) =>
                          updateAiSchedule({ enabled: v })}
                        ariaLabel="AI Planning inschakelen"
                      />
                    </div>

                    <div class="w-full h-px bg-white/5"></div>

                    <!-- Bedtime / Wake -->
                    <div class="grid grid-cols-2 gap-4">
                      <div class="space-y-2">
                        <label
                          for="aiScheduleBedtime"
                          class="text-label-medium text-gray-500">Bedtijd</label
                        >
                        <input
                          id="aiScheduleBedtime"
                          type="time"
                          value={$userSettings.aiSchedule.bedtime}
                          onchange={(e) =>
                            updateAiSchedule({
                              bedtime: e.currentTarget.value,
                            })}
                          class="w-full bg-surface-800/80 border border-white/10 rounded-m3-xs px-4 py-3 text-body-medium text-white focus:outline-none focus:border-primary-500/50"
                        />
                        <p class="text-label-small text-gray-600">
                          Wanneer je gaat slapen. Niets wordt hier gepland.
                        </p>
                      </div>
                      <div class="space-y-2">
                        <label
                          for="aiScheduleWake"
                          class="text-label-medium text-gray-500">Wektijd</label
                        >
                        <input
                          id="aiScheduleWake"
                          type="time"
                          value={$userSettings.aiSchedule.wakeTime}
                          onchange={(e) =>
                            updateAiSchedule({
                              wakeTime: e.currentTarget.value,
                            })}
                          class="w-full bg-surface-800/80 border border-white/10 rounded-m3-xs px-4 py-3 text-body-medium text-white focus:outline-none focus:border-primary-500/50"
                        />
                        <p class="text-label-small text-gray-600">
                          Wanneer je opstaat.
                        </p>
                      </div>
                    </div>

                    <div class="w-full h-px bg-white/5"></div>

                    <!-- After-school buffer: travel home + eating -->
                    <div class="space-y-3">
                      <div class="flex items-center justify-between gap-4">
                        <div>
                          <p class="text-title-small text-gray-100">
                            Na school: thuiskomen + eten
                          </p>
                          <p class="text-label-medium text-gray-500 mt-1">
                            Minuten na de laatste les voordat huiswerk ingepland
                            mag worden (fietsen/lopen/auto + eten). Zo plant de
                            AI nooit direct na school of terwijl je nog op
                            school zit.
                          </p>
                        </div>
                        <input
                          type="number"
                          min="0"
                          max="300"
                          step="5"
                          value={$userSettings.aiSchedule.afterSchoolBufferMin}
                          onchange={(e) => {
                            const v = parseInt(e.currentTarget.value, 10);
                            if (!isNaN(v))
                              updateAiSchedule({
                                afterSchoolBufferMin: Math.max(
                                  0,
                                  Math.min(300, v),
                                ),
                              });
                          }}
                          class="w-20 shrink-0 bg-surface-800/80 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-medium text-white text-center focus:outline-none focus:border-primary-500/50"
                        />
                      </div>
                      <div class="flex items-center justify-between gap-4">
                        <div>
                          <p class="text-title-small text-gray-100">
                            Ook plannen in tussenuren
                          </p>
                          <p class="text-label-medium text-gray-500 mt-1">
                            Uit: de hele schooldag telt als bezet (alleen thuis
                            plannen). Aan: gaten tussen lessen mogen ook
                            gebruikt worden.
                          </p>
                        </div>
                        <Switch
                          checked={$userSettings.aiSchedule.planInSchoolGaps}
                          onCheckedChange={(v) =>
                            updateAiSchedule({ planInSchoolGaps: v })}
                          ariaLabel="Ook plannen in tussenuren"
                        />
                      </div>
                    </div>

                    <div class="w-full h-px bg-white/5"></div>

                    <!-- Plan automation (Phase 4) -->
                    <div class="space-y-3">
                      <div>
                        <p class="text-title-small text-gray-100">
                          Slimme planning
                        </p>
                        <p class="text-label-medium text-gray-500 mt-1">
                          Automatische leerblokken voor toetsen. Handmatig:
                          er gebeurt niets automatisch. Voorstel: de
                          planner stelt blokken voor op Friday's Plan en jij
                          voegt ze zelf toe. Automatisch: Friday zet zelf
                          leerblokken klaar (herkenbaar aan het Auto-label);
                          je eigen en AI-blokken blijven onaangeroerd.
                        </p>
                      </div>
                      <div class="flex items-center justify-between gap-4">
                        <div>
                          <p class="text-title-small text-gray-100">Niveau</p>
                          <p class="text-label-medium text-gray-500 mt-1">
                            Hoe ver Friday zelf gaat met plannen.
                          </p>
                        </div>
                        <select
                          aria-label="Niveau slimme planning"
                          value={$userSettings.aiSchedule.planAutomationLevel}
                          onchange={(e) =>
                            updateAiSchedule({
                              planAutomationLevel: e.currentTarget
                                .value as typeof $userSettings.aiSchedule.planAutomationLevel,
                            })}
                          class="w-44 shrink-0 bg-surface-800/80 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-medium text-white focus:outline-none focus:border-primary-500/50"
                        >
                          <option value="handmatig">Handmatig</option>
                          <option value="voorstel">Voorstel</option>
                          <option value="automatisch">Automatisch</option>
                        </select>
                      </div>
                      <div class="flex items-center justify-between gap-4">
                        <div>
                          <p class="text-title-small text-gray-100">
                            Niet plannen na
                          </p>
                          <p class="text-label-medium text-gray-500 mt-1">
                            Automatische leerblokken eindigen nooit na dit
                            tijdstip.
                          </p>
                        </div>
                        <input
                          type="time"
                          aria-label="Niet plannen na"
                          value={$userSettings.aiSchedule.cutoffTime}
                          onchange={(e) => {
                            if (/^\d{2}:\d{2}$/.test(e.currentTarget.value))
                              updateAiSchedule({
                                cutoffTime: e.currentTarget.value,
                              });
                          }}
                          class="w-32 shrink-0 bg-surface-800/80 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-medium text-white focus:outline-none focus:border-primary-500/50"
                        />
                      </div>
                      <div class="flex items-center justify-between gap-4">
                        <div>
                          <p class="text-title-small text-gray-100">
                            Blokken per toets
                          </p>
                          <p class="text-label-medium text-gray-500 mt-1">
                            Aantal automatische leerblokken per toets.
                          </p>
                        </div>
                        <input
                          type="number"
                          aria-label="Blokken per toets"
                          min="0"
                          max="10"
                          step="1"
                          value={$userSettings.aiSchedule.blocksPerTest}
                          onchange={(e) => {
                            const v = parseInt(e.currentTarget.value, 10);
                            if (!isNaN(v))
                              updateAiSchedule({
                                blocksPerTest: Math.max(0, Math.min(10, v)),
                              });
                          }}
                          class="w-20 shrink-0 bg-surface-800/80 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-medium text-white text-center focus:outline-none focus:border-primary-500/50"
                        />
                      </div>
                      <div class="flex items-center justify-between gap-4">
                        <div>
                          <p class="text-title-small text-gray-100">
                            Minuten per blok
                          </p>
                          <p class="text-label-medium text-gray-500 mt-1">
                            Duur van één automatisch leerblok.
                          </p>
                        </div>
                        <input
                          type="number"
                          aria-label="Minuten per blok"
                          min="5"
                          max="240"
                          step="5"
                          value={$userSettings.aiSchedule.blockMinutes}
                          onchange={(e) => {
                            const v = parseInt(e.currentTarget.value, 10);
                            if (!isNaN(v))
                              updateAiSchedule({
                                blockMinutes: Math.max(5, Math.min(240, v)),
                              });
                          }}
                          class="w-20 shrink-0 bg-surface-800/80 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-medium text-white text-center focus:outline-none focus:border-primary-500/50"
                        />
                      </div>
                      <div class="flex items-center justify-between gap-4">
                        <div>
                          <p class="text-title-small text-gray-100">
                            Kijk vooruit (dagen)
                          </p>
                          <p class="text-label-medium text-gray-500 mt-1">
                            Automatische blokken staan hoogstens zoveel dagen
                            vóór de toets.
                          </p>
                        </div>
                        <input
                          type="number"
                          aria-label="Kijk vooruit in dagen"
                          min="1"
                          max="31"
                          step="1"
                          value={$userSettings.aiSchedule.lookaheadDays}
                          onchange={(e) => {
                            const v = parseInt(e.currentTarget.value, 10);
                            if (!isNaN(v))
                              updateAiSchedule({
                                lookaheadDays: Math.max(1, Math.min(31, v)),
                              });
                          }}
                          class="w-20 shrink-0 bg-surface-800/80 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-medium text-white text-center focus:outline-none focus:border-primary-500/50"
                        />
                      </div>
                    </div>

                    <div class="w-full h-px bg-white/5"></div>

                    <!-- Blocked times -->
                    <div class="space-y-3">
                      <div>
                        <p class="text-title-small text-gray-100">
                          Geblokkeerde tijden
                        </p>
                        <p class="text-label-medium text-gray-500 mt-1">
                          Terugkerende blokkades (bijv. sport, bijles). De
                          planner vermijdt deze.
                        </p>
                      </div>

                      {#if $userSettings.aiSchedule.blockedTimes.length === 0}
                        <p class="text-body-small text-gray-600 italic">
                          Geen blokkades — alles buiten slaap en lessen is
                          beschikbaar.
                        </p>
                      {:else}
                        <div class="space-y-2">
                          {#each $userSettings.aiSchedule.blockedTimes as bt, i}
                            <div
                              class="flex items-center gap-2 p-3 rounded-m3-sm bg-surface-800/60 border border-white/5"
                            >
                              <span
                                class="flex-1 text-body-small text-gray-300 font-mono"
                                >{bt.day} {bt.start}–{bt.end}</span
                              >
                              <Button
                                variant="text"
                                onclick={() => removeBlockedTime(i)}
                                class="text-red-400! px-2">Verwijder</Button
                              >
                            </div>
                          {/each}
                        </div>
                      {/if}

                      <div class="grid grid-cols-3 gap-2 items-end">
                        <div class="space-y-1">
                          <label
                            for="blockedDay"
                            class="text-label-small text-gray-500">Dag</label
                          >
                          <select
                            id="blockedDay"
                            bind:value={blockedDay}
                            class="w-full bg-surface-800 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-small text-white"
                          >
                            <option value="monday">Maandag</option>
                            <option value="tuesday">Dinsdag</option>
                            <option value="wednesday">Woensdag</option>
                            <option value="thursday">Donderdag</option>
                            <option value="friday">Vrijdag</option>
                            <option value="saturday">Zaterdag</option>
                            <option value="sunday">Zondag</option>
                            <option value="weekday">Werkdagen (ma-vr)</option>
                            <option value="weekend">Weekend (za-zo)</option>
                            <option value="daily">Dagelijks</option>
                          </select>
                        </div>
                        <div class="space-y-1">
                          <label
                            for="blockedStart"
                            class="text-label-small text-gray-500">Van</label
                          >
                          <input
                            id="blockedStart"
                            type="time"
                            bind:value={blockedStart}
                            class="w-full bg-surface-800 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-small text-white"
                          />
                        </div>
                        <div class="space-y-1">
                          <label
                            for="blockedEnd"
                            class="text-label-small text-gray-500">Tot</label
                          >
                          <input
                            id="blockedEnd"
                            type="time"
                            bind:value={blockedEnd}
                            class="w-full bg-surface-800 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-small text-white"
                          />
                        </div>
                      </div>
                      <Button
                        variant="tonal"
                        onclick={addBlockedTime}
                        class="w-full">Blokkade toevoegen</Button
                      >
                    </div>
                  </div>
                {:else if section.isSync}
                  <div
                    class="glass p-6 rounded-m3-md border-primary-500/20 space-y-6"
                  >
                    <p class="text-body-medium text-gray-500 leading-relaxed">
                      Friday bewaart je instellingen, planning, vrienden,
                      notities, quests en meer in een verborgen persoonlijke
                      Magister-afspraak. Op een nieuw apparaat of na opnieuw
                      inloggen haalt de app die automatisch op. De afspraak
                      verschijnt niet in de agenda.
                    </p>

                    <div class="flex items-center justify-between gap-4">
                      <div>
                        <p class="text-title-small text-gray-100">
                          Synchronisatie inschakelen
                        </p>
                        <p class="text-label-medium text-gray-500 mt-1">
                          Automatisch na inloggen en elke 10 minuten
                        </p>
                      </div>
                      <Switch
                        checked={syncSettings.enabled}
                        onCheckedChange={(v) => patchSync({ enabled: v })}
                        ariaLabel="Synchronisatie inschakelen"
                      />
                    </div>

                    <div class="space-y-2">
                      <label
                        for="syncDate"
                        class="text-label-small text-gray-500"
                        >Datum van de verborgen afspraak</label
                      >
                      <input
                        id="syncDate"
                        type="date"
                        value={syncSettings.date}
                        onchange={(e) => {
                          const value = e.currentTarget.value;
                          if (/^\d{4}-\d{2}-\d{2}$/.test(value))
                            patchSync({ date: value });
                        }}
                        class="w-full bg-surface-800 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-small text-white"
                      />
                      <p class="text-label-small text-gray-600">
                        Kies een vaste datum (bijvoorbeeld 1 september). Een
                        nieuw apparaat vindt deze datum automatisch via een
                        kleine index-afspraak; je hoeft daar niets in te
                        stellen. Bij het wijzigen van de datum verplaatst de
                        volgende sync de gegevens.
                      </p>
                    </div>

                    <div class="flex items-center justify-between gap-4">
                      <div>
                        <p class="text-title-small text-gray-100">
                          Versleutelen met een wachtwoord
                        </p>
                        <p class="text-label-medium text-gray-500 mt-1">
                          AES-GCM; het wachtwoord wordt nooit opgeslagen
                        </p>
                      </div>
                      <Switch
                        checked={syncSettings.encrypted}
                        onCheckedChange={(v) => patchSync({ encrypted: v })}
                        ariaLabel="Synchronisatie versleutelen"
                      />
                    </div>

                    {#if syncSettings.encrypted || syncSettings.remoteEncrypted}
                      <div class="space-y-2">
                        <label
                          for="syncPassphrase"
                          class="text-label-small text-gray-500"
                          >Sync-wachtwoord</label
                        >
                        <input
                          id="syncPassphrase"
                          type="password"
                          autocomplete="current-password"
                          bind:value={syncPassphrase}
                          placeholder={syncKeyReady
                            ? "Ontgrendeld voor deze sessie"
                            : "Voer je sync-wachtwoord in"}
                          class="w-full bg-surface-800 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-small text-white"
                        />
                        <p class="text-label-small text-gray-600">
                          {syncKeyReady
                            ? "Ontgrendeld. Het wachtwoord blijft alleen in het geheugen tot de app sluit."
                            : syncSettings.remoteEncrypted &&
                                !syncSettings.encrypted
                              ? "Het bestaande sync-document is versleuteld. Vul je wachtwoord in om te ontgrendelen; met versleuteling uit wordt het na deze sync onversleuteld opgeslagen."
                              : "Vergrendeld. Vul je wachtwoord in en synchroniseer. Zonder wachtwoord is versleutelde sync-data niet te herstellen."}
                        </p>
                      </div>
                    {/if}

                    <div class="space-y-2">
                      <p class="text-title-small text-gray-100">
                        Wat synchroniseert mee
                      </p>
                      {#each syncCategoryOptions as option (option.id)}
                        <div
                          class="flex items-center justify-between gap-3 py-2 border-b border-white/5 last:border-0"
                        >
                          <span class="text-body-small text-gray-300"
                            >{option.label}</span
                          >
                          <Switch
                            checked={syncSettings.categories[option.id]
                              ?.enabled !== false}
                            onCheckedChange={(v) =>
                              setSyncCategory(option.id, v)}
                            ariaLabel="Synchroniseer {option.label}"
                          />
                        </div>
                      {/each}
                    </div>

                    <div
                      class="rounded-m3-sm border border-amber-500/25 bg-amber-500/5 p-3 text-label-medium text-amber-200/80 leading-relaxed"
                    >
                      {#if syncSettings.encrypted}
                        De blokken zijn versleuteld, maar Magister ziet nog
                        steeds dat er sync-afspraken bestaan. Bewaar je
                        wachtwoord veilig: zonder wachtwoord zijn de gegevens
                        niet te herstellen. Je AI-API-sleutel wordt nooit
                        gesynchroniseerd.
                      {:else if syncSettings.remoteEncrypted}
                        Het bestaande sync-document is nog versleuteld.
                        Ontgrendel het met je wachtwoord; daarna wordt het
                        onversleuteld opgeslagen. Je AI-API-sleutel wordt nooit
                        gesynchroniseerd.
                      {:else}
                        De gegevens staan leesbaar in Magister. Zet gevoelige
                        categorieën uit of versleutel de sync hierboven. Je
                        AI-API-sleutel wordt nooit gesynchroniseerd.
                      {/if}
                    </div>

                    <div class="flex flex-wrap gap-2">
                      <Button
                        variant="filled"
                        onclick={() => doSync("both")}
                        disabled={syncBusy || $personId == null}
                      >
                        {syncBusy ? "Bezig…" : "Nu synchroniseren"}
                      </Button>
                      <Button
                        variant="tonal"
                        onclick={() => doSync("pull")}
                        disabled={syncBusy || $personId == null}
                        >Alleen ophalen</Button
                      >
                      <Button
                        variant="text"
                        onclick={() => doSync("push")}
                        disabled={syncBusy || $personId == null}
                        >Alleen versturen</Button
                      >
                      <Button
                        variant="text"
                        onclick={() => {
                          resetSyncMeta();
                          syncStatus.set({
                            state: "idle",
                            message: "Lokale sync-administratie gewist.",
                            at: Date.now(),
                            lastResult: null,
                          });
                        }}>Lokale administratie wissen</Button
                      >
                    </div>

                    {#if $syncStatus.state !== "idle"}
                      <p
                        class="text-body-small {$syncStatus.state === 'error'
                          ? 'text-red-400'
                          : $syncStatus.state === 'ok'
                            ? 'text-emerald-400'
                            : 'text-gray-400'}"
                      >
                        {$syncStatus.message}
                      </p>
                    {/if}
                    {#if syncSettings.lastSyncAt}
                      <p class="text-label-small text-gray-600">
                        Laatst gesynchroniseerd:
                        {new Date(syncSettings.lastSyncAt).toLocaleString(
                          "nl-NL",
                        )}
                      </p>
                    {/if}
                    <SyncLogCard />
                  </div>
                {:else if section.isMcp}
                  <div class="space-y-4">
                    <div class="glass p-6 rounded-m3-md border-primary-500/20 space-y-5">
                      <p class="text-body-medium text-gray-500 leading-relaxed">
                        De MCP-server is <b class="text-gray-300">ingebouwd in Friday</b>:
                        zet hem aan en Friday zelf beantwoordt MCP-aanroepen van
                        je AI-agent op <code>http://127.0.0.1:4721/mcp</code>
                        (standaard alleen op dit apparaat; toegang via je lokale
                        netwerk kun je hieronder aanzetten, nooit via internet).
                        Werkt in de desktop- en mobiele app; de webversie heeft
                        geen lokale server en kan dit niet aanbieden.
                      </p>

                      <div class="flex items-center justify-between gap-4">
                        <div>
                          <p class="text-title-small text-gray-100">
                            MCP-server inschakelen
                          </p>
                          <p class="text-label-medium text-gray-500 mt-1">
                            {#if isWeb}
                              Niet beschikbaar in de webversie — gebruik de
                              desktop- of mobiele app.
                            {:else}
                              Start de ingebouwde server (standaard
                              127.0.0.1:4721).
                            {/if}
                          </p>
                        </div>
                        <Switch
                          checked={$userSettings.mcpEnabled === true}
                          disabled={isWeb}
                          onCheckedChange={setMcpEnabled}
                          ariaLabel="MCP-server inschakelen"
                        />
                      </div>

                      <div class="flex items-center justify-between gap-4">
                        <div>
                          <p class="text-title-small text-gray-100">
                            Schrijftoegang voor tools
                          </p>
                          <p class="text-label-medium text-gray-500 mt-1">
                            Sta tools toe die iets wijzigen (bijv. een
                            afspraak maken of een bericht sturen). Standaard
                            uit: alleen lezen.
                          </p>
                        </div>
                        <Switch
                          checked={$userSettings.mcpAllowWrite === true}
                          disabled={isWeb}
                          onCheckedChange={(v) =>
                            userSettings.update((s) => ({
                              ...s,
                              mcpAllowWrite: v,
                            }))}
                          ariaLabel="Schrijftoegang voor MCP-tools"
                        />
                      </div>

                      <div class="space-y-2">
                        <p class="text-title-small text-gray-100">Token</p>
                        <div class="flex flex-wrap items-center gap-2">
                          <code class="min-w-0 flex-1 truncate rounded-m3-sm bg-surface-900 px-3 py-2.5 text-label-large text-gray-200">
                            {#if $userSettings.mcpToken}
                              {mcpTokenVisible
                                ? $userSettings.mcpToken
                                : "•".repeat(24)}
                            {:else}
                              (nog geen token)
                            {/if}
                          </code>
                          {#if $userSettings.mcpToken}
                            <Button
                              variant="tonal"
                              size="sm"
                              onclick={() =>
                                (mcpTokenVisible = !mcpTokenVisible)}
                            >
                              {mcpTokenVisible ? "Verberg" : "Toon"}
                            </Button>
                            <Button
                              variant="tonal"
                              size="sm"
                              onclick={() => {
                                userSettings.update((s) => ({
                                  ...s,
                                  mcpToken: generateMcpToken(),
                                }));
                                mcpTokenVisible = true;
                              }}
                            >
                              Vernieuw
                            </Button>
                          {:else}
                            <Button
                              variant="tonal"
                              size="sm"
                              disabled={isWeb}
                              onclick={() =>
                                userSettings.update((s) => ({
                                  ...s,
                                  mcpToken: generateMcpToken(),
                                }))}
                            >
                              Genereer token
                            </Button>
                          {/if}
                        </div>
                        <p class="text-label-medium text-gray-500">
                          Dit token hoort alleen in je MCP-client op dit
                          apparaat. Friday stuurt het nooit naar Magister of
                          de web-api.
                        </p>
                      </div>

                      <div class="space-y-2">
                        <div class="flex items-center justify-between gap-3">
                          <p class="text-title-small text-gray-100">Status</p>
                          <Button
                            variant="text"
                            size="sm"
                            onclick={refreshMcpStatus}
                          >
                            Vernieuw
                          </Button>
                        </div>
                        <p class="text-body-medium text-gray-400 tabular-nums">
                          {mcpStatus ??
                            "Nog niet opgehaald — klik op Vernieuw."}
                        </p>
                      </div>
                    </div>

                    <McpLanAccess disabled={isWeb} />

                    <div class="glass p-6 rounded-m3-md border-white/5 space-y-4">
                      <div>
                        <p class="text-title-small text-gray-100">
                          Je MCP-client koppelen
                        </p>
                        <p class="text-body-medium text-gray-500 mt-1 leading-relaxed">
                          Voeg dit toe aan de configuratie van je MCP-client
                          (bijv. Claude Desktop):
                        </p>
                      </div>
                      <pre
                        class="overflow-x-auto rounded-m3-sm bg-surface-900 p-3 text-label-medium text-gray-300">{JSON.stringify(
                        {
                          mcpServers: {
                            friday: {
                              url: "http://127.0.0.1:4721/mcp",
                              headers: {
                                Authorization: `Bearer ${$userSettings.mcpToken || "<token>"}`,
                              },
                            },
                          },
                        },
                        null,
                        2,
                      )}</pre>
                      <div class="flex items-center gap-2">
                        <Button
                          variant="tonal"
                          size="sm"
                          disabled={!$userSettings.mcpToken}
                          onclick={async () => {
                            try {
                              await navigator.clipboard.writeText(
                                JSON.stringify(
                                  {
                                    mcpServers: {
                                      friday: {
                                        url: "http://127.0.0.1:4721/mcp",
                                        headers: {
                                          Authorization: `Bearer ${$userSettings.mcpToken}`,
                                        },
                                      },
                                    },
                                  },
                                  null,
                                  2,
                                ),
                              );
                              mcpCopied = true;
                              setTimeout(() => (mcpCopied = false), 2000);
                            } catch {}
                          }}
                        >
                          {mcpCopied ? "Gekopieerd" : "Kopieer configuratie"}
                        </Button>
                        <a
                          href="https://github.com/JPDeerenberg/friday/blob/main/docs/MCP.md"
                          target="_blank"
                          rel="noreferrer"
                          class="text-label-large text-primary-300 underline decoration-primary-300/40 underline-offset-2 hover:text-primary-200"
                          >Volledige MCP-documentatie</a
                        >
                      </div>
                      <p class="text-label-medium text-gray-500 leading-relaxed">
                        Alleen-lezen tools werken altijd met een geldig token;
                        wijzigende tools vereisen hierboven de
                        schrijftoegang. Verborgen cijfers gaan nooit naar
                        buiten: alleen cijfers die je zelf als kaart geopend
                        hebt zijn zichtbaar voor de MCP-client.
                      </p>
                    </div>
                  </div>
                {:else if section.id === "dashboard"}
                  <DashboardLayoutEditor />
                {:else}
                  <div class="space-y-2">
                    {#if section.id === "meldingen"}
                      <SyncHealthCard />
                    {/if}
                    {#each section.settings as setting (setting.id)}
                      {#if (!setting.hideOnWeb || !isWeb) && (!setting.hideOnAndroid || !isAndroidApp) && (!setting.hideOnIOS || !isIOSDevice) && (!setting.androidOnly || isAndroidApp) && (!setting.desktopOnly || isDesktopApp) && (setting.type !== "action" || !setting.compactFor) && (setting.id !== "gamesEnabled" || $capabilities.features.games) && (setting.id !== "notifyPermission" || !isIOSDevice || isIOSApp)}
                        <div
                          class="glass p-5 rounded-m3-md border-white/5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 sm:gap-6 transition-all hover:bg-surface-800/40 {setting.type ===
                            'letters-editor' ||
                          setting.type === 'compensation-editor' ||
                          setting.type === 'teachers-editor'
                            ? 'sm:flex-wrap sm:items-start'
                            : ''}"
                        >
                          <div class="flex-1">
                            <p class="text-title-small text-gray-100">
                              {setting.id === "openDndSettings"
                                ? dndActionLabel()
                                : setting.id === "notifyPermission"
                                  ? notifyPermissionLabel()
                                  : setting.label}
                            </p>
                            <p
                              class="text-label-medium text-gray-500 mt-1 leading-relaxed"
                            >
                              {setting.id === "openDndSettings"
                                ? dndActionDescription()
                                : setting.id === "notifyPermission"
                                  ? notifyPermissionDescription()
                                  : setting.description}
                            </p>
                          </div>

                          {#if setting.type === "toggle"}
                            <div class="flex items-center gap-2 shrink-0">
                              <Switch
                                checked={($userSettings as any)[setting.id]}
                                onCheckedChange={(v) =>
                                  updateToggle(setting.id, v)}
                                ariaLabel={setting.label}
                              />
                              {#if section.id === "meldingen"}
                                {@const compactAction = getCompactAction(
                                  section,
                                  setting.id,
                                )}
                                {#if compactAction}
                                  <Button
                                    variant="tonal"
                                    onclick={() => compactAction.action()}
                                    disabled={isTestBusy(compactAction.id)}
                                    aria-label={compactAction.label}
                                    title={compactAction.description}
                                    class="h-8! px-3! text-label-small!"
                                  >
                                    {isTestBusy(compactAction.id)
                                      ? "..."
                                      : "Test"}
                                  </Button>
                                {/if}
                              {/if}
                            </div>
                          {:else if setting.type === "number"}
                            <input
                              type="number"
                              value={($userSettings as any)[setting.id]}
                              oninput={(e) =>
                                updateNumber(setting.id, e.currentTarget.value)}
                              min={setting.min}
                              max={setting.max}
                              step={setting.step ?? 1}
                              class="w-20 px-3 py-2 rounded-m3-xs bg-surface-950 border border-surface-700 text-title-small text-gray-100 text-center focus:outline-none focus:border-primary-500 shadow-inner"
                            />
                          {:else if setting.type === "notify-hours"}
                            <div class="flex items-center gap-2 shrink-0">
                              <input
                                type="number"
                                min="0"
                                max="23"
                                value={$userSettings.notifyNightSleepStart}
                                disabled={!$userSettings.notifyNightSleep}
                                onchange={(e) =>
                                  updateNumber(
                                    "notifyNightSleepStart",
                                    e.currentTarget.value,
                                  )}
                                aria-label="Nachtrust startuur"
                                class="w-16 px-2 py-2 rounded-m3-xs bg-surface-950 border border-surface-700 text-title-small text-gray-100 text-center focus:outline-none focus:border-primary-500 shadow-inner disabled:opacity-40"
                              />
                              <span class="text-label-medium text-gray-500"
                                >tot</span
                              >
                              <input
                                type="number"
                                min="0"
                                max="23"
                                value={$userSettings.notifyNightSleepEnd}
                                disabled={!$userSettings.notifyNightSleep}
                                onchange={(e) =>
                                  updateNumber(
                                    "notifyNightSleepEnd",
                                    e.currentTarget.value,
                                  )}
                                aria-label="Nachtrust einduur"
                                class="w-16 px-2 py-2 rounded-m3-xs bg-surface-950 border border-surface-700 text-title-small text-gray-100 text-center focus:outline-none focus:border-primary-500 shadow-inner disabled:opacity-40"
                              />
                            </div>
                          {:else if setting.type === "letters-editor"}
                            <div class="w-full sm:basis-full">
                              <LetterGradesEditor />
                            </div>
                          {:else if setting.type === "compensation-editor"}
                            <div class="w-full sm:basis-full">
                              <CompensationEditor />
                            </div>
                          {:else if setting.type === "teachers-editor"}
                            <div class="w-full sm:basis-full">
                              <TeacherNamesEditor />
                            </div>
                          {:else if setting.type === "theme-picker"}
                            <ColorSwatchPicker
                              colors={themeColors}
                              value={($userSettings as any)[setting.id]}
                              onSelect={(id) => updateSetting(setting.id, id)}
                            />
                          {:else if setting.type === "select"}
                            <select
                              value={setting.id === "notifyIntervalMinutes"
                                ? String($userSettings.notifyIntervalMinutes)
                                : setting.id === "startPage"
                                  ? startPageOptions.some(
                                      (option) =>
                                        option.value === $userSettings.startPage,
                                    )
                                    ? $userSettings.startPage
                                    : (startPageOptions[0]?.value ?? "dashboard")
                                  : setting.id === "notifyDndLeadMinutes"
                                    ? String($userSettings.notifyDndLeadMinutes)
                                    : ($userSettings as any)[setting.id]}
                              onchange={(e) =>
                                updateSetting(
                                  setting.id,
                                  e.currentTarget.value,
                                )}
                              class="bg-surface-800 border-none text-gray-200 text-label-medium rounded-m3-sm px-4 py-2.5 outline-none cursor-pointer hover:bg-surface-700 transition-colors shadow-sm"
                            >
                              {#each setting.id === "startPage" ? startPageOptions : setting.options as option}
                                <option value={option.value}
                                  >{option.label}</option
                                >
                              {/each}
                            </select>
                          {:else if setting.type === "effects-select"}
                            <select
                              value={$effectsPreference}
                              onchange={(e) =>
                                setEffectsPreference(
                                  e.currentTarget.value as EffectsPreference,
                                )}
                              class="bg-surface-800 border-none text-gray-200 text-label-medium rounded-m3-sm px-4 py-2.5 outline-none cursor-pointer hover:bg-surface-700 transition-colors shadow-sm"
                            >
                              {#each setting.options as option}
                                <option value={option.value}
                                  >{option.label}</option
                                >
                              {/each}
                            </select>
                          {:else if setting.type === "action"}
                            <Button
                              variant="tonal"
                              onclick={() => setting.action()}
                              disabled={setting.id === "exportAll"
                                ? exportBusy
                                : setting.id === "exportLog"
                                  ? logExportBusy
                                  : setting.id === "clearLogs"
                                    ? logClearBusy
                                    : isTestBusy(setting.id)}
                              class="px-5"
                            >
                              {#if setting.id === "exportAll"}
                                {#if exportBusy}
                                  <span class="inline-flex items-center gap-1.5"
                                    ><Icon
                                      name="loader"
                                      size={14}
                                      class="animate-spin"
                                    /> Bezig met exporteren...</span
                                  >
                                {:else}
                                  Exporteren
                                {/if}
                              {:else if setting.id === "exportLog"}
                                {#if logExportBusy}
                                  <span class="inline-flex items-center gap-1.5"
                                    ><Icon
                                      name="loader"
                                      size={14}
                                      class="animate-spin"
                                    /> Bezig met exporteren...</span
                                  >
                                {:else}
                                  Exporteren
                                {/if}
                              {:else if setting.id === "clearLogs"}
                                {#if logClearBusy}
                                  <span class="inline-flex items-center gap-1.5"
                                    ><Icon
                                      name="loader"
                                      size={14}
                                      class="animate-spin"
                                    /> Bezig met wissen...</span
                                  >
                                {:else}
                                  Wissen
                                {/if}
                              {:else if isTestBusy(setting.id)}
                                <span class="inline-flex items-center gap-1.5"
                                  ><Icon
                                    name="loader"
                                    size={14}
                                    class="animate-spin"
                                  /> Wachten...</span
                                >
                              {:else if setting.id === "openDndSettings"}
                                {dndActionLabel()}
                              {:else if setting.id === "notifyPermission"}
                                {notifyPermission === "granted"
                                  ? "Aan"
                                  : "Toestaan"}
                              {:else if setting.id === "previewGradeReveal"}
                                Bekijken
                              {:else if setting.id === "resetCardCollection"}
                                {resetArmed ? "Zeker weten?" : "Resetten"}
                              {:else}
                                Testen
                              {/if}
                            </Button>
                            {#if setting.id === "exportAll" && exportResult}
                              <p
                                class="text-label-small text-gray-400 font-mono mt-2 text-right max-w-[260px] leading-relaxed whitespace-pre-line break-words"
                              >
                                <Icon
                                  name={exportOk ? "check-circle" : "x-circle"}
                                  size={12}
                                  class="inline align-[-0.15em] mr-1 {exportOk
                                    ? 'text-emerald-400'
                                    : 'text-red-400'}"
                                />{exportResult}
                              </p>
                            {/if}
                            {#if setting.id === "exportLog" && logExportResult}
                              <p
                                class="text-label-small text-gray-400 font-mono mt-2 text-right max-w-[200px] leading-relaxed"
                              >
                                <Icon
                                  name={logExportOk
                                    ? "check-circle"
                                    : "x-circle"}
                                  size={12}
                                  class="inline align-[-0.15em] mr-1 {logExportOk
                                    ? 'text-emerald-400'
                                    : 'text-red-400'}"
                                />{logExportResult}
                              </p>
                            {/if}
                            {#if setting.id === "clearLogs" && logClearResult}
                              <p
                                class="text-label-small text-gray-400 font-mono mt-2 text-right max-w-[200px] leading-relaxed"
                              >
                                <Icon
                                  name={logClearOk
                                    ? "check-circle"
                                    : "x-circle"}
                                  size={12}
                                  class="inline align-[-0.15em] mr-1 {logClearOk
                                    ? 'text-emerald-400'
                                    : 'text-red-400'}"
                                />{logClearResult}
                              </p>
                            {/if}
                          {:else if setting.type === "offline-status"}
                            <div class="flex flex-col items-end gap-2">
                              <p class="text-label-small text-gray-500">
                                {$userSettings.offlineStorage
                                  ? `Laatst opgeslagen: ${offlineWhen($offlineStatus.lastSyncAt)}`
                                  : "Staat uit"}
                              </p>
                              {#if offlineInfo?.breakdown}
                                <p
                                  class="text-[11px] text-gray-500 text-right leading-relaxed max-w-[320px]"
                                >
                                  Agenda {bytesText(
                                    offlineInfo.breakdown.calendar,
                                  )} · Huiswerk {bytesText(
                                    offlineInfo.breakdown.assignments,
                                  )} · Berichten {bytesText(
                                    offlineInfo.breakdown.messages,
                                  )} · Bijlagen {bytesText(
                                    offlineInfo.breakdown.files,
                                  )} · Overig {bytesText(
                                    offlineInfo.breakdown.kv,
                                  )}
                                </p>
                              {:else if offlineInfo?.usage != null}
                                <p class="text-label-small text-gray-500">
                                  Gebruik: {bytesText(offlineInfo.usage)}
                                </p>
                              {/if}
                              {#if offlineInfo}
                                <p class="text-label-small text-gray-500">
                                  Opslag: {bytesText(offlineInfo.usage)}
                                  {#if offlineInfo.quota}
                                    van {bytesText(offlineInfo.quota)}
                                  {/if}
                                  · {offlineInfo.persisted === true
                                    ? "blijft bewaard"
                                    : offlineInfo.persisted === false
                                      ? "browser mag opruimen"
                                      : "bewaren onbekend"}
                                </p>
                              {/if}
                              {#if $offlineStorageState.full || offlineInfo?.full}
                                <p
                                  class="text-label-small text-amber-400 text-right max-w-[280px] leading-relaxed"
                                >
                                  {$offlineStorageState.message ??
                                    offlineInfo?.message ??
                                    "Opslag vol."}
                                </p>
                              {/if}
                              <div
                                class="flex flex-wrap items-center justify-end gap-2"
                              >
                                <Button
                                  variant="text"
                                  onclick={doOfflineClear}
                                  disabled={offlineBusy}
                                  class="text-red-400! hover:text-red-300! px-3"
                                >
                                  Wissen
                                </Button>
                                <Button
                                  variant="text"
                                  onclick={doOfflineCleanup}
                                  disabled={offlineCleanBusy ||
                                    !$userSettings.offlineStorage}
                                  class="px-3"
                                >
                                  {#if offlineCleanBusy}<Icon
                                      name="loader"
                                      size={14}
                                      class="animate-spin"
                                    /> Bezig...{:else}Opslag opruimen{/if}
                                </Button>
                                <Button
                                  variant="tonal"
                                  onclick={doOfflineSync}
                                  disabled={offlineBusy ||
                                    !$userSettings.offlineStorage ||
                                    !$personId}
                                  class="px-5"
                                >
                                  {#if offlineBusy}<Icon
                                      name="loader"
                                      size={14}
                                      class="animate-spin"
                                    /> Bezig...{:else}Nu opslaan{/if}
                                </Button>
                              </div>
                              {#if offlineMsg}
                                <p
                                  class="text-label-small text-gray-500 text-right max-w-[260px]"
                                >
                                  {offlineMsg}
                                </p>
                              {/if}
                              {#if lastOfflineRun && lastOfflineRun.failed.length > 0}
                                <p
                                  class="text-label-small text-amber-400 text-right max-w-[260px] leading-relaxed"
                                >
                                  Niet gelukt: {offlineFailed(lastOfflineRun)}
                                </p>
                              {/if}
                            </div>
                          {:else if setting.type === "download-dir"}
                            <div class="flex items-center gap-2">
                              {#if $userSettings.downloadDir}
                                <Button
                                  variant="text"
                                  onclick={clearDownloadDir}
                                  class="text-red-400! hover:text-red-300! px-3"
                                >
                                  Herstel
                                </Button>
                              {/if}
                              <Button
                                variant="tonal"
                                onclick={pickDownloadDir}
                                disabled={pickingDir}
                                class="px-5"
                              >
                                {#if pickingDir}<Icon
                                    name="loader"
                                    size={14}
                                    class="animate-spin"
                                  />{:else}Map Kiezen{/if}
                              </Button>
                            </div>
                            {#if dirError}
                              <p
                                class="text-label-small text-red-400 mt-2 text-right max-w-[260px] leading-relaxed"
                              >
                                {dirError}
                              </p>
                            {/if}
                            {#if $userSettings.downloadDir}
                              <p
                                class="text-label-small text-gray-500 font-mono mt-2 text-right max-w-[200px] truncate leading-relaxed"
                                title={folderLabelFromUri(
                                  $userSettings.downloadDir,
                                )}
                              >
                                {folderLabelFromUri($userSettings.downloadDir)}
                              </p>
                            {:else}
                              <p
                                class="text-label-small text-gray-600 mt-2 text-right"
                              >
                                Systeemstandaard
                              </p>
                            {/if}
                          {/if}
                        </div>
                        {#if setting.id === "notifyAutoDnd" && $userSettings.notifyAutoDnd && isAndroidApp}
                          <p
                            class="text-label-small text-gray-500 -mt-1 px-1"
                            aria-live="polite"
                          >
                            {#if dndStatus?.active && dndStatus.nextChangeAt > 0}
                              Nu aan tot {formatDndTime(dndStatus.nextChangeAt)}.
                            {:else if dndStatus && dndStatus.nextOnAt > 0}
                              Volgende: aan om {formatDndTime(dndStatus.nextOnAt)}.
                            {:else}
                              Nog geen komende lesblokken bekend.
                            {/if}
                          </p>
                        {/if}
                        {#if setting.id === "notifyAutoDnd" && $userSettings.notifyAutoDnd && dndAccessGranted === false}
                          <div
                            class="glass p-4 rounded-m3-md border border-amber-500/20 bg-amber-500/5 flex items-center justify-between gap-4 -mt-1"
                          >
                            <p
                              class="text-label-medium text-amber-400 leading-relaxed"
                            >
                              Niet Storen-toegang is nog niet verleend.
                              Automatisch Niet Storen werkt hierdoor niet.
                            </p>
                            <Button
                              variant="tonal"
                              onclick={openDndSettings}
                              class="shrink-0 bg-amber-500/15! text-amber-400! hover:bg-amber-500/25! border border-amber-500/20! px-4"
                            >
                              Toegang verlenen
                            </Button>
                          </div>
                        {/if}
                      {/if}
                    {/each}
                    {#if section.id === "meldingen"}
                      <DesktopNotifier />
                    {/if}
                    {#if section.id === "cijfers" && $resetCollectionNotice}
                      <div
                        class="glass p-4 rounded-m3-md border-emerald-400/20 flex items-center justify-between gap-3"
                        role="status"
                      >
                        <p
                          class="text-body-small text-emerald-300 flex items-center gap-2"
                        >
                          <Icon name="check-circle" size={14} />
                          {$resetCollectionNotice}
                        </p>
                        <Button
                          variant="text"
                          size="sm"
                          onclick={() => dismissResetCollectionNotice()}
                        >
                          Sluiten
                        </Button>
                      </div>
                    {/if}
                    {#if section.id === "meldingen" && notifyTestResult}
                      <p
                        class="text-label-medium px-1 {notifyTestResult.ok
                          ? 'text-emerald-400'
                          : 'text-red-400'}"
                        role="status"
                      >
                        <Icon
                          name={notifyTestResult.ok
                            ? "check-circle"
                            : "x-circle"}
                          size={13}
                          class="inline align-[-0.15em] mr-1"
                        />{notifyTestResult.text}
                      </p>
                    {/if}
                  </div>
                {/if}
              </section>
            {/if}
          {/each}

          <!-- ===== ADVANCED SECTION ===== -->
          {#snippet debugPanel()}
            <section id="settings-debug" in:fly={{ y: 20, delay: 0 }}>
              <button
                onclick={toggleDebug}
                aria-expanded={debugOpen}
                aria-controls="settings-debug-content"
                class="w-full flex items-center justify-between px-2 mb-4 group"
              >
                <h2
                  class="text-label-medium text-gray-600 group-hover:text-amber-500 transition-colors flex items-center gap-2"
                >
                  <svg
                    class="w-3 h-3 md:hidden text-amber-500/70"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="3"
                    ><path
                      d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
                    /><circle cx="12" cy="12" r="3" /></svg
                  >
                  <span>Geavanceerd</span>
                </h2>
                <div class="flex items-center gap-2">
                  <span class="text-label-small text-gray-700">
                    {debugOpen ? "Verbergen" : "Tonen"}
                  </span>
                  <svg
                    class="w-4 h-4 text-gray-600 transition-transform duration-200 {debugOpen
                      ? 'rotate-180'
                      : ''}"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2.5"><path d="m6 9 6 6 6-6" /></svg
                  >
                </div>
              </button>

              {#if debugOpen}
                <div
                  id="settings-debug-content"
                  transition:slide={{ duration: 250 }}
                  class="space-y-4"
                >
                  <!-- System info cards -->
                  {#if debugInfo}
                    <div
                      class="debug-card rounded-m3-md p-5 space-y-4 shadow-xl"
                    >
                      <p class="debug-label">Systeeminformatie</p>
                      <div class="grid grid-cols-2 gap-3">
                        <div class="info-tile">
                          <span class="info-tile-icon text-amber-500">
                            <svg
                              class="w-5 h-5"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="2.5"
                              ><path
                                d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L22 22"
                              /></svg
                            >
                          </span>
                          <div class="min-w-0">
                            <p class="info-tile-title">Token</p>
                            <p class="info-tile-value">
                              {debugInfo.tokenFile?.exists
                                ? `Geldig (${debugInfo.tokenFile.sizeBytes}B)`
                                : "Missend"}
                            </p>
                          </div>
                        </div>
                        <div class="info-tile">
                          <span class="info-tile-icon text-primary-400">
                            <svg
                              class="w-5 h-5"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="2.5"
                              ><path d="M9 11l3 3L22 4" /><path
                                d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"
                              /></svg
                            >
                          </span>
                          <div class="min-w-0">
                            <p class="info-tile-title">Sync State</p>
                            <p class="info-tile-value truncate">
                              {debugInfo.stateFile?.summary || "Geen bestand"}
                            </p>
                          </div>
                        </div>
                        <div class="info-tile col-span-2">
                          <span class="info-tile-icon text-gray-500">
                            <svg
                              class="w-5 h-5"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="2.5"
                              ><path
                                d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"
                              /></svg
                            >
                          </span>
                          <div class="min-w-0">
                            <p class="info-tile-title">Data Path</p>
                            <p
                              class="info-tile-value font-mono text-label-small break-all opacity-80"
                            >
                              {debugInfo.dataDir ?? "?"}
                            </p>
                          </div>
                        </div>
                      </div>
                      <Button
                        variant="outlined"
                        onclick={loadDebugInfo}
                        disabled={debugLoading}
                        class="w-full"
                      >
                        <svg
                          class="w-3.5 h-3.5 {debugLoading
                            ? 'animate-spin'
                            : ''}"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="3"
                          ><path
                            d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"
                          /><path d="M21 3v5h-5" /></svg
                        >
                        {debugLoading ? "Laden..." : "Gegevens verversen"}
                      </Button>
                    </div>
                  {:else}
                    <div
                      class="debug-card rounded-m3-md p-8 flex flex-col items-center justify-center gap-4 text-center"
                    >
                      <svg
                        class="w-10 h-10 text-gray-700"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.5"
                        ><circle cx="12" cy="12" r="10" /><path
                          d="M12 16v-4"
                        /><path d="M12 8h.01" /></svg
                      >
                      <p class="text-label-medium text-gray-600 max-w-[150px]">
                        Geen debug info geladen
                      </p>
                      <Button
                        variant="tonal"
                        onclick={loadDebugInfo}
                        class="px-8 bg-amber-500/15! text-amber-400! border border-amber-500/20!"
                        >Info ophalen</Button
                      >
                    </div>
                  {/if}

                  <!-- Sync interval -->
                  <div class="debug-card rounded-m3-md p-6 space-y-4">
                    <div class="flex items-center justify-between">
                      <p class="debug-label">Sync frequentie</p>
                      <div
                        class="px-3 py-1 bg-amber-500/15 rounded-m3-sm border border-amber-500/20"
                      >
                        <span
                          class="text-label-medium text-amber-500 tabular-nums"
                          >{intervalLabel(intervalSeconds)}</span
                        >
                      </div>
                    </div>
                    <input
                      type="range"
                      min="900"
                      max="3600"
                      step="300"
                      bind:value={intervalSeconds}
                      class="w-full h-2 bg-surface-800 rounded-full appearance-none cursor-pointer accent-amber-500 shadow-inner"
                    />
                    <p class="text-label-small text-gray-600 text-center -mt-1">
                      Android staat een minimum van 15 minuten toe voor
                      achtergrondsynchronisatie.
                    </p>
                    <div class="flex gap-2">
                      {#each [900, 1800, 3600] as preset}
                        <Chip
                          variant="filter"
                          selected={intervalSeconds === preset}
                          onclick={() => {
                            intervalSeconds = preset;
                          }}
                          class="flex-1 justify-center w-full"
                        >
                          {intervalLabel(preset)}
                        </Chip>
                      {/each}
                    </div>
                    <Button
                      variant="tonal"
                      onclick={applyInterval}
                      class="w-full bg-amber-500/15! text-amber-400! border border-amber-500/20! shadow-lg shadow-amber-500/20 py-3.5"
                    >
                      Interval Toepassen
                    </Button>
                    {#if intervalResult}
                      <p
                        class="text-label-small text-amber-400 font-mono text-center bg-amber-500/5 py-2 rounded-m3-sm"
                      >
                        {intervalResult}
                      </p>
                    {/if}
                  </div>

                  <!-- Night Sleep & Notifications -->
                  <div class="debug-card rounded-m3-md p-6 space-y-6">
                    <div class="space-y-4">
                      <div class="flex items-center justify-between">
                        <p class="debug-label">Nachtrust</p>
                        <Switch
                          checked={disableSyncAtNight}
                          onCheckedChange={(v) => {
                            disableSyncAtNight = v;
                            applyNightSleep();
                          }}
                          ariaLabel="Nachtrust"
                        />
                      </div>
                      {#if disableSyncAtNight}
                        <div class="flex gap-4 items-center" transition:slide>
                          <div class="flex-1 space-y-2">
                            <label
                              for="disableSyncStart"
                              class="text-label-medium text-gray-500"
                              >Start Uur</label
                            >
                            <input
                              id="disableSyncStart"
                              type="number"
                              min="0"
                              max="23"
                              bind:value={disableSyncAtNightStart}
                              onchange={applyNightSleep}
                              class="w-full bg-surface-800 text-gray-300 rounded-m3-xs p-2 text-center text-title-small border border-white/5"
                            />
                          </div>
                          <div class="flex-1 space-y-2">
                            <label
                              for="disableSyncEnd"
                              class="text-label-medium text-gray-500"
                              >Eind Uur</label
                            >
                            <input
                              id="disableSyncEnd"
                              type="number"
                              min="0"
                              max="23"
                              bind:value={disableSyncAtNightEnd}
                              onchange={applyNightSleep}
                              class="w-full bg-surface-800 text-gray-300 rounded-m3-xs p-2 text-center text-title-small border border-white/5"
                            />
                          </div>
                        </div>
                      {/if}
                    </div>

                    <div class="w-full h-[1px] bg-white/5"></div>

                    <div class="flex items-center justify-between">
                      <div>
                        <p class="debug-label">Notificaties Uitzetten</p>
                        <p
                          class="text-body-small text-red-400 mt-1 max-w-[200px]"
                        >
                          Stopt alle achtergrond notificaties volledig
                        </p>
                      </div>
                      <Switch
                        checked={disableAllNotifications}
                        onCheckedChange={(v) => {
                          disableAllNotifications = v;
                          applyDisableAllNotifications();
                        }}
                        ariaLabel="Notificaties uitzetten"
                      />
                    </div>
                  </div>

                  <!-- Actions row -->
                  <div class="grid grid-cols-2 gap-3">
                    <Button
                      variant="tonal"
                      onclick={doForceSync}
                      disabled={forceSyncBusy}
                      class="h-auto! flex-col p-6 gap-3 rounded-m3-md! hover:bg-surface-700/40 ring-1 ring-white/5"
                    >
                      <div
                        class="w-12 h-12 rounded-m3-md bg-amber-500/10 text-amber-500 flex items-center justify-center shadow-inner"
                      >
                        <svg
                          class="w-6 h-6 {forceSyncBusy ? 'animate-spin' : ''}"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2.5"
                          ><path
                            d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"
                          /><path d="M21 3v5h-5" /></svg
                        >
                      </div>
                      <div class="text-center">
                        <p class="text-label-medium text-gray-200">
                          Force Sync
                        </p>
                        <p class="text-label-small text-gray-600 mt-1">
                          Nu ophalen
                        </p>
                      </div>
                    </Button>
                    <Button
                      variant="tonal"
                      onclick={doClearState}
                      class="h-auto! flex-col p-6 gap-3 rounded-m3-md! hover:bg-red-500/10 ring-1 ring-white/5"
                    >
                      <div
                        class="w-12 h-12 rounded-m3-md bg-red-500/10 text-red-400 flex items-center justify-center shadow-inner"
                      >
                        <svg
                          class="w-6 h-6"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2.5"
                          ><path d="M3 6h18" /><path
                            d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"
                          /><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" /><line
                            x1="10"
                            y1="11"
                            x2="10"
                            y2="17"
                          /><line x1="14" y1="11" x2="14" y2="17" /></svg
                        >
                      </div>
                      <div class="text-center">
                        <p class="text-label-medium text-red-400">Baseline</p>
                        <p class="text-label-small text-gray-600 mt-1">
                          State wissen
                        </p>
                      </div>
                    </Button>
                  </div>

                  <!-- Logs -->
                  <div
                    class="debug-card rounded-m3-md p-5 space-y-4 overflow-hidden relative"
                  >
                    <div
                      class="flex items-center justify-between relative z-10"
                    >
                      <p class="debug-label">Systeemboodschappen</p>
                      <Button
                        variant="text"
                        onclick={() => (logs = [])}
                        class="text-gray-600! hover:text-red-400! px-3"
                      >
                        Opschonen
                      </Button>
                    </div>
                    <div
                      class="space-y-2 max-h-60 overflow-y-auto no-scrollbar relative z-10 pr-1"
                    >
                      {#each logs as log}
                        <div
                          class="flex gap-3 items-start p-2.5 rounded-m3-sm bg-surface-950/40 border border-white/5"
                          transition:slide={{ duration: 150 }}
                        >
                          <span
                            class="text-label-small text-gray-700 shrink-0 tabular-nums"
                            >{log.time}</span
                          >
                          <div class="flex-1 min-w-0">
                            <p
                              class="text-label-small font-mono text-gray-400 break-words leading-relaxed"
                            >
                              <span
                                class="{log.level === 'error'
                                  ? 'text-red-500'
                                  : log.level === 'warn'
                                    ? 'text-amber-500'
                                    : 'text-emerald-500'} text-label-medium mr-2"
                              >
                                {log.level.toUpperCase()}
                              </span>
                              {log.msg}
                            </p>
                          </div>
                        </div>
                      {:else}
                        <div
                          class="py-12 flex flex-col items-center justify-center opacity-30"
                        >
                          <svg
                            class="w-10 h-10 mb-4"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="1"
                            ><path
                              d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"
                            /></svg
                          >
                          <p class="text-label-small">Geen activiteiten</p>
                        </div>
                      {/each}
                    </div>
                    <!-- Glow effect -->
                    <div
                      class="absolute -bottom-10 -right-10 w-40 h-40 bg-primary-500/5 blur-[60px] rounded-full"
                    ></div>
                  </div>
                </div>
              {/if}
            </section>
          {/snippet}

          <!-- ===== GITHUB REPO INFO ===== -->
          {#if activeSection === "about"}
            <section id="settings-about" in:fly={{ y: 20 }} class="space-y-4">
              <div
                class="glass p-6 rounded-m3-md border-white/5 space-y-4 hover:bg-surface-800/40 transition-all"
              >
                <div class="flex items-center justify-between gap-4">
                  <div>
                    <h3 class="text-title-small text-gray-100">Updates</h3>
                    <p class="text-label-small text-gray-600 mt-0.5">
                      {#if appVersion}Huidige versie: {appVersion}{:else}Versie
                        laden…{/if}
                    </p>
                  </div>
                  <Button
                    variant="tonal"
                    onclick={() => refreshUpdateStatus()}
                    disabled={$updateStatus.status === "checking"}
                    class="shrink-0"
                  >
                    {$updateStatus.status === "checking"
                      ? "Controleren…"
                      : "Controleren"}
                  </Button>
                </div>

                {#if $updateStatus.status === "available" && $updateStatus.result}
                  <div
                    class="p-4 rounded-m3-md bg-primary-500/10 border border-primary-500/20 space-y-2"
                  >
                    <p class="text-title-small text-gray-100">
                      Update beschikbaar: {$updateStatus.result.tag}
                    </p>
                    {#if $updateStatus.result.publishedAt}
                      <p class="text-label-small text-gray-500">
                        Uitgebracht op {new Date(
                          $updateStatus.result.publishedAt,
                        ).toLocaleDateString("nl-NL", {
                          day: "numeric",
                          month: "long",
                          year: "numeric",
                        })}
                      </p>
                    {/if}
                    {#if $updateStatus.result.notes}
                      <details class="text-body-small text-gray-400">
                        <summary
                          class="cursor-pointer text-label-medium text-primary-400"
                          >Release-opmerkingen</summary
                        >
                        <p class="mt-2 whitespace-pre-wrap leading-relaxed">
                          {$updateStatus.result.notes.slice(0, 2000)}
                        </p>
                      </details>
                    {/if}
                    <Button
                      variant="filled"
                      onclick={() =>
                        openReleasePage(
                          $updateStatus.result?.htmlUrl ??
                            "https://github.com/JPDeerenberg/friday/releases/latest",
                        )}
                      class="w-full"
                    >
                      Bekijk release
                    </Button>
                  </div>
                {:else if $updateStatus.status === "up-to-date"}
                  <p
                    class="text-body-small text-emerald-400 inline-flex items-center gap-1.5"
                  >
                    <Icon name="check-circle" size={14} /> Je hebt de nieuwste versie.
                  </p>
                {:else if $updateStatus.status === "error"}
                  <p class="text-body-small text-red-400">
                    {$updateStatus.error}
                  </p>
                {:else if $updateStatus.status === "idle"}
                  <p class="text-body-small text-gray-600">
                    Nog niet gecontroleerd — tik op Controleren.
                  </p>
                {/if}
              </div>
              <UpdatePrefs />
              <div
                class="glass p-6 rounded-m3-md border-white/5 space-y-3 hover:bg-surface-800/40 transition-all"
              >
                <div>
                  <h3 class="text-title-small text-gray-100">Foutlog</h3>
                  <p class="text-body-small text-gray-400 mt-1 leading-relaxed">
                    Bij problemen kun je de foutlog kopiëren en naar de
                    beheerder sturen; er zitten geen wachtwoorden of tokens in.
                  </p>
                </div>
                <ErrorLogButton variant="outlined" size="sm" />
              </div>
              <div
                class="glass p-6 rounded-m3-md border-white/5 space-y-4 hover:bg-surface-800/40 transition-all"
              >
                <div class="flex items-center gap-3">
                  <div
                    class="w-10 h-10 rounded-m3-sm bg-surface-900 border border-surface-700/50 flex items-center justify-center text-gray-400 group-hover:rotate-6 transition-transform shadow-inner shrink-0"
                  >
                    <svg
                      class="w-5 h-5"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      ><path
                        d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4"
                      /><path d="M9 18c-4.51 2-5-2-7-2" /></svg
                    >
                  </div>
                  <div>
                    <h3 class="text-title-small text-gray-100">
                      Friday — Open source
                    </h3>
                    <p class="text-label-small text-gray-600 mt-0.5">
                      Bekijk de broncode op GitHub
                    </p>
                  </div>
                </div>

                <a
                  href="https://github.com/JPDeerenberg/friday"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="flex items-center justify-between p-4 rounded-m3-md bg-surface-900/60 border border-white/5 hover:bg-surface-800/80 hover:border-primary-500/30 transition-all group/repo active:scale-[0.98]"
                >
                  <div class="flex items-center gap-3 min-w-0">
                    <div
                      class="w-9 h-9 rounded-m3-sm bg-primary-500/15 flex items-center justify-center text-primary-400 shrink-0"
                    >
                      <svg
                        class="w-5 h-5"
                        viewBox="0 0 24 24"
                        fill="currentColor"
                        ><path
                          d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"
                        /></svg
                      >
                    </div>
                    <div class="min-w-0">
                      <p
                        class="text-title-small text-gray-200 truncate group-hover/repo:text-primary-400 transition-colors"
                      >
                        JPDeerenberg/friday
                      </p>
                      <p class="text-label-small text-gray-600 mt-0.5">
                        Magister Tauri app — Volg de ontwikkeling
                      </p>
                    </div>
                  </div>
                  <svg
                    class="w-5 h-5 text-gray-600 group-hover/repo:text-primary-400 transition-colors shrink-0"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2.5"
                    ><path
                      d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"
                    /><polyline points="15 3 21 3 21 9" /><line
                      x1="10"
                      y1="14"
                      x2="21"
                      y2="3"
                    /></svg
                  >
                </a>

                <!-- GitHub Stats via API -->
                {#if demo}
                  <p class="text-label-small text-gray-600 text-center">
                    GitHub-statistieken zijn uitgeschakeld in de demo.
                  </p>
                {:else if repoStats}
                  <div class="grid grid-cols-3 gap-3">
                    <div
                      class="bg-surface-900/50 rounded-m3-sm p-3 text-center border border-white/5"
                    >
                      <p class="text-title-large text-gray-200 tabular-nums">
                        {repoStats.stars}
                      </p>
                      <p class="text-label-small text-gray-600 mt-0.5">
                        Sterren
                      </p>
                    </div>
                    <div
                      class="bg-surface-900/50 rounded-m3-sm p-3 text-center border border-white/5"
                    >
                      <p class="text-title-large text-gray-200 tabular-nums">
                        {repoStats.forks}
                      </p>
                      <p class="text-label-small text-gray-600 mt-0.5">Forks</p>
                    </div>
                    <div
                      class="bg-surface-900/50 rounded-m3-sm p-3 text-center border border-white/5"
                    >
                      <p class="text-title-large text-gray-200 tabular-nums">
                        {repoStats.openIssues}
                      </p>
                      <p class="text-label-small text-gray-600 mt-0.5">
                        Issues
                      </p>
                    </div>
                  </div>
                {:else if repoStatsError}
                  <p
                    class="text-label-small text-red-400 text-center font-mono"
                  >
                    {repoStatsError}
                  </p>
                {:else}
                  <div class="flex items-center justify-center gap-2 py-2">
                    <div
                      class="w-4 h-4 border-2 border-primary-500 border-t-transparent rounded-full animate-spin"
                    ></div>
                    <span class="text-label-small text-gray-600"
                      >Repo info laden...</span
                    >
                  </div>
                {/if}
              </div>
              {#if $capabilities.features.crossDeviceSync || $capabilities.features.notifications}
                {@render debugPanel()}
              {/if}
            </section>
          {/if}

          <!-- ===== DEMO MODE (D6) ===== -->
          {#if activeSection === "demo"}
            <section id="settings-demo" in:fly={{ y: 20 }} class="space-y-4">
              <div
                class="glass p-6 rounded-m3-md border-white/5 space-y-4 hover:bg-surface-800/40 transition-all"
              >
                <div class="flex items-start gap-3">
                  <div
                    class="w-10 h-10 rounded-m3-sm bg-primary-500/15 flex items-center justify-center text-primary-400 shrink-0"
                  >
                    <Icon name="sparkles" size={20} />
                  </div>
                  <div class="min-w-0">
                    <h3 class="text-title-small text-gray-100">
                      {demo
                        ? "Je bekijkt de demo"
                        : "Probeer Friday zonder account"}
                    </h3>
                    <p
                      class="text-body-small text-gray-400 mt-1 leading-relaxed"
                    >
                      {#if demo}
                        Alle cijfers, berichten, vrienden en missies zijn
                        verzonnen. De demo gebruikt geen Magister-account, geen
                        API-sleutel en schrijft niets naar je echte opslag.
                      {:else}
                        Start een tijdelijke demo met fictieve data. Handig om
                        cijferkaarten, Wrapped, vrienden en de simulator te
                        proberen voordat je inlogt.
                      {/if}
                    </p>
                  </div>
                </div>

                {#if demo}
                  <div class="flex flex-wrap gap-2">
                    <Button variant="tonal" onclick={() => resetDemo()}>
                      Demo resetten
                    </Button>
                    <Button variant="outlined" onclick={() => exitDemo()}>
                      Demo verlaten
                    </Button>
                  </div>
                  <p class="text-label-small text-gray-600">
                    Reset wist de fictieve wijzigingen en laadt de demo opnieuw.
                    Demo verlaten brengt je terug naar het inlogscherm; je echte
                    gegevens blijven onaangeroerd.
                  </p>
                {:else}
                  <Button variant="filled" onclick={() => enterDemo()}>
                    Start demo
                  </Button>
                {/if}
              </div>
            </section>
          {/if}

          <div class="pt-10 flex flex-col items-center gap-2">
            <div class="w-10 h-[1px] bg-surface-800"></div>
            <p class="text-label-small text-gray-600 text-center">
              Versie {appVersion || "…"} • Friday App
            </p>
          </div>
        </div>
      </main>
    </div>
  {/if}
</div>

{#if showRevealPreview}
  <PackReveal
    preview
    queue={sampleCards}
    intensity={($userSettings.cardIntensity ?? "vol") as
      "uit" | "normaal" | "vol"}
    sound={$userSettings.cardSound === true}
    onclose={() => (showRevealPreview = false)}
  />
{/if}

<style>
  .glass {
    background: oklch(0.15 0.02 290 / 0.5);
    backdrop-filter: blur(20px);
    -webkit-backdrop-filter: blur(20px);
    border: 1px solid oklch(1 0 0 / 0.05);
    box-shadow: 0 10px 30px -10px rgba(0, 0, 0, 0.4);
  }

  .debug-card {
    background: oklch(0.1 0.01 290 / 0.8);
    border: 1px solid oklch(0.8 0.15 80 / 0.1);
    backdrop-filter: blur(30px);
  }

  .debug-label {
    font-size: var(--text-label-medium);
    line-height: var(--text-label-medium--line-height);
    letter-spacing: var(--text-label-medium--letter-spacing);
    font-weight: var(--text-label-medium--font-weight);
    color: rgb(75, 85, 99);
  }

  .info-tile {
    display: flex;
    align-items: center;
    gap: 12px;
    background: oklch(1 0 0 / 0.02);
    border-radius: var(--radius-m3-sm);
    padding: 12px 16px;
    min-width: 0;
    border: 1px solid oklch(1 0 0 / 0.03);
  }

  .info-tile-icon {
    flex-shrink: 0;
  }

  .info-tile-title {
    font-size: var(--text-label-small);
    line-height: var(--text-label-small--line-height);
    letter-spacing: var(--text-label-small--letter-spacing);
    font-weight: var(--text-label-small--font-weight);
    color: rgb(107, 114, 128);
  }

  .info-tile-value {
    font-size: var(--text-body-small);
    line-height: var(--text-body-small--line-height);
    letter-spacing: var(--text-body-small--letter-spacing);
    font-weight: 500;
    color: rgb(229, 231, 235);
    margin-top: 4px;
  }

  .no-scrollbar::-webkit-scrollbar {
    display: none;
  }
  .no-scrollbar {
    -ms-overflow-style: none;
    scrollbar-width: none;
  }
</style>
