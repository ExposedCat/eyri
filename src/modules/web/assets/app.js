(() => {
  const $ = (id) => document.getElementById(id);
  const ALLOC_PALETTE = [
    "#4d9bff", "#12d27a", "#f5a623", "#8d97ff", "#f472b6",
    "#22d3ee", "#fb923c", "#a3e635", "#2dd4bf", "#a78bfa",
  ];
  const COMPARISON_PALETTE = [
    "blue", "amber", "teal", "violet", "rose",
    "lime", "orange", "cyan", "magenta", "slate",
  ];
  const CHEVRON = `<svg class="dd-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`;
  const SORT_ARROW = `<svg class="sort-arrow" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>`;
  const OCC_PATTERN = /^([A-Z]{1,6})\d{6}[CP]\d{8}$/;
  const LOCAL_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const HOLDINGS_PAGE_SIZE = 10;
  const DERIVATIVE_TYPES = new Set(["OPT", "WAR", "FOP", "IOPT", "OPTION", "WARRANT"]);
  const UPPERCASE_WORDS = new Set(["ETF", "ETN", "ADR", "PLC", "AG", "SA", "SE", "NV", "LP", "LLC", "REIT", "UCITS", "USD", "EUR", "GBP", "II", "III", "IV", "S&P", "MSCI", "AI", "AMD", "IBM", "ASML", "NVIDIA"]);
  const SECTION_SUBVIEWS = {
    alltime: [{ key: "sold", label: "Sold" }, { key: "history", label: "Purchases" }],
    positions: [{ key: "holdings", label: "Holdings" }],
    worth: [{ key: "allocation", label: "Allocation" }, { key: "rsu", label: "RSUs" }],
  };
  const BENCHMARK_PRESETS = [
    { value: "sp500", label: "vs S&P 500" },
    { value: "momentum", label: "vs Momentum" },
    { value: "spyl", label: "vs SPYL" },
    { value: "none", label: "No benchmark" },
  ];
  const SESSION_TITLES = {
    REGULAR: "Market open",
    OPEN_24_7: "Open 24/7",
    PRE: "Pre-market",
    POST: "After-hours",
    CLOSED: "Market closed",
    UNKNOWN: "Session unknown",
  };

  const state = {
    user: null,
    forced: false,
    botUsername: null,
    botId: null,
    currency: "USD",
    mainView: "personal",
    routing: false,
    panelTab: "watchlist",
    panelTabChosen: false,
    panelSort: "daily",
    panelFilter: "",
    brokers: [],
    brokerTimer: null,
    historySyncTimer: null,
    overview: null,
    watchlistItems: [],
    snapshots: new Map(),

    personalSection: "alltime",
    personalUnit: "value",
    personalRange: "max",
    positionsRange: "1d",
    positionPerf: new Map(),
    personalBenchmark: localStorage.getItem("eyri_benchmark") || "sp500",
    personalFilter: "all",
    personalBucket: "",
    personalShowKp: true,
    personalShowBuys: true,
    personalShowSells: true,
    personalData: null,
    personalCache: new Map(),
    overviewCache: new Map(),
    tickerCache: new Map(),
    contextCache: new Map(),
    earningsCache: new Map(),
    comparisonPortfolioCache: new Map(),
    personalChartHandle: null,
    heatmapHandle: null,
    subViews: { alltime: "sold", positions: "holdings", worth: "allocation" },
    tableUnit: "value",
    tableSorts: {
      holdings: { key: "pnl", dir: "desc" },
      sold: { key: "pnl", dir: "desc" },
      history: { key: "date", dir: "desc" },
      rsu: { key: "date", dir: "asc" },
    },

    activeSymbol: null,
    tickerRange: "1d",
    tickerShowKp: true,
    tickerShowExt: true,
    tickerShowTrades: true,
    tickerData: null,
    tickerContext: null,
    tickerContextSymbol: null,
    tickerHoldings: null,
    tickerEarnings: null,
    tickerEarningsSymbol: null,
    tickerEarningsExpanded: false,
    tickerChartHandle: null,
    comparison: new Map(),
    comparisonName: "",
    comparisonAlign: false,
    comparisonFill: false,
    comparisonLoad: null,
    countdownTimer: null,
    refreshTimer: null,
    portfolioRefreshTimer: null,

    searchLocal: [],
    searchRemote: [],
    searchIdx: -1,
    searchSeq: 0,
  };

  const dropdowns = {};

  function escapeHtml(str) {
    return String(str ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
  const roundCents = (value) => Math.round(value * 100) / 100;

  function moneyFormatter(currency, options) {
    try {
      return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: currency === "GBX" ? "GBP" : currency,
        ...options,
      });
    } catch {
      return { format: (value) => `${value.toFixed(options.maximumFractionDigits ?? 2)} ${currency}` };
    }
  }

  function formatMoney(value, currency = state.currency, digits = 2) {
    if (!isNumber(value)) return "—";
    return moneyFormatter(currency, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
  }

  function formatCompactMoney(value, currency = state.currency) {
    if (!isNumber(value)) return "—";
    if (Math.abs(value) >= 10_000) {
      return moneyFormatter(currency, { notation: "compact", minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value);
    }
    return formatMoney(value, currency, Math.abs(value) >= 1000 ? 0 : 2);
  }

  function formatPrice(value) {
    if (!isNumber(value)) return "—";
    const abs = Math.abs(value);
    if (abs >= 1000) return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (abs >= 1) return value.toFixed(2);
    return value.toFixed(4);
  }

  function formatSignedMoney(value, currency = state.currency) {
    if (!isNumber(value)) return "—";
    const rounded = roundCents(value);
    const sign = rounded > 0 ? "+" : rounded < 0 ? "-" : "";
    return `${sign}${formatMoney(Math.abs(rounded), currency)}`;
  }

  function formatSignedPct(value) {
    if (!isNumber(value)) return "—";
    const rounded = roundCents(value);
    if (rounded === 0) return "0.00%";
    return `${rounded > 0 ? "+" : ""}${rounded.toFixed(2)}%`;
  }

  function formatVolume(volume) {
    if (!isNumber(volume)) return "—";
    if (volume >= 1_000_000_000) return `${(volume / 1_000_000_000).toFixed(2)}B`;
    if (volume >= 1_000_000) return `${(volume / 1_000_000).toFixed(2)}M`;
    if (volume >= 1_000) return `${(volume / 1_000).toFixed(1)}K`;
    return String(Math.round(volume));
  }

  function formatCountdown(ms) {
    if (ms <= 0) return "now";
    const totalSec = Math.floor(ms / 1000);
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    if (days > 0) return `${days}d ${hours}h ${minutes}m`;
    if (hours > 0) return `${hours}h ${minutes}m ${String(seconds).padStart(2, "0")}s`;
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  }

  function formatClock(unixMs, tz) {
    try {
      return new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false })
        .format(new Date(unixMs));
    } catch {
      return new Date(unixMs).toISOString().slice(11, 16);
    }
  }

  function formatShortDate(isoDate) {
    const date = new Date(`${isoDate}T00:00:00`);
    if (Number.isNaN(date.getTime())) return isoDate;
    const sameYear = date.getFullYear() === new Date().getFullYear();
    return date.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
  }

  function formatShortExpiry(isoDate) {
    if (!isoDate) return "";
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const [year, month] = isoDate.split("-");
    const monthName = months[Number(month) - 1];
    return monthName && year ? `${monthName} '${year.slice(2)}` : isoDate;
  }

  function formatLocalTime(unixMs) {
    const date = new Date(unixMs);
    const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    return date.toDateString() === new Date().toDateString()
      ? time
      : `${date.toLocaleDateString("en-US", { weekday: "short" })} ${time}`;
  }

  function formatLocalDateTime(unixMs) {
    const date = new Date(unixMs);
    return `${date.toLocaleDateString("en-CA")} ${date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
  }

  function localZoneName() {
    return new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(new Date())
      .find((part) => part.type === "timeZoneName")?.value ?? LOCAL_TZ;
  }

  function prettyName(name) {
    if (!name || /[a-z]/.test(name)) return name;
    return name.split(" ").map((word) =>
      UPPERCASE_WORDS.has(word) ? word : word.charAt(0) + word.slice(1).toLowerCase()
    ).join(" ");
  }

  function signClass(value) {
    if (!isNumber(value) || roundCents(value) === 0) return "";
    return value > 0 ? "pos" : "neg";
  }

  const joinParts = (...parts) => parts.filter((part) => part !== null && part !== undefined && part !== "").join(" · ");

  const skeleton = (width, height = 14) => `<span class="skeleton" style="width:${width};height:${height}px"></span>`;
  const EMPTY_ICON = `<svg width="40" height="40" viewBox="0 0 40 40" fill="none" aria-hidden="true"><path d="M6 30C11 21 15 18 20 21C24 23 28 19 34 11" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><path d="M6 35H34" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" opacity="0.4"/></svg>`;

  function emptyView(title, text = "") {
    return `<div class="empty-view">${EMPTY_ICON}<strong>${escapeHtml(title)}</strong>${text ? `<span>${escapeHtml(text)}</span>` : ""}</div>`;
  }

  function skeletonRows(count = 5) {
    return `<div class="skeleton-rows">${Array.from({ length: count }, (_, index) =>
      `<div class="skeleton-row">${skeleton(`${38 + (index * 17) % 30}%`)}${skeleton("18%")}</div>`
    ).join("")}</div>`;
  }

  function clearCanvas(id) {
    const canvas = $(id);
    canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
  }

  async function api(path, options = {}) {
    const retryable = !options.method || options.method === "GET";
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(path, {
          credentials: "same-origin",
          ...options,
          headers: {
            "Content-Type": "application/json",
            "X-Requested-With": "EyriWeb",
            ...(options.headers || {}),
          },
        });
      } catch {
        res = null;
      }
      const unreachable = !res || [502, 503, 504].includes(res.status);
      if (unreachable && retryable && attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
        continue;
      }
      if (unreachable) throw new Error("Eyri is unreachable right now, probably restarting. Try again in a minute.");
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        showLogin("Session expired. Please sign in with Telegram.");
        throw new Error("Unauthorized");
      }
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      return data;
    }
  }

  function createDropdown(root, { options, value, format, search, onChange }) {
    root.classList.add("dd");
    root.innerHTML = `
      <button type="button" class="dd-btn" aria-haspopup="listbox" aria-expanded="false"><span class="dd-label"></span>${CHEVRON}</button>
      <div class="dd-menu hidden" role="listbox">
        ${search ? `<div class="dd-search"><div class="search-field compact"><input type="text" placeholder="${escapeHtml(search.placeholder)}" autocomplete="off" spellcheck="false"></div></div>` : ""}
        <div class="dd-options"></div>
      </div>`;
    const button = root.querySelector(".dd-btn");
    const menu = root.querySelector(".dd-menu");
    const list = root.querySelector(".dd-options");
    const input = root.querySelector(".dd-search input");
    const dropdown = { options, value, results: [], searchTimer: null };

    const buttonText = () => format?.(dropdown.value) ?? dropdown.options.find((option) => option.value === dropdown.value)?.label ?? dropdown.value;
    const renderButton = () => {
      root.querySelector(".dd-label").textContent = buttonText();
    };
    const optionHtml = (option) => `
      <button type="button" class="dd-option ${option.value === dropdown.value ? "selected" : ""}" role="option" data-value="${escapeHtml(option.value)}">
        <span>${escapeHtml(option.label)}</span>${option.hint ? `<span class="dd-hint">${escapeHtml(option.hint)}</span>` : ""}
      </button>`;
    const renderOptions = () => {
      const typed = input?.value.trim();
      list.innerHTML = dropdown.options.map(optionHtml).join("") +
        (typed
          ? `<div class="dd-group">${escapeHtml(search.groupTitle)}</div>` +
            (dropdown.results.length ? dropdown.results.map(optionHtml).join("") : `<div class="dd-empty">Searching…</div>`)
          : "");
      list.querySelectorAll(".dd-option").forEach((optionEl) => {
        optionEl.addEventListener("click", () => select(optionEl.dataset.value));
      });
      place();
    };
    const place = () => {
      const rect = button.getBoundingClientRect();
      menu.style.minWidth = `${rect.width}px`;
      menu.style.top = `${rect.bottom + 6}px`;
      menu.style.left = `${Math.max(8, Math.min(window.innerWidth - menu.offsetWidth - 8, rect.left))}px`;
    };
    const closeOnOutsideScroll = (event) => {
      if (!menu.contains(event.target)) close();
    };
    const close = () => {
      menu.classList.add("hidden");
      root.classList.remove("open");
      button.setAttribute("aria-expanded", "false");
      window.removeEventListener("scroll", closeOnOutsideScroll, true);
      window.removeEventListener("resize", close);
    };
    const open = () => {
      for (const other of Object.values(dropdowns)) other.close();
      if (input) input.value = "";
      dropdown.results = [];
      renderOptions();
      menu.classList.remove("hidden");
      root.classList.add("open");
      button.setAttribute("aria-expanded", "true");
      place();
      window.addEventListener("scroll", closeOnOutsideScroll, true);
      window.addEventListener("resize", close);
      (input ?? list.querySelector(".selected") ?? list.querySelector(".dd-option"))?.focus();
    };
    const select = (selected) => {
      dropdown.value = selected;
      renderButton();
      close();
      button.focus();
      onChange(selected);
    };

    button.addEventListener("click", () => (menu.classList.contains("hidden") ? open() : close()));
    root.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        close();
        button.focus();
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const items = [...list.querySelectorAll(".dd-option")];
      if (!items.length || menu.classList.contains("hidden")) return;
      event.preventDefault();
      const current = items.indexOf(document.activeElement);
      const next = event.key === "ArrowDown" ? Math.min(items.length - 1, current + 1) : Math.max(0, current - 1);
      items[next].focus();
    });
    document.addEventListener("pointerdown", (event) => {
      if (!root.contains(event.target)) close();
    });
    if (input) {
      input.addEventListener("input", () => {
        clearTimeout(dropdown.searchTimer);
        dropdown.results = [];
        renderOptions();
        const typed = input.value.trim();
        if (!typed) return;
        dropdown.searchTimer = setTimeout(async () => {
          const results = await search.query(typed);
          if (input.value.trim() !== typed) return;
          dropdown.results = results;
          renderOptions();
        }, 200);
      });
      input.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        const typed = input.value.trim().toUpperCase();
        const picked = dropdown.results[0]?.value ?? typed;
        if (picked) select(picked);
      });
    }

    renderButton();
    const handle = {
      close,
      setValue(next) {
        dropdown.value = next;
        renderButton();
      },
      setOptions(next) {
        dropdown.options = next;
        renderButton();
      },
    };
    return handle;
  }

  function initTheme() {
    const saved = localStorage.getItem("eyri_theme");
    if (saved === "light" || saved === "dark") document.documentElement.setAttribute("data-theme", saved);
  }

  function setTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("eyri_theme", theme);
    state.personalChartHandle?.redraw();
    state.tickerChartHandle?.redraw();
  }

  function closePopovers() {
    for (const id of ["broker-popover", "account-popover"]) $(id).classList.add("hidden");
  }

  function openPopover(id, anchor, render) {
    const popover = $(id);
    const wasOpen = !popover.classList.contains("hidden") && popover.dataset.anchor === anchor.id;
    closePopovers();
    if (wasOpen) return;
    popover.dataset.anchor = anchor.id;
    render();
    popover.classList.remove("hidden");
    const rect = anchor.getBoundingClientRect();
    popover.style.bottom = `${window.innerHeight - rect.top + 8}px`;
    popover.style.left = `${Math.max(8, Math.min(window.innerWidth - popover.offsetWidth - 8, rect.left))}px`;
  }

  function renderAccountPopover() {
    const theme = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
    const name = $("account-btn").dataset.name;
    $("account-popover").innerHTML = `
      <div class="popover-title">${escapeHtml(name)}</div>
      <button class="popover-item ${theme === "dark" ? "active" : ""}" type="button" data-theme-choice="dark">Dark theme</button>
      <button class="popover-item ${theme === "light" ? "active" : ""}" type="button" data-theme-choice="light">Light theme</button>
      ${state.forced
        ? `<div class="popover-note">Local session</div>`
        : `<button class="popover-item danger" type="button" data-sign-out>Sign out</button>`}`;
    $("account-popover").querySelectorAll("[data-theme-choice]").forEach((btn) => {
      btn.addEventListener("click", () => {
        setTheme(btn.dataset.themeChoice);
        renderAccountPopover();
      });
    });
    $("account-popover").querySelector("[data-sign-out]")?.addEventListener("click", signOut);
  }

  async function signOut() {
    closePopovers();
    clearTimeout(state.historySyncTimer);
    if (state.brokerTimer) clearTimeout(state.brokerTimer);
    await fetch("/api/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: { "X-Requested-With": "EyriWeb" },
    }).catch(() => {});
    state.user = null;
    state.overview = null;
    state.personalData = null;
    state.tickerData = null;
    state.tickerEarnings = null;
    state.tickerEarningsSymbol = null;
    state.earningsCache.clear();
    state.comparison.clear();
    state.comparisonPortfolioCache.clear();
    state.comparisonName = "";
    state.comparisonAlign = false;
    state.comparisonFill = false;
    showLogin();
  }

  function telegramAuthUrl() {
    if (!state.botId) return null;
    const origin = location.origin;
    const returnTo = `${origin}${location.pathname}${location.search}`;
    const params = new URLSearchParams({
      bot_id: state.botId,
      origin,
      request_access: "write",
      return_to: returnTo,
    });
    return `https://oauth.telegram.org/auth?${params.toString()}`;
  }

  function consumeTelegramAuthHash() {
    const match = location.hash.match(/[#&?]tgAuthResult=([A-Za-z0-9\-_=]+)/);
    if (!match) return null;
    const cleanedHash = location.hash
      .replace(/([#&?])tgAuthResult=[A-Za-z0-9\-_=]+(&?)/, (_, sep, trail) => (sep === "#" && trail ? "#" : ""))
      .replace(/^#$/, "");
    history.replaceState(null, "", `${location.pathname}${location.search}${cleanedHash}`);
    try {
      let base64 = match[1].replaceAll("-", "+").replaceAll("_", "/");
      const pad = base64.length % 4;
      if (pad > 1) base64 += "=".repeat(4 - pad);
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const parsed = JSON.parse(new TextDecoder().decode(bytes));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { payload: parsed } : { invalid: true };
    } catch {
      return { invalid: true };
    }
  }

  function showLogin(errorMsg = null) {
    state.user = null;
    $("splash").classList.add("hidden");
    $("workspace").classList.add("hidden");
    $("login-view").classList.remove("hidden");
    $("login-status").classList.add("hidden");
    if (state.countdownTimer) clearInterval(state.countdownTimer);
    if (state.refreshTimer) clearInterval(state.refreshTimer);
    if (state.portfolioRefreshTimer) clearInterval(state.portfolioRefreshTimer);
    clearTimeout(chartRevalidateTimer);

    const errEl = $("login-error");
    errEl.textContent = errorMsg ?? "";
    errEl.classList.toggle("hidden", !errorMsg);

    const slot = $("telegram-widget-container");
    slot.innerHTML = "";
    const authUrl = telegramAuthUrl();
    if (authUrl) {
      $("telegram-setup-hint").classList.add("hidden");
      const link = document.createElement("a");
      link.className = "tg-login-btn";
      link.href = authUrl;
      link.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M20.665 3.717l-17.73 6.837c-1.21.486-1.203 1.161-.222 1.462l4.552 1.42 10.532-6.645c.498-.303.953-.14.579.192l-8.533 7.701-.314 4.692c.46 0 .663-.211.921-.46l2.211-2.15 4.599 3.397c.848.467 1.457.227 1.668-.785l3.019-14.228c.309-1.239-.473-1.8-1.282-1.434z"/></svg><span>Log in with Telegram</span>`;
      slot.appendChild(link);
    } else {
      $("telegram-setup-hint").classList.remove("hidden");
    }
  }

  async function boot() {
    initTheme();
    const params = new URLSearchParams(location.search);
    let loginError = params.get("login_error");
    if (loginError !== null) {
      params.delete("login_error");
      const nextSearch = params.toString();
      history.replaceState(null, "", `${location.pathname}${nextSearch ? `?${nextSearch}` : ""}${location.hash}`);
    }

    const hashAuth = consumeTelegramAuthHash();
    if (hashAuth) {
      if (hashAuth.invalid) {
        loginError = "Invalid Telegram sign-in response. Please try again.";
      } else {
        $("splash").classList.add("hidden");
        $("login-view").classList.remove("hidden");
        $("login-error").classList.add("hidden");
        const statusEl = $("login-status");
        statusEl.textContent = "Signing in with Telegram…";
        statusEl.classList.remove("hidden");
        try {
          const res = await fetch("/api/auth/telegram", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json", "X-Requested-With": "EyriWeb" },
            body: JSON.stringify(hashAuth.payload),
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok && data.authenticated && data.user) {
            state.botUsername = data.botUsername || null;
            state.botId = data.botId || null;
            state.user = data.user;
            state.forced = false;
            statusEl.classList.add("hidden");
            enterWorkspace();
            return;
          }
          loginError = data.error || "Telegram sign-in failed.";
        } catch {
          loginError = "Unable to reach Eyri server.";
        }
        statusEl.classList.add("hidden");
      }
    }

    try {
      const data = await fetch("/api/auth/session", { credentials: "same-origin" }).then((res) => res.json());
      state.botUsername = data.botUsername || null;
      state.botId = data.botId || null;
      state.forced = Boolean(data.forced);
      if (data.authenticated && data.user) {
        state.user = data.user;
        enterWorkspace();
      } else {
        showLogin(loginError);
      }
    } catch {
      showLogin("Unable to reach Eyri server.");
    }
  }

  function holdingOpenSymbol(holding) {
    return (holding.chartSymbol || holding.optionMeta?.occSymbol || holding.yahooSymbol || holding.ticker).toUpperCase();
  }

  function holdingTitle(holding) {
    return holding.label || holding.displayTicker || holding.ticker;
  }

  function defaultTickerSymbol() {
    const holdings = state.overview?.holdings || [];
    const stock = holdings.find((holding) => holding.assetType === "stock");
    if (stock) return holdingOpenSymbol(stock);
    return state.watchlistItems[0]?.symbol || null;
  }

  function watchedSymbols() {
    return state.watchlistItems.map((item) => item.symbol.toUpperCase());
  }

  function labelForSymbol(symbol) {
    const key = symbol.toUpperCase();
    const holding = (state.overview?.holdings || []).find((item) => holdingOpenSymbol(item) === key);
    if (holding) return { ticker: holding.displayTicker, label: holding.label };
    return { ticker: null, label: state.watchlistItems.find((item) => item.symbol.toUpperCase() === key)?.label ?? null };
  }

  const BROKER_LABEL = {
    ready: "Connected",
    recovering: "Connecting",
    blocked: "Stopped",
    unavailable: "Unreachable",
    unknown: "Unknown",
  };

  async function loadBrokerStatus() {
    const data = await api("/api/brokers/status").catch(() => null);
    if (data) state.brokers = data.brokers || [];
    renderBrokerStatus();
    const busy = state.brokers.some((broker) => broker.state !== "ready" || (broker.restart && !broker.restart.done));
    if (state.brokerTimer) clearTimeout(state.brokerTimer);
    if (state.user) state.brokerTimer = setTimeout(loadBrokerStatus, busy ? 4_000 : 30_000);
  }

  const BROKER_SEVERITY = { ready: 0, unknown: 1, recovering: 2, blocked: 3, unavailable: 3 };

  function brokerView(broker) {
    if (broker.kind === "t212") {
      const labels = { ready: "Synced", recovering: broker.checks.some(c => c.name === "Cash ledger exports" && c.state === "pending") ? "Preparing export" : "Syncing", blocked: "Sync failed", unknown: "Awaiting sync" };
      return { ...broker, tone: broker.state, label: labels[broker.state], title: `Trading 212 #${broker.integrationId}` };
    }
    const restarting = broker.restart && !broker.restart.done;
    return {
      ...broker,
      restarting,
      title: state.brokers.length > 1 ? `IB Gateway · ${broker.host}` : "IB Gateway",
      tone: restarting ? "recovering" : broker.state,
      label: restarting ? "Restarting" : (BROKER_LABEL[broker.state] || broker.state),
      detail: restarting ? broker.restart.message : broker.message,
    };
  }

  function renderBrokerStatus() {
    const pill = $("broker-status");
    const brokers = state.brokers.map(brokerView);
    const mobile = $("broker-status-mobile");
    if (!brokers.length) {
      pill.classList.add("hidden");
      mobile.classList.add("hidden");
      $("broker-popover").classList.add("hidden");
      return;
    }
    const worst = brokers.reduce((current, broker) =>
      (BROKER_SEVERITY[broker.tone] ?? 1) > (BROKER_SEVERITY[current.tone] ?? 1) ? broker : current);
    const t212 = worst.kind === "t212";
    pill.className = `status-pill ${worst.tone}`;
    pill.innerHTML = `<span class="broker-dot"></span><b>${t212 ? "T212" : "IBKR"}</b>${t212 || worst.tone !== "ready" ? `<span>${escapeHtml(worst.label)}</span>` : ""}`;
    pill.title = brokers.map(broker => `${broker.title}: ${broker.label}`).join("\n");
    mobile.className = `status-dot-btn ${worst.tone}`;
    mobile.setAttribute("aria-label", pill.title);
    if (!$("broker-popover").classList.contains("hidden")) renderBrokerPopover();
  }

  function renderBrokerPopover() {
    const popover = $("broker-popover");
    popover.innerHTML = state.brokers.map(brokerView).map((broker) => `
      <div class="popover-title">
        <span>${escapeHtml(broker.title)}</span>
        <span class="status-text ${escapeHtml(broker.tone)}"><span class="broker-dot"></span>${escapeHtml(broker.label)}</span>
      </div>
      ${broker.detail ? `<div class="popover-note">${escapeHtml(broker.detail)}</div>` : ""}
      ${broker.kind === "t212" ? broker.checks.map(check => {
        const detail = check.message || (check.lastSuccess ? new Date(check.lastSuccess).toLocaleString() : check.state);
        return `<div class="popover-note">${escapeHtml(check.name)} · ${escapeHtml(detail)}</div>`;
      }).join("") : `<button class="popover-item" type="button" data-host="${escapeHtml(broker.host)}" data-restarting="${broker.restarting ? "1" : ""}">
        ${broker.restarting ? "Force restart" : "Restart gateway"}
      </button>`}`).join("");
    popover.querySelectorAll("[data-host]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const host = btn.dataset.host;
        const prompt = btn.dataset.restarting === "1"
          ? `IB Gateway ${host} is still restarting. Force a fresh restart? IBKR will ask for 2FA again.`
          : `Restart IB Gateway ${host}? IBKR will log in again.`;
        if (!confirm(prompt)) return;
        btn.disabled = true;
        try {
          await api("/api/brokers/restart", { method: "POST", body: JSON.stringify({ host }) });
        } catch (err) {
          alert(err instanceof Error ? err.message : String(err));
        }
        loadBrokerStatus();
      });
    });
  }

  function enterWorkspace() {
    $("splash").classList.add("hidden");
    $("login-view").classList.add("hidden");
    $("workspace").classList.remove("hidden");

    const name = [state.user.firstName, state.user.lastName].filter(Boolean).join(" ") ||
      (state.user.username ? `@${state.user.username}` : `User ${state.user.userId}`);
    $("account-btn").dataset.name = state.forced ? `${name} (local)` : name;
    loadBrokerStatus();

    const avatar = $("user-avatar");
    if (state.user.photoUrl) avatar.innerHTML = `<img src="${escapeHtml(state.user.photoUrl)}" alt="">`;
    else avatar.textContent = name.slice(0, 1).toUpperCase();

    const initial = parseRoute();
    const initialTicker = initial.symbol ?? new URLSearchParams(window.location.search).get("ticker");
    restoreComparison();
    if (initial.section) state.personalSection = initial.section;
    state.routing = true;
    if (initialTicker) {
      state.activeSymbol = initialTicker.toUpperCase();
      switchMainView("ticker", false);
    } else if (initial.comparison && state.comparison.size) {
      switchMainView("comparison", false);
    } else {
      switchMainView("personal", false);
    }
    setPersonalSection(state.personalSection, false);
    state.routing = false;
    history.replaceState(null, "", routeHash());

    refreshAll();
    state.refreshTimer = setInterval(refreshMarket, 20_000);
    state.portfolioRefreshTimer = setInterval(refreshPortfolio, 30_000);
  }

  function canRefresh() {
    return state.user && document.visibilityState === "visible";
  }

  function refreshMarket() {
    if (!canRefresh()) return;
    refreshSnapshots();
    if (state.mainView === "ticker") {
      loadTickerView(state.activeSymbol, { silent: true });
      if (state.tickerData && state.tickerEarnings?.recent?.isToday) {
        loadTickerEarnings(state.tickerData, { silent: true });
      }
    }
    if (state.mainView === "comparison") loadComparisonView({ silent: true });
  }

  function refreshPortfolio() {
    if (!canRefresh()) return;
    loadOverview(false, true);
    if (state.mainView === "personal") loadPersonalChart(false, true);
  }

  async function refreshAll(force = false) {
    $("refresh-btn").classList.add("spinning");
    if (force) {
      state.positionPerf.clear();
      state.comparisonPortfolioCache.clear();
    }
    try {
      const overviewAndSnaps = loadOverview(force).then(() => refreshSnapshots());
      const mainTask = state.mainView === "ticker"
        ? loadTickerView(state.activeSymbol)
        : state.mainView === "comparison"
        ? loadComparisonView({ force })
        : state.personalSection === "positions"
        ? Promise.resolve()
        : loadPersonalChart(force);
      await Promise.all([overviewAndSnaps, mainTask]);
    } finally {
      $("refresh-btn").classList.remove("spinning");
    }
  }

  const ROUTE_SECTIONS = { total: "alltime", positions: "positions", worth: "worth" };

  function parseRoute(hash = location.hash) {
    if (hash === "#/comparison") return { comparison: true };
    const ticker = hash.match(/^#\/t\/(.+)$/);
    if (ticker) {
      try {
        return { symbol: decodeURIComponent(ticker[1]).toUpperCase() };
      } catch {
        return {};
      }
    }
    const section = ROUTE_SECTIONS[hash.replace(/^#\/?/, "")];
    return section ? { section } : {};
  }

  function routeHash() {
    if (state.mainView === "comparison") return "#/comparison";
    if (state.mainView === "ticker" && state.activeSymbol) return `#/t/${encodeURIComponent(state.activeSymbol)}`;
    return `#/${state.personalSection === "alltime" ? "total" : state.personalSection}`;
  }

  /** Records a user navigation so the browser's back and forward buttons retrace it. */
  function pushRoute() {
    if (state.routing || !state.user) return;
    const hash = routeHash();
    if (location.hash !== hash) history.pushState(null, "", hash);
  }

  function applyRoute() {
    const route = parseRoute();
    state.routing = true;
    try {
      if (route.symbol) {
        if (state.mainView !== "ticker" || state.activeSymbol !== route.symbol) openTicker(route.symbol);
      } else if (route.comparison && state.comparison.size) {
        if (state.mainView !== "comparison") switchMainView("comparison");
      } else {
        const section = route.section ?? "alltime";
        if (section !== state.personalSection) setPersonalSection(section);
        if (state.mainView !== "personal") switchMainView("personal");
      }
    } finally {
      state.routing = false;
    }
  }

  function switchMainView(view, shouldLoad = true) {
    const comparing = view === "comparison";
    if (comparing !== (state.mainView === "comparison")) {
      resetTickerChart();
      $("ticker-chart-loader").classList.add("hidden");
      state.comparisonLoad = null;
    }
    state.mainView = view;
    $("portfolio-home").classList.toggle("active", view === "personal");
    $("portfolio-home-mobile").classList.toggle("active", view === "personal");
    $("comparison-home").classList.toggle("active", comparing);
    $("comparison-heading").classList.toggle("hidden", !comparing);
    $("comparison-toggles").classList.toggle("hidden", !comparing);
    $("comparison-positions").classList.toggle("hidden", !comparing);
    $("personal-view").classList.toggle("hidden", view !== "personal");
    $("ticker-view").classList.toggle("hidden", view === "personal");
    $("ticker-view").classList.toggle("comparison", comparing);
    if (shouldLoad) {
      if (view === "personal" && state.personalSection !== "positions" && !state.personalData) loadPersonalChart();
      if (view === "ticker") loadTickerView(state.activeSymbol);
      if (comparing) loadComparisonView();
    }
    renderTickersSidebar();
    pushRoute();
  }

  function openTicker(symbol) {
    const cleaned = symbol.trim().toUpperCase();
    if (!cleaned) return;
    state.activeSymbol = cleaned;
    closeMobileSidebar();
    switchMainView("ticker", false);
    loadTickerView(cleaned);
  }

  let overviewLoad = null;
  async function loadOverview(force = false, silent = false) {
    const query = new URLSearchParams();
    if (state.personalBucket) query.set("bucket", state.personalBucket);
    if (state.personalFilter !== "all") query.set("filter", state.personalFilter);
    const key = query.toString();
    if (silent && overviewLoad?.key === key) return;
    const load = { key };
    overviewLoad = load;
    if (force) query.set("refresh", "1");
    const cached = state.overviewCache.get(key);
    if (cached && !silent) applyOverview(cached);
    else if (!silent && state.overview?.key !== key) {
      state.overview = null;
      renderOverviewViews();
    }
    try {
      const data = { ...(await api(`/api/portfolio/overview?${query}`)), key };
      if (!state.user || overviewLoad !== load) return;
      state.overviewCache.set(key, data);
      applyOverview(data, silent);
      if (data.historySyncPending) {
        state.historySyncTimer ??= setTimeout(() => {
          state.historySyncTimer = null;
          if (state.user) refreshAll(true);
        }, 60_000);
      } else {
        clearTimeout(state.historySyncTimer);
        state.historySyncTimer = null;
      }
    } catch (err) {
      if (silent || !state.user || overviewLoad !== load) return;
      renderNoticeLines($("personal-alert"), [err instanceof Error ? err.message : String(err)], "warn");
    } finally {
      if (overviewLoad === load) overviewLoad = null;
    }
  }

  function renderPortfolioHome() {
    const summary = state.overview?.summary;
    if (!state.overview) {
      $("home-worth").innerHTML = skeleton("64px", 13);
      $("home-today").innerHTML = skeleton("90px", 11);
      return;
    }
    $("home-worth").textContent = summary ? formatMoney(summary.netWorth, state.currency, 0) : "";
    $("home-today").textContent = summary && isNumber(summary.dailyPnl)
      ? `${formatSignedMoney(summary.dailyPnl)} · ${formatSignedPct(summary.dailyPct)}`
      : "";
    $("home-today").className = signClass(summary?.dailyPnl);
  }

  function renderOverviewViews() {
    renderPortfolioHome();
    if (state.personalSection === "positions") renderPositions();
    else if (state.personalData) renderPersonalChart();
    renderSubViewTabs();
    renderPortfolioSubView();
    renderTickersSidebar();
  }

  function isChartWarningNote(note) {
    return /^(Using cached |Using saved |Live valuation missing|Cash history has gaps|Currency P\/L excluded)/.test(note) ||
      /[Aa]ffected dates are gaps\.?$/.test(note);
  }

  function renderNoticeLines(el, lines, kind = "warn") {
    const unique = [...new Set(lines.map((line) => String(line || "").trim()).filter(Boolean))];
    el.className = `inline-notice ${kind}${unique.length ? "" : " hidden"}`;
    el.innerHTML = unique.map((line) => `<div>${escapeHtml(line)}</div>`).join("");
  }

  function renderPersonalAlert() {
    const alertEl = $("personal-alert");
    const data = state.overview;
    if (!data) return;
    if (!data.hasIntegrations) {
      renderNoticeLines(
        alertEl,
        ["No broker accounts connected yet. Connect one with /integrations in Telegram, or explore Markets."],
        "warn",
      );
      return;
    }
    const chartWarnings = state.personalSection !== "positions"
      ? (state.personalData?.notes || []).filter(isChartWarningNote)
      : [];
    renderNoticeLines(alertEl, [...(data.errors || []), ...chartWarnings], "warn");
  }

  function applyOverview(data, silent = false) {
    state.overview = data;
    state.currency = data.currency || "USD";
    state.watchlistItems = data.watchlist || [];
    $("unit-currency-btn").textContent = state.currency;

    if (!state.panelTabChosen) {
      const tab = state.watchlistItems.length || !data.holdings?.length ? "watchlist" : "holdings";
      state.panelTab = tab;
      document.querySelectorAll("#sidebar-tabs .seg-btn").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.panelTab === tab);
      });
    }
    if (!state.activeSymbol) {
      state.activeSymbol = defaultTickerSymbol();
      if (state.mainView === "ticker" && state.activeSymbol) loadTickerView(state.activeSymbol);
    }

    const bucketRoot = $("personal-bucket");
    bucketRoot.classList.toggle("hidden", !data.buckets?.length);
    dropdowns.bucket.setOptions([
      { value: "", label: "Default portfolio" },
      ...(data.buckets || []).map((bucket) => ({ value: bucket.name, label: bucket.name })),
    ]);

    renderPersonalAlert();
    renderComparisonSummary();

    renderOverviewViews();
    if (!silent && state.tickerData) renderTickerView();
    if (state.mainView === "comparison" && [...state.comparison.entries()].some(([symbol, entry]) => isPortfolioComparison(symbol, entry))) {
      renderComparisonChart(state.tickerRange);
    }
  }

  function setPersonalSection(section, shouldLoad = true) {
    state.personalSection = section;
    if (state.mainView === "personal") pushRoute();
    document.querySelectorAll("#personal-section-tabs .u-tab").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.section === section);
    });
    const isChart = section !== "positions";
    $("personal-chart-stage").classList.toggle("hidden", !isChart);
    $("personal-heatmap-stage").classList.toggle("hidden", isChart);
    $("personal-unit-group").classList.toggle("hidden", section !== "alltime");
    $("personal-heatmap-footer").classList.toggle("hidden", isChart);
    $("personal-benchmark").classList.toggle("hidden", !isChart);
    $("personal-bench-readout").classList.add("hidden");
    renderSubViewTabs();
    renderPortfolioSubView();
    if (isChart) {
      state.heatmapHandle?.destroy();
      state.heatmapHandle = null;
      state.personalData = null;
      renderPersonalAlert();
      if (shouldLoad) loadPersonalChart();
    } else {
      state.personalChartHandle?.destroy();
      state.personalChartHandle = null;
      renderPersonalAlert();
      renderPositions();
    }
  }

  function setHeroLoading() {
    $("personal-hero-value").innerHTML = skeleton("240px", 46);
    $("personal-hero-delta").innerHTML = skeleton("130px", 16);
    $("personal-hero-delta").className = "hero-delta";
    $("personal-hero-extra").textContent = "";
    $("personal-hero-date").textContent = "";
    $("personal-bench-readout").classList.add("hidden");
    const fxEl = $("personal-hero-fx");
    fxEl.innerHTML = "";
    fxEl.classList.add("hidden");
  }

  function setHero(value, delta, deltaClass, extra = "", date = "") {
    $("personal-hero-value").textContent = value;
    const deltaEl = $("personal-hero-delta");
    deltaEl.textContent = delta;
    deltaEl.className = `hero-delta ${deltaClass}`;
    $("personal-hero-extra").textContent = extra;
    $("personal-hero-date").textContent = date;
    const fxEl = $("personal-hero-fx");
    fxEl.innerHTML = "";
    fxEl.classList.add("hidden");
  }

  const POSITION_PERF_TTL_MS = 5 * 60_000;
  const positionPerfInflight = new Set();

  /** Open lots when they reconcile with the held amount; otherwise null (missing history, splits). */
  function usableLots(holding) {
    const lots = holding.lots || [];
    if (!lots.length || !isNumber(holding.amount) || holding.amount <= 0) return null;
    const total = lots.reduce((sum, lot) => sum + lot.quantity, 0);
    return Math.abs(total - holding.amount) <= 0.01 * holding.amount + 1e-6 ? lots : null;
  }

  function holdingOpenDate(holding) {
    const lots = usableLots(holding);
    if (lots) return lots[0].date;
    return typeof holding.openedAt === "string" && holding.openedAt ? holding.openedAt : null;
  }

  function earliestOpenDate(holdings) {
    let earliest = null;
    let complete = holdings.length > 0;
    for (const holding of holdings) {
      const opened = holdingOpenDate(holding);
      if (!opened) complete = false;
      else if (!earliest || opened < earliest) earliest = opened;
    }
    return { earliest, complete };
  }

  function effectiveRangeStart(holdings, start) {
    const { earliest, complete } = earliestOpenDate(holdings);
    return complete && earliest && earliest > start ? earliest : start;
  }

  function daysBetween(fromIso, toIso) {
    const from = Date.parse(`${fromIso}T00:00:00Z`);
    const to = Date.parse(`${toIso}T00:00:00Z`);
    return Number.isFinite(from) && Number.isFinite(to) ? (to - from) / 86_400_000 : NaN;
  }

  function positionRangeScale(range, holdings, today = new Date().toISOString().slice(0, 10)) {
    if (range === "1d") return 3;
    const since = range === "max"
      ? earliestOpenDate(holdings).earliest
      : effectiveRangeStart(holdings, rangeStartDate(range, today));
    if (!since) return 40;
    const days = Math.max(1, daysBetween(since, today));
    return Math.max(3, 2.1 * Math.sqrt(days));
  }

  /**
   * Return and P&L of a holding over the positions range. Lots bought before the range
   * count from the range's starting price, lots bought inside it from their purchase price.
   */
  function positionRangePerf(holding, range) {
    if (range === "1d") return { pct: holding.dailyPct, pnl: holding.dailyPnl };
    if (range === "max") return { pct: holding.returnPct, pnl: holding.pnl };
    const start = rangeStartDate(range);
    const lots = usableLots(holding);
    const heldBefore = lots ? lots.filter((lot) => lot.date < start) : null;
    if (lots && !heldBefore.length) return { pct: holding.returnPct, pnl: holding.pnl };
    if (!lots) {
      if (holding.openedAt && holding.openedAt >= start) {
        return { pct: holding.returnPct, pnl: holding.pnl };
      }
      if (!holding.openedAt) return { pct: null, pnl: null, missingTrades: true };
    }
    const cached = state.positionPerf.get(`${holdingOpenSymbol(holding)}|${range}`);
    if (!cached || Date.now() - cached.at >= POSITION_PERF_TTL_MS) return { pending: true };
    if (cached.chartPct === null || cached.chartPct <= -100) return { pct: null, pnl: null, missing: true };
    if (cached.chartStart && daysBetween(start, cached.chartStart) > 14) return { pct: null, pnl: null, missing: true };
    const startRatio = 100 / (100 + cached.chartPct);
    if (!lots) return { pct: cached.chartPct, pnl: holding.value * (1 - startRatio) };

    // Order prices may use other units than the report (contract multipliers); scale them to it.
    const priced = lots.filter((lot) => isNumber(lot.price) && lot.price >= 0);
    const pricedQty = priced.reduce((sum, lot) => sum + lot.quantity, 0);
    const lotAverage = pricedQty ? priced.reduce((sum, lot) => sum + lot.quantity * lot.price, 0) / pricedQty : null;
    const scale = lotAverage && isNumber(holding.averagePrice) && holding.averagePrice > 0 ? holding.averagePrice / lotAverage : 1;
    const total = lots.reduce((sum, lot) => sum + lot.quantity, 0);
    let pnl = 0;
    let basis = 0;
    for (const lot of lots) {
      const bought = lot.date >= start && isNumber(lot.price) && lot.price >= 0 && isNumber(holding.currentPrice) && holding.currentPrice > 0;
      const ratio = bought ? (lot.price * scale) / holding.currentPrice : startRatio;
      const share = (lot.quantity / total) * holding.value;
      pnl += share * (1 - ratio);
      basis += share * ratio;
    }
    return { pct: basis ? (pnl / Math.abs(basis)) * 100 : null, pnl };
  }

  function fetchPositionPerf(holdings, range) {
    const queue = holdings.filter((holding) => {
      const key = `${holdingOpenSymbol(holding)}|${range}`;
      return positionRangePerf(holding, range).pending && !positionPerfInflight.has(key);
    });
    const worker = async () => {
      for (let holding = queue.shift(); holding; holding = queue.shift()) {
        const symbol = holdingOpenSymbol(holding);
        const key = `${symbol}|${range}`;
        positionPerfInflight.add(key);
        let pct = null;
        let chartStart = null;
        try {
          let chart = state.tickerCache.get(key);
          if (!chart) {
            chart = (await api(`/api/ticker/${encodeURIComponent(symbol)}/chart?range=${encodeURIComponent(range)}&context=0`)).chart;
            state.tickerCache.set(key, chart);
          }
          pct = isNumber(chart?.stats?.periodChangePct) ? chart.stats.periodChangePct : null;
          chartStart = chart?.bars?.[0]?.date ?? null;
        } catch {
          pct = null;
        }
        positionPerfInflight.delete(key);
        state.positionPerf.set(key, { chartPct: pct, chartStart, at: Date.now() });
        if (state.personalSection === "positions" && state.positionsRange === range) renderPositions();
      }
    };
    for (let index = 0; index < Math.min(4, queue.length); index += 1) worker();
  }

  function renderPositions() {
    const summary = state.overview?.summary;
    const range = state.positionsRange;
    const note = $("positions-range-note");
    if (!state.overview) {
      state.heatmapHandle?.destroy();
      state.heatmapHandle = null;
      setHeroLoading();
      note.textContent = "";
      $("personal-heatmap-empty").classList.add("hidden");
      $("personal-heatmap").innerHTML = `<div class="skeleton skeleton-fill"></div>`;
      return;
    }
    const holdings = (state.overview.holdings || []).filter((holding) => isNumber(holding.value) && holding.value !== 0);
    if (!summary || !holdings.length) {
      state.heatmapHandle?.destroy();
      state.heatmapHandle = null;
      setHero("", "", "");
      note.textContent = "";
      $("personal-heatmap").innerHTML = "";
      $("personal-heatmap-empty").innerHTML = emptyView("No open positions", "Nothing is held in this selection.");
      $("personal-heatmap-empty").classList.remove("hidden");
      return;
    }
    $("personal-heatmap-empty").classList.add("hidden");

    const perfs = holdings.map((holding) => positionRangePerf(holding, range));
    const pending = perfs.some((perf) => perf.pending);
    if (pending) fetchPositionPerf(holdings, range);

    if (range === "1d") {
      setHero(formatSignedMoney(summary.dailyPnl), formatSignedPct(summary.dailyPct), signClass(summary.dailyPnl), "Today");
    } else if (range === "max") {
      setHero(formatSignedMoney(summary.openPnl), formatSignedPct(summary.openPct), signClass(summary.openPnl), "Since purchase");
    } else if (pending) {
      setHeroLoading();
    } else {
      let pnl = 0;
      let basis = 0;
      perfs.forEach((perf, index) => {
        if (!isNumber(perf.pnl)) return;
        pnl += perf.pnl;
        basis += Math.abs(holdings[index].value - perf.pnl);
      });
      const since = effectiveRangeStart(holdings, rangeStartDate(range));
      setHero(formatSignedMoney(pnl), formatSignedPct(basis > 0 ? (pnl / basis) * 100 : null), signClass(pnl), `Since ${formatShortDate(since)}`);
    }
    const missing = perfs.filter((perf) => perf.missing).length;
    const missingTrades = perfs.filter((perf) => perf.missingTrades).length;
    note.textContent = [
      missingTrades ? `${missingTrades} without trade history` : "",
      missing ? `${missing} without price history` : "",
    ].filter(Boolean).join(" · ");

    const items = holdings.map((holding, index) => {
      const perf = perfs[index];
      return {
        key: String(index),
        weight: Math.abs(holding.value),
        pct: isNumber(perf.pct) ? perf.pct : null,
        pending: Boolean(perf.pending),
        title: holdingTitle(holding),
        subtitle: joinParts(formatCompactMoney(holding.value), isNumber(perf.pnl) ? formatSignedMoney(perf.pnl) : null),
        tooltip: `${holdingTitle(holding)} · ${formatMoney(holding.value)} · ${range.toUpperCase()} ${formatSignedPct(perf.pct)}`,
      };
    });
    const config = {
      items,
      scale: positionRangeScale(range, holdings),
      formatPct: formatSignedPct,
      onSelect: (key) => openTicker(holdingOpenSymbol(holdings[Number(key)])),
    };
    if (state.heatmapHandle) state.heatmapHandle.update(config);
    else state.heatmapHandle = window.EyriCharts.renderHeatmap($("personal-heatmap"), config);
  }

  function availableSubViews() {
    const hasRsu = Boolean(state.overview?.rsu?.vestings?.length);
    return SECTION_SUBVIEWS[state.personalSection].filter((view) => view.key !== "rsu" || hasRsu);
  }

  const TABLE_UNIT_VIEWS = new Set(["holdings", "rsu"]);

  function renderSubViewTabs() {
    const views = availableSubViews();
    const head = $("portfolio-subview-tabs");
    if (!views.some((view) => view.key === state.subViews[state.personalSection])) {
      state.subViews[state.personalSection] = views[0].key;
    }
    const current = state.subViews[state.personalSection];
    const showTabs = views.length > 1;
    const showUnit = TABLE_UNIT_VIEWS.has(current);
    head.classList.toggle("hidden", !showTabs && !showUnit);
    if (!showTabs && !showUnit) {
      head.innerHTML = "";
      return;
    }
    const tabsHtml = showTabs
      ? `<div class="underline-tabs">${views.map((view) =>
        `<button class="u-tab ${view.key === current ? "active" : ""}" data-subview="${view.key}">${escapeHtml(view.label)}</button>`
      ).join("")}</div>`
      : "";
    const unitHtml = showUnit
      ? `<div class="seg ledger-unit" role="group" aria-label="P&amp;L display unit">
          <button type="button" class="seg-btn ${state.tableUnit === "value" ? "active" : ""}" data-table-unit="value">${escapeHtml(state.currency)}</button>
          <button type="button" class="seg-btn ${state.tableUnit === "pct" ? "active" : ""}" data-table-unit="pct">%</button>
        </div>`
      : "";
    head.innerHTML = `${tabsHtml}${unitHtml}`;
    head.querySelectorAll("[data-subview]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.subViews[state.personalSection] = btn.dataset.subview;
        renderSubViewTabs();
        renderPortfolioSubView();
      });
    });
    head.querySelectorAll("[data-table-unit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (state.tableUnit === btn.dataset.tableUnit) return;
        state.tableUnit = btn.dataset.tableUnit;
        renderSubViewTabs();
        renderPortfolioSubView();
      });
    });
  }

  function parsePeriodMonths(period) {
    if (!period || typeof period !== "string") return null;
    let total = 0;
    let matched = false;
    for (const [, value, unit] of period.matchAll(/(\d+(?:\.\d+)?)\s*(year|month|day)s?\b/gi)) {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) continue;
      matched = true;
      const normalized = unit.toLowerCase();
      if (normalized === "year") total += parsed * 12;
      else if (normalized === "month") total += parsed;
      else if (normalized === "day") total += parsed / 30;
    }
    return matched ? total : null;
  }

  function compareSortValues(first, second, dir, type) {
    const firstEmpty = first == null || (type === "string" ? first === "" : !Number.isFinite(first));
    const secondEmpty = second == null || (type === "string" ? second === "" : !Number.isFinite(second));
    if (firstEmpty && secondEmpty) return 0;
    if (firstEmpty) return 1;
    if (secondEmpty) return -1;
    const diff = type === "string"
      ? String(first).localeCompare(String(second), undefined, { sensitivity: "base" })
      : first - second;
    return dir === "desc" ? -diff : diff;
  }

  function sortTableRows(rows, sortState, columns) {
    const column = columns.find((col) => col.key === sortState.key) || columns[0];
    const type = column.type || "number";
    const tieType = column.tieType || type;
    return [...rows].sort((first, second) => {
      const primary = compareSortValues(column.value(first), column.value(second), sortState.dir, type);
      if (primary !== 0) return primary;
      if (column.tie) {
        const secondary = compareSortValues(column.tie(first), column.tie(second), sortState.dir, tieType);
        if (secondary !== 0) return secondary;
      }
      return compareSortValues(first.ticker, second.ticker, "asc", "string");
    });
  }

  function toggleTableSort(tableKey, colKey, columns) {
    const current = state.tableSorts[tableKey];
    const column = columns.find((col) => col.key === colKey);
    if (!column) return;
    if (current.key === colKey) {
      current.dir = current.dir === "desc" ? "asc" : "desc";
    } else {
      current.key = colKey;
      current.dir = column.defaultDir || "desc";
    }
  }

  function renderSortableHead(tableKey, columns, sortState) {
    return `<thead><tr>${columns.map((col) => {
      const active = sortState.key === col.key;
      const ariaSort = active ? (sortState.dir === "desc" ? "descending" : "ascending") : "none";
      const classes = [
        "sortable",
        col.num ? "num" : "",
        col.hideSm ? "hide-sm" : "",
        active ? "sorted" : "",
      ].filter(Boolean).join(" ");
      const label = escapeHtml(col.label);
      const inner = col.num
        ? `${active ? SORT_ARROW : ""}<span>${label}</span>`
        : `<span>${label}</span>${active ? SORT_ARROW : ""}`;
      return `<th class="${classes}" aria-sort="${ariaSort}"><button type="button" class="sort-btn" data-sort-table="${tableKey}" data-sort-col="${col.key}">${inner}</button></th>`;
    }).join("")}</tr></thead>`;
  }

  function renderDeltaCell(money, pct, bold = false) {
    const pctPrimary = state.tableUnit === "pct";
    const primaryVal = pctPrimary ? pct : money;
    const primaryText = pctPrimary ? formatSignedPct(pct) : formatSignedMoney(money);
    const subText = pctPrimary ? formatSignedMoney(money) : formatSignedPct(pct);
    const top = bold ? `<strong>${primaryText}</strong>` : primaryText;
    return `<td class="num ${signClass(primaryVal)}">${top}<span class="cell-sub">${subText}</span></td>`;
  }

  const HOLDINGS_COLUMNS = [
    { key: "ticker", label: "Ticker", type: "string", defaultDir: "asc", value: (h) => holdingTitle(h), tie: (h) => h.displayTicker || h.ticker, tieType: "string" },
    { key: "amount", label: "Shares", num: true, hideSm: true, value: (h) => h.amount },
    { key: "averagePrice", label: "Avg cost", num: true, hideSm: true, value: (h) => h.averagePrice },
    { key: "currentPrice", label: "Price", num: true, value: (h) => h.currentPrice },
    { key: "value", label: "Value", num: true, value: (h) => h.value },
    { key: "weightPct", label: "Weight", num: true, hideSm: true, value: (h) => h.weightPct },
    {
      key: "dailyPnl",
      label: "Today",
      num: true,
      value: (h) => (state.tableUnit === "pct" ? h.dailyPct : h.dailyPnl),
      tie: (h) => (state.tableUnit === "pct" ? h.dailyPnl : h.dailyPct),
    },
    {
      key: "pnl",
      label: "Total P&L",
      num: true,
      value: (h) => (state.tableUnit === "pct" ? h.returnPct : h.pnl),
      tie: (h) => (state.tableUnit === "pct" ? h.pnl : h.returnPct),
    },
    { key: "held", label: "Held", num: true, hideSm: true, value: (h) => parsePeriodMonths(h.period), tie: (h) => (h.openedAt ? -Date.parse(h.openedAt) : null) },
  ];

  const SOLD_COLUMNS = [
    { key: "ticker", label: "Ticker", type: "string", defaultDir: "asc", value: (p) => p.ticker },
    { key: "pnl", label: "Realized P&L", num: true, value: (p) => p.pnl },
    { key: "returnPct", label: "Return", num: true, value: (p) => p.returnPct },
    { key: "held", label: "Held", num: true, hideSm: true, value: (p) => parsePeriodMonths(p.period) },
  ];

  const HISTORY_COLUMNS = [
    { key: "date", label: "Date", type: "string", defaultDir: "desc", value: (p) => p.date },
    { key: "ticker", label: "Ticker", type: "string", defaultDir: "asc", value: (p) => p.ticker },
    { key: "amount", label: "Shares", num: true, hideSm: true, value: (p) => p.amount },
    { key: "price", label: "Price", num: true, hideSm: true, value: (p) => p.price },
    { key: "spent", label: "Spent", num: true, value: (p) => p.spent },
  ];

  const RSU_COLUMNS = [
    { key: "date", label: "Vests", type: "string", defaultDir: "asc", value: (r) => r.date },
    { key: "ticker", label: "Ticker", type: "string", defaultDir: "asc", value: (r) => r.ticker },
    { key: "amount", label: "Units", num: true, value: (r) => r.amount },
    { key: "value", label: "Value", num: true, value: (r) => r.value },
    {
      key: "pnl",
      label: "Gain since grant",
      num: true,
      value: (r) => (state.tableUnit === "pct" ? r.returnPct : r.pnl),
      tie: (r) => (state.tableUnit === "pct" ? r.pnl : r.returnPct),
    },
  ];

  const PORTFOLIO_TABLE_COLUMNS = {
    holdings: HOLDINGS_COLUMNS,
    sold: SOLD_COLUMNS,
    history: HISTORY_COLUMNS,
    rsu: RSU_COLUMNS,
  };

  function renderPortfolioSubView() {
    const body = $("portfolio-subview-body");
    const data = state.overview;
    if (!data) {
      body.innerHTML = skeletonRows();
      return;
    }
    if (!data.hasIntegrations) {
      body.innerHTML = emptyView("No broker connected", "Connect an account with /integrations in Telegram.");
      return;
    }
    const view = state.subViews[state.personalSection];

    if (data.importingOrders && (view === "sold" || view === "history")) {
      body.innerHTML = emptyView("Importing Trading 212 orders", "Your trades will appear here after the first sync.");
      return;
    }
    if (view === "holdings") {
      const rows = sortTableRows(data.holdings || [], state.tableSorts.holdings, HOLDINGS_COLUMNS);
      if (!rows.length) {
        body.innerHTML = emptyView("No open positions", "Nothing is held in this selection.");
        return;
      }
      body.innerHTML = `
        <div class="table-wrap">
          <table class="data-table">
            ${renderSortableHead("holdings", HOLDINGS_COLUMNS, state.tableSorts.holdings)}
            <tbody>
              ${rows.map((holding) => {
                const title = holdingTitle(holding);
                const sub = joinParts(holding.label ? holding.displayTicker : null, formatShortExpiry(holding.optionMeta?.expiry));
                return `
                <tr class="clickable" data-open-ticker="${escapeHtml(holdingOpenSymbol(holding))}">
                  <td class="col-ticker">
                    <strong class="cell-title" title="${escapeHtml(title)}">${escapeHtml(title)}</strong>
                    ${sub ? `<span class="cell-sub" title="${escapeHtml(sub)}">${escapeHtml(sub)}</span>` : ""}
                  </td>
                  <td class="num hide-sm">${isNumber(holding.amount) ? holding.amount.toLocaleString("en-US", { maximumFractionDigits: 4 }) : "—"}</td>
                  <td class="num hide-sm">${formatMoney(holding.averagePrice)}</td>
                  <td class="num">${formatMoney(holding.currentPrice)}</td>
                  <td class="num"><strong>${formatMoney(holding.value)}</strong></td>
                  <td class="num hide-sm">
                    ${isNumber(holding.weightPct) ? `<span class="weight"><span class="weight-bar"><span style="width:${Math.min(100, holding.weightPct).toFixed(1)}%"></span></span><span class="weight-pct">${holding.weightPct.toFixed(1)}%</span></span>` : "—"}
                  </td>
                  ${renderDeltaCell(holding.dailyPnl, holding.dailyPct, false)}
                  ${renderDeltaCell(holding.pnl, holding.returnPct, true)}
                  <td class="num hide-sm" style="color:var(--text-3)">${escapeHtml(holding.period || "—")}</td>
                </tr>`;
              }).join("")}
            </tbody>
          </table>
        </div>`;
    } else if (view === "allocation") {
      const alloc = data.allocation || [];
      if (!alloc.length) {
        body.innerHTML = emptyView("No allocation yet", "Allocation appears once you hold positions here.");
        return;
      }
      const total = alloc.reduce((sum, entry) => sum + entry.value, 0);
      const radius = 84;
      const circumference = 2 * Math.PI * radius;
      let offset = 0;
      const slices = alloc.map((entry, idx) => {
        const length = (entry.weightPct / 100) * circumference;
        const color = ALLOC_PALETTE[idx % ALLOC_PALETTE.length];
        const segment = `<circle cx="110" cy="110" r="${radius}" fill="none" stroke="${color}" stroke-width="24" stroke-dasharray="${length.toFixed(2)} ${(circumference - length).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 110 110)" />`;
        offset += length;
        return segment;
      }).join("");
      body.innerHTML = `
        <div class="alloc-grid">
          <div class="alloc-donut-wrap">
            <svg width="220" height="220" viewBox="0 0 220 220">${slices}</svg>
            <div class="alloc-center">
              <strong>${formatCompactMoney(total)}</strong>
              <span>${alloc.length} positions</span>
            </div>
          </div>
          <div class="alloc-list">
            ${alloc.map((entry, idx) => {
              const color = ALLOC_PALETTE[idx % ALLOC_PALETTE.length];
              const match = (data.holdings || []).find((holding) => holding.ticker === entry.ticker);
              return `
                <div class="alloc-row" data-open-ticker="${escapeHtml(match ? holdingOpenSymbol(match) : entry.ticker)}">
                  <span class="alloc-swatch" style="background:${color}"></span>
                  <strong>${escapeHtml(match ? holdingTitle(match) : entry.ticker)}</strong>
                  <div class="range-bar-track"><div class="range-bar-fill" style="width:${Math.min(100, entry.weightPct).toFixed(1)}%;background:${color}"></div></div>
                  <span class="num">${entry.weightPct.toFixed(1)}%</span>
                  <span class="num alloc-value">${formatCompactMoney(entry.value)}</span>
                  <span class="num ${signClass(entry.pnl)}">${formatSignedPct(entry.returnPct)}</span>
                </div>`;
            }).join("")}
          </div>
        </div>`;
    } else if (view === "sold") {
      const sold = sortTableRows(data.sold || [], state.tableSorts.sold, SOLD_COLUMNS);
      if (!sold.length) {
        body.innerHTML = emptyView("Nothing sold yet", "Closed positions and their realized P&L appear here.");
        return;
      }
      body.innerHTML = `
        <div class="table-wrap">
          <table class="data-table">
            ${renderSortableHead("sold", SOLD_COLUMNS, state.tableSorts.sold)}
            <tbody>
              ${sold.map((position) => `
                <tr class="clickable" data-open-ticker="${escapeHtml(position.ticker)}">
                  <td class="col-ticker"><strong class="cell-title" title="${escapeHtml(position.ticker)}">${escapeHtml(position.ticker)}</strong></td>
                  <td class="num ${signClass(position.pnl)}"><strong>${formatSignedMoney(position.pnl)}</strong></td>
                  <td class="num ${signClass(position.returnPct)}">${formatSignedPct(position.returnPct)}</td>
                  <td class="num hide-sm" style="color:var(--text-3)">${escapeHtml(position.period || "—")}</td>
                </tr>`).join("")}
            </tbody>
          </table>
        </div>`;
    } else if (view === "history") {
      const years = [...(data.history || [])].sort((first, second) => second.year - first.year);
      if (!years.length) {
        body.innerHTML = emptyView("No purchases yet", "Your buys appear here by year.");
        return;
      }
      body.innerHTML = years.map((year) => `
        <div class="history-year">
          <div class="history-year-head">
            <span>${year.year}</span>
            <span class="num">${formatMoney(year.spent)}</span>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              ${renderSortableHead("history", HISTORY_COLUMNS, state.tableSorts.history)}
              <tbody>
                ${sortTableRows(year.purchases, state.tableSorts.history, HISTORY_COLUMNS).map((purchase) => `
                  <tr class="clickable" data-open-ticker="${escapeHtml(purchase.ticker)}">
                    <td style="color:var(--text-2)">${escapeHtml(purchase.date)}</td>
                    <td class="col-ticker"><strong class="cell-title" title="${escapeHtml(purchase.ticker)}">${escapeHtml(purchase.ticker)}</strong></td>
                    <td class="num hide-sm">${purchase.amount.toLocaleString("en-US", { maximumFractionDigits: 4 })}</td>
                    <td class="num hide-sm">${formatMoney(purchase.price)}</td>
                    <td class="num">${formatMoney(purchase.spent)}</td>
                  </tr>`).join("")}
              </tbody>
            </table>
          </div>
        </div>`).join("");
    } else if (view === "rsu") {
      const rawRows = (data.rsu?.vestings || []).flatMap((vesting) =>
        (vesting.positions || []).map((position) => ({ ...position, date: vesting.date, timeLeft: vesting.timeLeft }))
      );
      const rows = sortTableRows(rawRows, state.tableSorts.rsu, RSU_COLUMNS);
      const total = data.rsu?.total;
      body.innerHTML = `
        <div class="table-wrap">
          <table class="data-table">
            ${renderSortableHead("rsu", RSU_COLUMNS, state.tableSorts.rsu)}
            <tbody>
              ${rows.map((row) => `
                <tr class="clickable" data-open-ticker="${escapeHtml(row.ticker)}">
                  <td>${escapeHtml(row.date)}<span class="cell-sub">in ${escapeHtml(row.timeLeft)}</span></td>
                  <td class="col-ticker"><strong class="cell-title" title="${escapeHtml(row.ticker)}">${escapeHtml(row.ticker)}</strong></td>
                  <td class="num">${isNumber(row.amount) ? row.amount.toLocaleString("en-US") : "—"}</td>
                  <td class="num"><strong>${formatMoney(row.value)}</strong></td>
                  ${renderDeltaCell(row.pnl, row.returnPct, false)}
                </tr>`).join("")}
            </tbody>
            ${total ? `
            <tfoot>
              <tr>
                <td><strong>Total</strong><span class="cell-sub">over ${escapeHtml(total.period ?? "")}</span></td>
                <td></td>
                <td class="num">${rows.reduce((sum, row) => sum + (row.amount ?? 0), 0).toLocaleString("en-US")}</td>
                <td class="num"><strong>${formatMoney(total.value)}</strong></td>
                ${renderDeltaCell(total.pnl, total.returnPct, false)}
              </tr>
            </tfoot>` : ""}
          </table>
        </div>`;
    }

    body.querySelectorAll("[data-sort-table]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const { sortTable, sortCol } = btn.dataset;
        const columns = PORTFOLIO_TABLE_COLUMNS[sortTable];
        if (!columns) return;
        const preserveFocus = document.activeElement === btn;
        toggleTableSort(sortTable, sortCol, columns);
        renderPortfolioSubView();
        if (preserveFocus) {
          body.querySelector(`[data-sort-table="${sortTable}"][data-sort-col="${sortCol}"]`)?.focus();
        }
      });
    });

    body.querySelectorAll("[data-open-ticker]").forEach((el) => {
      el.addEventListener("click", () => openTicker(el.dataset.openTicker));
    });
  }

  let chartRevalidateTimer = null;
  let personalChartLoad = null;
  function personalChartKey() {
    const query = new URLSearchParams({ kind: state.personalSection, benchmark: state.personalBenchmark });
    if (state.personalFilter !== "all") query.set("filter", state.personalFilter);
    if (state.personalBucket) query.set("bucket", state.personalBucket);
    return query.toString();
  }

  function showPersonalChartLoading() {
    state.personalChartHandle?.destroy();
    state.personalChartHandle = null;
    clearCanvas("personal-chart-canvas");
    $("personal-chart-tooltip").classList.add("hidden");
    $("personal-chart-empty").classList.add("hidden");
    $("personal-chart-notes").classList.add("hidden");
    $("personal-chart-loader").classList.remove("hidden");
    setHeroLoading();
  }

  function personalSeriesScope(key) {
    const params = new URLSearchParams(key);
    params.delete("benchmark");
    return params.toString();
  }

  function isDegradedPersonalChart(data) {
    return (data?.notes || []).some((note) =>
      /^(?:Currency P\/L excluded:|Live valuation missing;)/.test(note)
    );
  }

  function cachePersonalChart(key, data) {
    if (isDegradedPersonalChart(data)) return;
    const scope = personalSeriesScope(key);
    for (const [otherKey, other] of state.personalCache) {
      if (otherKey === key || personalSeriesScope(otherKey) !== scope) continue;
      if (other.updatedAt !== data.updatedAt) state.personalCache.delete(otherKey);
    }
    state.personalCache.set(key, data);
  }

  async function loadPersonalChart(force = false, silent = false) {
    if (state.personalSection === "positions") return;
    const key = personalChartKey();
    if (silent && personalChartLoad?.key === key) return;
    const load = { key };
    personalChartLoad = load;
    clearTimeout(chartRevalidateTimer);
    const cached = state.personalCache.get(key);
    if (cached && !silent) {
      state.personalData = cached;
      renderPersonalChart();
    } else if (!cached && !silent) {
      state.personalData = null;
      showPersonalChartLoading();
    }
    const query = new URLSearchParams(key);
    if (force) query.set("refresh", "1");

    try {
      const data = await api(`/api/portfolio/chart?${query}`);
      if (!state.user || personalChartLoad !== load) return;
      cachePersonalChart(key, data);
      if (personalChartKey() !== key) return;
      state.personalData = data;
      renderPersonalChart();
      if (data.refreshing && state.mainView === "personal") {
        chartRevalidateTimer = setTimeout(() => {
          if (canRefresh() && state.mainView === "personal") loadPersonalChart(false, true);
        }, 5_000);
      }
    } catch (err) {
      if (!state.user || personalChartLoad !== load || personalChartKey() !== key || state.personalCache.has(key)) return;
      state.personalChartHandle?.destroy();
      state.personalChartHandle = null;
      clearCanvas("personal-chart-canvas");
      setHero("", "", "");
      $("personal-chart-empty").innerHTML = emptyView("Chart unavailable", err instanceof Error ? err.message : String(err));
      $("personal-chart-empty").classList.remove("hidden");
    } finally {
      if (personalChartLoad === load) {
        personalChartLoad = null;
        if (personalChartKey() === key) $("personal-chart-loader").classList.add("hidden");
      }
    }
  }

  function filterPersonalPointsByRange(points, range) {
    if (!points.length || range === "max") return points;
    const cutoffStr = rangeStartDate(range, points[points.length - 1].date);
    const sliced = points.filter((point) => point.date >= cutoffStr);
    return sliced.length >= 2 ? sliced : points;
  }

  /** First day of a range ending on `endDate` (YYYY-MM-DD); daily points include weekends. */
  function rangeStartDate(range, endDate = new Date().toISOString().slice(0, 10)) {
    const cutoff = new Date(`${endDate}T00:00:00Z`);
    if (range === "1d") cutoff.setUTCDate(cutoff.getUTCDate() - 1);
    else if (range === "5d") cutoff.setUTCDate(cutoff.getUTCDate() - 7);
    else if (range === "1m") cutoff.setUTCMonth(cutoff.getUTCMonth() - 1);
    else if (range === "3m") cutoff.setUTCMonth(cutoff.getUTCMonth() - 3);
    else if (range === "6m") cutoff.setUTCMonth(cutoff.getUTCMonth() - 6);
    else if (range === "ytd") cutoff.setUTCMonth(0, 1);
    else if (/^\d+y$/.test(range)) cutoff.setUTCFullYear(cutoff.getUTCFullYear() - Number(range.slice(0, -1)));
    else return "0000-00-00";
    return cutoff.toISOString().slice(0, 10);
  }

  /**
   * Re-expresses P&L points relative to the window start: value, currency P&L and the
   * benchmark become changes since then, and returns use the capital at work
   * (start worth plus later contributions) as the base.
   */
  function rebasePersonalPoints(points) {
    const base = points.find((point) => isNumber(point.value)) ?? points[0];
    const diff = (value, from) => isNumber(value) && isNumber(from) ? value - from : null;
    const baseTotal = isNumber(base.value) ? base.value + (isNumber(base.fx) ? base.fx : 0) : null;
    return points.map((point) => {
      const basis = isNumber(point.capital) && baseTotal !== null ? point.capital + baseTotal : null;
      const pct = (change) => change !== null && basis !== null && basis > 0 ? (change / basis) * 100 : null;
      const value = diff(point.value, base.value);
      const benchmarkValue = diff(point.benchmarkValue, base.benchmarkValue);
      return {
        ...point,
        value,
        returnPct: pct(value),
        fx: diff(point.fx, base.fx ?? 0),
        benchmarkValue,
        benchmarkReturnPct: pct(benchmarkValue),
        basis,
      };
    });
  }

  function currencyTotalSummary(point) {
    if (!isNumber(point.fx) || !isNumber(point.value) || Math.abs(point.fx) < 0.005) return null;
    const total = point.value + point.fx;
    const basis = isNumber(point.basis) ? point.basis : point.capital;
    const pct = (value) => isNumber(basis) && basis > 0 ? (value / basis) * 100 : null;
    return { fx: point.fx, fxPct: pct(point.fx), total, totalPct: pct(total) };
  }

  function currencyTotalHtml(point, currency, mode) {
    const summary = currencyTotalSummary(point);
    if (!summary) return "";
    const moneyText = (value) => escapeHtml(formatSignedMoney(value, currency));
    const pctText = (value) => escapeHtml(formatSignedPct(value));
    const fxText = mode === "pct" && summary.fxPct !== null
      ? `${pctText(summary.fxPct)} (${moneyText(summary.fx)})`
      : moneyText(summary.fx);
    const totalText = mode === "pct" && summary.totalPct !== null
      ? `${pctText(summary.totalPct)} (${moneyText(summary.total)})`
      : `${moneyText(summary.total)}${summary.totalPct === null ? "" : ` (${pctText(summary.totalPct)})`}`;
    return `<span>Currency <strong class="${signClass(summary.fx)}">${fxText}</strong></span>` +
      `<span class="hero-sep" aria-hidden="true">·</span>` +
      `<span>Total <strong class="${signClass(summary.total)}">${totalText}</strong></span>`;
  }

  function renderPersonalChart() {
    const data = state.personalData;
    const worth = state.personalSection === "worth";

    const pctBtn = document.querySelector('#personal-unit-group [data-unit="pct"]');
    pctBtn.disabled = worth || !data?.points?.some((point) => point.returnPct !== null);
    if (pctBtn.disabled && state.personalUnit === "pct") {
      state.personalUnit = "value";
      for (const btn of document.querySelectorAll("#personal-unit-group .seg-btn")) {
        btn.classList.toggle("active", btn.dataset.unit === "value");
      }
    }

    if (!data) return;
    if (!data.points?.length) {
      state.personalChartHandle?.destroy();
      state.personalChartHandle = null;
      clearCanvas("personal-chart-canvas");
      $("personal-chart-loader").classList.add("hidden");
      $("personal-chart-empty").innerHTML = emptyView(
        data.historySyncPending ? "Syncing Trading 212 history" : worth ? "No net worth history yet" : "No history yet",
        data.notes?.[0] ?? "This selection has no purchases to chart.",
      );
      $("personal-chart-empty").classList.remove("hidden");
      setHero("", "", "");
      return;
    }
    $("personal-chart-empty").classList.add("hidden");

    const windowed = filterPersonalPointsByRange(data.points, state.personalRange);
    const points = worth || state.personalRange === "max" ? windowed : rebasePersonalPoints(windowed);
    const mode = worth ? "value" : state.personalUnit;
    const last = points[points.length - 1];
    const first = points[0];
    const summary = state.overview?.summary;
    const money = (value) => worth ? formatMoney(value, data.currency) : formatSignedMoney(value, data.currency);

    const dateRange = `${first.date} – ${last.date}${data.refreshing ? " · updating…" : ""}`;
    if (worth) {
      const diff = isNumber(last.value) && isNumber(first.value) ? last.value - first.value : null;
      const diffPct = diff !== null && first.value ? (diff / first.value) * 100 : null;
      setHero(
        formatMoney(last.value, data.currency),
        `${formatSignedMoney(diff, data.currency)} (${formatSignedPct(diffPct)})`,
        signClass(diff),
        "",
        dateRange,
      );
    } else {
      const contributed = state.personalRange === "max" && isNumber(summary?.contributedCapital)
        ? `on ${formatCompactMoney(summary.contributedCapital, data.currency)} invested`
        : "";
      if (mode === "pct") setHero(formatSignedPct(last.returnPct), formatSignedMoney(last.value, data.currency), signClass(last.value), contributed, dateRange);
      else setHero(formatSignedMoney(last.value, data.currency), formatSignedPct(last.returnPct), signClass(last.value), contributed, dateRange);
      const fxHtml = currencyTotalHtml(last, data.currency, mode);
      const fxEl = $("personal-hero-fx");
      fxEl.innerHTML = fxHtml;
      fxEl.classList.toggle("hidden", !fxHtml);
    }

    const benchEl = $("personal-bench-readout");
    const benchValue = mode === "pct" ? last.benchmarkReturnPct : last.benchmarkValue;
    benchEl.classList.toggle("hidden", !(data.hasBenchmark && isNumber(benchValue)));
    if (data.hasBenchmark && isNumber(benchValue)) {
      const actualValue = mode === "pct" ? last.returnPct : last.value;
      const benchDiff = isNumber(actualValue) ? actualValue - benchValue : null;
      const benchFormatted = mode === "pct" ? formatSignedPct(benchValue) : money(benchValue);
      const diffFormatted = benchDiff === null
        ? ""
        : mode === "pct"
        ? formatSignedPct(benchDiff)
        : formatSignedMoney(benchDiff, data.currency);
      benchEl.innerHTML = `${escapeHtml(`${data.benchmarkLabel || "Benchmark"} ${benchFormatted}`)}` +
        (diffFormatted ? ` <span class="hero-bench-diff ${signClass(benchDiff)}">(${escapeHtml(diffFormatted)})</span>` : "");
    }

    renderPersonalAlert();
    const notesEl = $("personal-chart-notes");
    const subtleNotes = (data.notes || []).filter((note) => !isChartWarningNote(note));
    notesEl.textContent = subtleNotes.join(" · ");
    notesEl.classList.toggle("hidden", !subtleNotes.length);

    const tooltip = $("personal-chart-tooltip");
    const config = {
      points,
      mode,
      kind: worth ? "worth" : "alltime",
      purchaseDates: data.purchaseDates || [],
      saleDates: data.saleDates || [],
      showKeyPoints: state.personalShowKp,
      showBuys: state.personalShowBuys,
      showSells: state.personalShowSells,
      formatY: (value) => mode === "pct" ? `${value >= 0 ? "+" : ""}${value.toFixed(1)}%` : formatCompactMoney(value, data.currency),
      onHover: (info) => {
        if (!info) {
          tooltip.classList.add("hidden");
          return;
        }
        const point = info.point;
        const tradeBadges = [
          info.isBuyDate ? '<span style="color:var(--amber)">Buy day</span>' : "",
          info.isSellDate ? '<span style="color:var(--text)">Sell day</span>' : "",
        ].filter(Boolean).join(" · ");
        const rows = [
          `<div class="tt-date"><span>${escapeHtml(point.date)}</span>${tradeBadges ? `<span>${tradeBadges}</span>` : ""}</div>`,
          `<div class="tt-row"><span>${worth ? "Net worth" : "P&amp;L"}</span><strong class="${worth ? "" : signClass(point.value)}">${money(point.value)}</strong></div>`,
        ];
        if (!worth && point.returnPct !== null) {
          rows.push(`<div class="tt-row"><span>Return</span><strong class="${signClass(point.returnPct)}">${formatSignedPct(point.returnPct)}</strong></div>`);
        }
        if (data.hasBenchmark && (point.benchmarkValue !== null || point.benchmarkReturnPct !== null)) {
          const benchValue = mode === "pct" ? point.benchmarkReturnPct : point.benchmarkValue;
          const actualValue = mode === "pct" ? point.returnPct : point.value;
          const benchText = mode === "pct" ? formatSignedPct(benchValue) : money(benchValue);
          rows.push(`<div class="tt-row"><span>${escapeHtml(data.benchmarkLabel || "Benchmark")}</span><strong style="color:var(--accent)">${benchText}</strong></div>`);
          if (isNumber(actualValue) && isNumber(benchValue)) {
            const diffValue = actualValue - benchValue;
            const diffText = mode === "pct" ? formatSignedPct(diffValue) : formatSignedMoney(diffValue, data.currency);
            rows.push(`<div class="tt-row"><span>Difference</span><strong class="${signClass(diffValue)}">${diffText}</strong></div>`);
          }
        }
        const fxSummary = worth ? null : currencyTotalSummary(point);
        if (fxSummary) {
          const fxText = mode === "pct" && fxSummary.fxPct !== null
            ? formatSignedPct(fxSummary.fxPct)
            : formatSignedMoney(fxSummary.fx, data.currency);
          const totalText = mode === "pct" && fxSummary.totalPct !== null
            ? `${formatSignedPct(fxSummary.totalPct)} (${formatSignedMoney(fxSummary.total, data.currency)})`
            : `${formatSignedMoney(fxSummary.total, data.currency)}${fxSummary.totalPct === null ? "" : ` (${formatSignedPct(fxSummary.totalPct)})`}`;
          rows.push(`<div class="tt-sep"></div>`);
          rows.push(`<div class="tt-row"><span>Currency</span><strong class="${signClass(fxSummary.fx)}">${fxText}</strong></div>`);
          rows.push(`<div class="tt-row"><span>Total</span><strong class="${signClass(fxSummary.total)}">${totalText}</strong></div>`);
        }
        tooltip.innerHTML = rows.join("");
        tooltip.classList.remove("hidden");
        positionTooltip(tooltip, info);
      },
    };
    if (state.personalChartHandle) state.personalChartHandle.update(config);
    else state.personalChartHandle = window.EyriCharts.createPersonalChart($("personal-chart-canvas"), config);
  }

  function positionTooltip(tooltip, info) {
    const left = info.x > info.width * 0.55 ? info.x - tooltip.offsetWidth - 16 : info.x + 16;
    const top = Math.max(10, Math.min(info.height - tooltip.offsetHeight - 10, info.y - 24));
    tooltip.style.left = `${Math.max(4, Math.min(info.width - tooltip.offsetWidth - 4, left))}px`;
    tooltip.style.top = `${top}px`;
  }

  function snapshotSymbols() {
    const holdingSymbols = (state.overview?.holdings || []).flatMap((holding) =>
      holding.assetType === "stock" || /^(CONID|VONTOBEL|MORGAN_STANLEY):/.test(holding.chartSymbol ?? "")
        ? [holdingOpenSymbol(holding)]
        : holding.optionMeta
        ? [holding.optionMeta.underlying]
        : []
    );
    return [...new Set([...watchedSymbols(), ...holdingSymbols].filter(Boolean).map((symbol) => symbol.toUpperCase()))];
  }

  let snapshotsRefreshing = false;
  async function refreshSnapshots() {
    if (!state.user || snapshotsRefreshing) return;
    const user = state.user;
    const symbols = snapshotSymbols();
    if (!symbols.length) {
      renderTickersSidebar();
      return;
    }
    let offset = 0;
    const loadBatches = async () => {
      while (offset < symbols.length && state.user === user) {
        const batch = symbols.slice(offset, offset + 3);
        offset += batch.length;
        const data = await api(`/api/tickers/snapshots?symbols=${encodeURIComponent(batch.join(","))}`).catch(() => null);
        if (!data || state.user !== user) continue;
        for (const snap of data.snapshots || []) state.snapshots.set(snap.symbol.toUpperCase(), snap);
        renderTickersSidebar();
      }
    };
    snapshotsRefreshing = true;
    try {
      await Promise.all([loadBatches(), loadBatches(), loadBatches()]);
    } finally {
      snapshotsRefreshing = false;
    }
  }

  const normalizeSearch = (text) => String(text ?? "").toUpperCase().replaceAll("$", "");

  function searchWords(...texts) {
    const words = new Set();
    for (const text of texts.flat()) {
      const normalized = normalizeSearch(text).trim();
      if (!normalized) continue;
      words.add(normalized);
      for (const word of normalized.split(/[\s·.,()\-_:/']+/)) if (word) words.add(word);
    }
    return [...words];
  }

  function optionWords(optionMeta) {
    if (!optionMeta) return [];
    const strike = String(optionMeta.strike);
    return [
      optionMeta.underlying,
      `${optionMeta.right}${strike}`,
      `${strike}${optionMeta.right}`,
      strike,
      optionMeta.right === "C" ? "CALL" : "PUT",
      formatShortExpiry(optionMeta.expiry),
      optionMeta.expiry,
    ];
  }

  function matchScore(words, title, query) {
    const tokens = normalizeSearch(query).split(/\s+/).filter(Boolean);
    if (!tokens.length) return 0;
    const joined = words.join(" ");
    if (!tokens.every((token) => words.some((word) => word.startsWith(token)) || joined.includes(token))) return null;
    const normalizedTitle = normalizeSearch(title);
    const normalizedQuery = tokens.join(" ");
    if (normalizedTitle === normalizedQuery || words.includes(normalizedQuery)) return 0;
    if (normalizedTitle.startsWith(tokens[0])) return 1;
    return 2;
  }

  function railItems() {
    const holdings = state.overview?.holdings || [];
    const watched = new Set(watchedSymbols());
    const ownedStocks = new Map(holdings.filter((holding) => holding.assetType === "stock").map((holding) => [holdingOpenSymbol(holding), holding]));

    const positionSub = (holding, changePct) => {
      const dailyPnl = isNumber(changePct) && isNumber(holding.value)
        ? holding.value * changePct / (100 + changePct)
        : holding.dailyPnl;
      return [
        { text: formatCompactMoney(holding.value) },
        isNumber(dailyPnl) ? { text: formatSignedMoney(dailyPnl), cls: signClass(dailyPnl) } : null,
      ];
    };

    const holdingItem = (holding) => {
      const openSymbol = holdingOpenSymbol(holding);
      const isStock = holding.assetType === "stock";
      const ownSnap = state.snapshots.get(openSymbol);
      const snap = ownSnap ?? state.snapshots.get(holding.optionMeta?.underlying?.toUpperCase() ?? "");
      const changePct = isStock ? (snap?.changePct ?? holding.dailyPct) : holding.dailyPct;
      return {
        key: `holding:${holding.ticker}`,
        openSymbol,
        title: holdingTitle(holding),
        sub: positionSub(holding, changePct),
        price: isStock ? (snap?.price ?? holding.currentPrice) : holding.currentPrice,
        changePct,
        marketState: snap?.marketStatus?.state || "UNKNOWN",
        sparkline: ownSnap?.sparkline || [],
        value: holding.value ?? 0,
        words: searchWords(holding.ticker, holding.displayTicker, holding.yahooSymbol, holding.label, optionWords(holding.optionMeta)),
      };
    };

    if (state.panelTab === "holdings") return holdings.map(holdingItem);

    return state.watchlistItems.map((watch) => {
      const symbol = watch.symbol.toUpperCase();
      const owned = ownedStocks.get(symbol);
      const snap = state.snapshots.get(symbol);
      const name = snap?.name && snap.name !== symbol ? snap.name : null;
      const label = watch.label || owned?.label || null;
      return {
        key: `watch:${symbol}`,
        openSymbol: symbol,
        title: label || symbol,
        sub: owned ? positionSub(owned, snap?.changePct ?? owned.dailyPct) : [{ text: prettyName(name) }],
        price: snap?.price ?? null,
        changePct: snap?.changePct ?? null,
        marketState: snap?.marketStatus?.state || "UNKNOWN",
        sparkline: snap?.sparkline || [],
        value: owned?.value ?? 0,
        words: searchWords(symbol, label, owned?.ticker, name),
        watched: watched.has(symbol),
      };
    });
  }

  function renderTickersSidebar() {
    const listEl = $("tickers-list");
    let items = railItems();
    const query = state.panelFilter.trim();
    if (query) {
      items = items
        .map((item) => ({ item, score: matchScore(item.words, item.title, query) }))
        .filter((entry) => entry.score !== null)
        .map((entry) => entry.item);
    }

    if (state.panelSort === "daily") items.sort((first, second) => (second.changePct ?? -Infinity) - (first.changePct ?? -Infinity));
    else if (state.panelSort === "value") items.sort((first, second) => Math.abs(second.value) - Math.abs(first.value) || first.title.localeCompare(second.title));
    else items.sort((first, second) => first.title.localeCompare(second.title));

    if (!items.length) {
      if (!state.overview) {
        listEl.innerHTML = Array.from({ length: 7 }, () => `
          <div class="ticker-row no-spark">
            <div class="rail-left">${skeleton("58%", 15)}<div class="rail-sub">${skeleton("40%", 12)}</div></div>
            <div class="rail-right">${skeleton("52px", 15)}<div>${skeleton("42px", 12)}</div></div>
          </div>`).join("");
        return;
      }
      const brokerDown = state.brokers.some((broker) => broker.kind === "ibkr" && broker.state !== "ready");
      const emptyMsg = query
        ? "No matching tickers."
        : state.panelTab === "watchlist"
        ? "Watchlist is empty. Star a ticker to follow it."
        : brokerDown
        ? "Holdings will appear when IBKR finishes connecting."
        : "No holdings in this selection.";
      listEl.innerHTML = `<div class="empty-state">${escapeHtml(emptyMsg)}</div>`;
      return;
    }

    listEl.innerHTML = items.map((item) => {
      const isActive = state.mainView === "ticker" && state.activeSymbol?.toUpperCase() === item.openSymbol;
      const rounded = isNumber(item.changePct) ? roundCents(item.changePct) : null;
      const hasSpark = item.sparkline.length >= 2;
      const spark = hasSpark ? window.EyriCharts.sparklineSvg(item.sparkline, rounded === null || rounded === 0 ? null : rounded > 0) : "";
      const sub = item.sub.filter((part) => part?.text)
        .map((part) => `<span class="${part.cls ?? ""}">${escapeHtml(part.text)}</span>`)
        .join(`<span class="rail-sep"> · </span>`);
      return `
        <button class="ticker-row ${isActive ? "active" : ""} ${hasSpark ? "" : "no-spark"}" data-sym="${escapeHtml(item.openSymbol)}">
          <div class="rail-left">
            <div class="rail-sym-line">
              <span class="session-dot ${item.marketState}" title="${escapeHtml(SESSION_TITLES[item.marketState] || item.marketState)}"></span>
              <span class="rail-sym">${escapeHtml(item.title)}</span>
            </div>
            ${sub ? `<div class="rail-sub">${sub}</div>` : ""}
          </div>
          ${spark}
          <div class="rail-right">
            <span class="rail-price">${formatPrice(item.price)}</span>
            <span class="rail-chg ${signClass(item.changePct)}">${formatSignedPct(item.changePct)}</span>
          </div>
        </button>`;
    }).join("");

    listEl.querySelectorAll(".ticker-row").forEach((btn) => {
      btn.addEventListener("click", () => openTicker(btn.dataset.sym));
    });
  }

  function resetTickerChart() {
    state.tickerChartHandle?.destroy();
    state.tickerChartHandle = null;
    clearCanvas("ticker-chart-canvas");
    $("ticker-chart-tooltip").classList.add("hidden");
  }

  function showTickerLoading(symbolChanged) {
    resetTickerChart();
    $("ticker-chart-empty").classList.add("hidden");
    $("ticker-chart-loader").classList.remove("hidden");
    $("ticker-view").classList.remove("unavailable");
    if (!symbolChanged) return;
    state.tickerData = null;
    const { ticker, label } = labelForSymbol(state.activeSymbol);
    const heading = label || ticker || state.activeSymbol;
    $("ticker-symbol").textContent = heading;
    $("ticker-symbol").title = heading;
    $("ticker-label").classList.add("hidden");
    $("ticker-watch-btn").classList.add("hidden");
    $("ticker-compare-btn").classList.add("hidden");
    $("ticker-meta").innerHTML = skeleton("220px");
    $("ticker-price").innerHTML = skeleton("180px", 46);
    $("ticker-currency").textContent = "";
    $("ticker-change-badge").innerHTML = skeleton("120px", 16);
    $("ticker-change-badge").className = "hero-delta";
    $("ticker-extended-pill").classList.add("hidden");
    $("market-state-pill").className = "pulse-head";
    $("market-state-label").innerHTML = skeleton("96px");
    $("market-state-detail").textContent = "";
    $("market-state-next").textContent = "";
    $("market-schedule-body").innerHTML = skeletonRows(1);
    $("ticker-range-52w").classList.add("hidden");
    $("ticker-reporting-card").classList.add("hidden");
    $("ticker-holdings-card").classList.add("hidden");
    state.tickerEarnings = null;
    state.tickerEarningsSymbol = null;
    state.tickerEarningsExpanded = false;
  }

  const pendingTickerCharts = new Map();
  function fetchTickerChart(symbol, range) {
    const key = `${symbol}|${range}`;
    if (pendingTickerCharts.has(key)) return pendingTickerCharts.get(key);
    const request = api(`/api/ticker/${encodeURIComponent(symbol)}/chart?range=${encodeURIComponent(range)}&context=0`)
      .then(({ chart }) => {
        state.tickerCache.set(key, chart);
        return chart;
      })
      .finally(() => pendingTickerCharts.delete(key));
    pendingTickerCharts.set(key, request);
    return request;
  }

  async function fetchTickerContext(symbol) {
    const { userContext } = await api(`/api/ticker/${encodeURIComponent(symbol)}/context`);
    const context = userContext || null;
    state.contextCache.set(symbol, context);
    return context;
  }

  async function loadTickerView(symbol, opts = {}) {
    if (!symbol) {
      if (state.overview && !opts.silent) {
        renderNoticeLines($("ticker-alert"), ["Search any ticker above, or star one to add it to your watchlist."], "info");
      }
      return;
    }
    const symbolKey = symbol.toUpperCase();
    const range = state.tickerRange;
    const key = `${symbolKey}|${range}`;
    const currentSymbol = () => state.user && state.mainView === "ticker" && state.tickerContextSymbol === symbolKey;
    const symbolChanged = state.tickerContextSymbol !== symbolKey;
    if (symbolChanged || state.contextCache.has(symbolKey)) {
      state.tickerContextSymbol = symbolKey;
      state.tickerContext = state.contextCache.get(symbolKey) ?? null;
      state.contextPending = !state.contextCache.has(symbolKey);
    }
    if (!opts.silent) {
      $("ticker-alert").classList.add("hidden");
      const cached = state.tickerCache.get(key);
      if (cached) {
        state.tickerData = cached;
        renderTickerView();
      } else {
        showTickerLoading(symbolChanged);
        if (symbolChanged) {
          renderPositionCard();
          const snapshot = state.snapshots.get(symbolKey);
          if (snapshot) renderTickerQuote(snapshot);
          else {
            api(`/api/tickers/snapshots?symbols=${encodeURIComponent(symbolKey)}`)
              .then((data) => {
                const fetched = data.snapshots?.[0];
                if (!fetched) return;
                state.snapshots.set(symbolKey, fetched);
                if (currentSymbol()) renderTickerQuote(fetched);
              })
              .catch(() => {});
          }
        }
      }
    }
    if (symbolChanged || opts.silent || !state.tickerContext) {
      fetchTickerContext(symbolKey)
        .then((context) => {
          if (!currentSymbol()) return;
          state.tickerContext = context;
          state.contextPending = false;
          if (state.tickerData) renderTickerView();
          else renderPositionCard();
        })
        .catch(() => {
          if (!currentSymbol()) return;
          state.contextPending = false;
          renderPositionCard();
        });
    }
    const current = () => currentSymbol() && state.tickerRange === range;
    try {
      const chart = await fetchTickerChart(symbolKey, range);
      if (!current()) return;
      state.tickerData = chart;
      renderTickerView();
    } catch (err) {
      if (opts.silent || !current() || state.tickerCache.has(key)) return;
      clearTickerChart(err instanceof Error ? err.message : String(err));
    } finally {
      if (current()) $("ticker-chart-loader").classList.add("hidden");
      renderTickersSidebar();
    }
  }

  function clearTickerChart(message) {
    state.tickerData = null;
    const { ticker, label } = labelForSymbol(state.activeSymbol);
    const heading = label || ticker || state.activeSymbol;
    $("ticker-symbol").textContent = heading;
    $("ticker-symbol").title = heading;
    $("ticker-label").classList.add("hidden");
    $("ticker-meta").textContent = "";
    $("ticker-watch-btn").classList.add("hidden");
    $("ticker-compare-btn").classList.add("hidden");
    $("ticker-view").classList.add("unavailable");
    state.tickerChartHandle?.destroy();
    state.tickerChartHandle = null;
    clearCanvas("ticker-chart-canvas");
    $("ticker-chart-tooltip").classList.add("hidden");
    $("ticker-chart-empty").innerHTML = emptyView("Chart unavailable", message);
    $("ticker-chart-empty").classList.remove("hidden");
    $("ticker-range-52w").classList.add("hidden");
    $("ticker-reporting-card").classList.add("hidden");
    $("ticker-position-card").classList.add("hidden");
    $("ticker-realized-card").classList.add("hidden");
    $("ticker-holdings-card").classList.add("hidden");
    state.tickerEarnings = null;
    state.tickerEarningsSymbol = null;
  }

  function renderMarketStatus(ms) {
    state.marketStatus = ms;
    $("market-state-pill").className = `pulse-head ${ms.state}`;
    $("market-state-label").textContent = ms.label;
    updateMarketCountdown();
    if (state.countdownTimer) clearInterval(state.countdownTimer);
    state.countdownTimer = setInterval(updateMarketCountdown, 1000);
    renderSessionRibbon(ms);
  }

  function renderTickerQuote(snapshot) {
    if (state.tickerData || !snapshot || snapshot.price === null) return;
    $("ticker-price").textContent = formatPrice(snapshot.price);
    $("ticker-currency").textContent = snapshot.currency;
    const badge = $("ticker-change-badge");
    badge.textContent = `${isNumber(snapshot.change) ? (snapshot.change >= 0 ? "+" : "") + formatPrice(snapshot.change) : "—"} (${formatSignedPct(snapshot.changePct)})`;
    badge.className = `hero-delta ${signClass(snapshot.changePct)}`;
    const extEl = $("ticker-extended-pill");
    const sc = snapshot.sessionChange ?? snapshot.extended;
    if (sc) {
      const scLabel = sc.session === "pre" ? "Pre-market" : sc.session === "post" ? "After-hours" : "Regular";
      const scDelta = isNumber(sc.change)
        ? `${sc.change >= 0 ? "+" : ""}${formatPrice(sc.change)} (${formatSignedPct(sc.changePct)})`
        : formatSignedPct(sc.changePct);
      extEl.className = `hero-extended ${sc.session}`;
      extEl.innerHTML = `
        <span class="ext-dot"></span>
        <span>${scLabel}</span>
        <span class="${signClass(sc.changePct)}">${scDelta}</span>`;
    } else {
      extEl.classList.add("hidden");
    }
    $("ticker-meta").textContent = renderTickerIdentity(
      snapshot.name !== snapshot.symbol ? snapshot.name : null,
      snapshot.exchange,
      snapshot.symbol,
      DERIVATIVE_TYPES.has(snapshot.instrumentType.toUpperCase()),
    );
    if (snapshot.marketStatus) renderMarketStatus(snapshot.marketStatus);
  }

  function renderTickerIdentity(rawName, exchange, fallbackTicker, derivativeType) {
    const { ticker, label } = labelForSymbol(state.activeSymbol);
    const derivative = derivativeType || /^(CONID|VONTOBEL|MORGAN_STANLEY):/.test(state.activeSymbol);
    const realName = prettyName(rawName);
    const badge = ticker || fallbackTicker;
    const name = derivative ? label || badge : realName || label || badge;
    $("ticker-symbol").textContent = name;
    $("ticker-symbol").title = name;
    $("ticker-label").textContent = badge;
    $("ticker-label").classList.toggle("hidden", badge === name);
    return derivative
      ? joinParts(realName !== name ? realName : null, exchange)
      : joinParts(label !== name ? label : null, exchange);
  }

  function updateMarketCountdown() {
    const ms = state.marketStatus;
    if (!ms) return;
    const now = Date.now();
    const upcoming = ms.state !== "OPEN_24_7" && ms.nextTransitionAt && ms.nextTransitionAt > now;
    const verb = ms.state === "REGULAR"
      ? "Closes in"
      : ms.state === "PRE"
      ? "Regular opens in"
      : ms.state === "POST"
      ? "After-hours ends in"
      : "Opens in";
    $("market-state-detail").textContent = ms.state === "OPEN_24_7"
      ? "Trades 24/7"
      : upcoming
      ? `${verb} ${formatCountdown(ms.nextTransitionAt - now)}`
      : "";
    $("market-state-next").textContent = upcoming ? formatLocalTime(ms.nextTransitionAt) : "";
    updateReportingCountdown();
  }

  function renderSessionRibbon(ms) {
    $("schedule-tz").textContent = `Your time · ${localZoneName()}`;
    const body = $("market-schedule-body");
    if (ms.state === "OPEN_24_7") {
      body.innerHTML = `<div class="ribbon-track"><div class="ribbon-seg regular active" style="width:100%"></div></div><div class="ribbon-col-time">Trades continuously 24/7</div>`;
      return;
    }

    const sched = ms.schedule || {};
    const windows = [
      sched.pre ? { key: "PRE", name: "Pre-market", cls: "pre", ...sched.pre } : null,
      sched.regular ? { key: "REGULAR", name: "Regular session", cls: "regular", ...sched.regular } : null,
      sched.post ? { key: "POST", name: "After-hours", cls: "post", ...sched.post } : null,
    ].filter(Boolean);

    if (!windows.length) {
      body.innerHTML = `<div class="ribbon-col-local">Exchange session hours not reported.</div>`;
      return;
    }

    const minStart = Math.min(...windows.map((window) => window.start));
    const maxEnd = Math.max(...windows.map((window) => window.end));
    const total = Math.max(1, maxEnd - minStart);
    const now = Date.now();
    const showNow = now >= minStart && now <= maxEnd;
    const nowPct = ((now - minStart) / total) * 100;
    const segs = windows.map((window) =>
      `<div class="ribbon-seg ${window.cls} ${ms.state === window.key ? "active" : ""}" style="width:${(((window.end - window.start) / total) * 100).toFixed(2)}%"></div>`
    ).join("");

    const cols = windows.map((window) => {
      const isNow = ms.state === window.key;
      return `
        <div class="ribbon-col ${isNow ? "is-now" : ""}">
          <span class="ribbon-col-title"><span class="session-dot ${window.key}"></span>${window.name}${isNow ? " · live" : ""}</span>
          <span class="ribbon-col-time">${escapeHtml(`${formatClock(window.start, LOCAL_TZ)} – ${formatClock(window.end, LOCAL_TZ)}`)}</span>
        </div>`;
    }).join("");

    body.innerHTML = `
      <div class="ribbon-track">
        ${segs}
        ${showNow ? `<span class="ribbon-now" style="left:${nowPct.toFixed(2)}%"></span>` : ""}
      </div>
      <div class="ribbon-cols">${cols}</div>`;
  }

  function renderTickerView() {
    const chart = state.tickerData;
    if (state.mainView !== "ticker" || !chart) return;
    renderNoticeLines($("ticker-alert"), chart.warning ? [chart.warning] : [], "warn");
    const ctx = state.tickerContext;
    const symbolKey = chart.symbol.toUpperCase();
    if (state.tickerEarningsSymbol !== symbolKey) {
      const cachedEarnings = state.earningsCache.get(symbolKey);
      if (cachedEarnings) {
        state.tickerEarningsSymbol = symbolKey;
        state.tickerEarnings = cachedEarnings.data;
      }
    }
    $("ticker-view").classList.remove("unavailable");
    const requested = (state.activeSymbol || chart.symbol).toUpperCase();
    const derivative = DERIVATIVE_TYPES.has(chart.instrumentType.toUpperCase()) || /^(CONID|VONTOBEL|MORGAN_STANLEY):/.test(requested);
    const meta = renderTickerIdentity(chart.name !== chart.symbol ? chart.name : null, chart.exchange, chart.symbol, derivative);

    const underlying = symbolKey.match(OCC_PATTERN)?.[1];
    $("ticker-meta").innerHTML = escapeHtml(meta) +
      (underlying ? `${meta ? " · " : ""}Underlying <button type="button" data-open-underlying="${escapeHtml(underlying)}">${escapeHtml(underlying)}</button>` : "");
    $("ticker-meta").querySelector("[data-open-underlying]")?.addEventListener("click", (event) => openTicker(event.currentTarget.dataset.openUnderlying));

    $("ticker-watch-btn").classList.toggle("hidden", derivative);
    $("ticker-watch-btn").classList.toggle("active", watchedSymbols().includes(requested));
    $("ticker-compare-btn").classList.toggle("hidden", derivative);
    renderCompareButton();

    const ms = chart.marketStatus;
    renderMarketStatus(ms);

    const currentPrice = isNumber(chart.price) ? chart.price : chart.regularPrice;
    const dayChange = isNumber(chart.change) ? chart.change : chart.regularChange;
    const dayChangePct = isNumber(chart.changePct) ? chart.changePct : chart.regularChangePct;
    $("ticker-price").textContent = formatPrice(currentPrice);
    $("ticker-currency").textContent = chart.currency;
    const badge = $("ticker-change-badge");
    badge.textContent = `${isNumber(dayChange) ? (dayChange >= 0 ? "+" : "") + formatPrice(dayChange) : "—"} (${formatSignedPct(dayChangePct)})`;
    badge.className = `hero-delta ${signClass(dayChangePct)}`;

    const extEl = $("ticker-extended-pill");
    const sc = chart.sessionChange ?? chart.extended;
    if (sc) {
      const scLabel = sc.session === "pre" ? "Pre-market" : sc.session === "post" ? "After-hours" : "Regular";
      const scDelta = isNumber(sc.change)
        ? `${sc.change >= 0 ? "+" : ""}${formatPrice(sc.change)} (${formatSignedPct(sc.changePct)})`
        : formatSignedPct(sc.changePct);
      extEl.className = `hero-extended ${sc.session}`;
      extEl.innerHTML = `
        <span class="ext-dot"></span>
        <span>${scLabel}</span>
        <span class="${signClass(sc.changePct)}">${scDelta}</span>`;
    } else {
      extEl.classList.add("hidden");
    }

    $("ticker-toggle-ext").classList.toggle("hidden", !chart.intraday || chart.bars.every((bar) => bar.session === "regular"));
    $("ticker-toggle-trades").classList.toggle("hidden", !ctx?.trades?.length);

    $("ticker-chart-empty").textContent = "No price bars available for this range.";
    $("ticker-chart-empty").classList.toggle("hidden", Boolean(chart.bars?.length));
    if (!chart.bars?.length) {
      state.tickerChartHandle?.destroy();
      state.tickerChartHandle = null;
    } else {
      const tooltip = $("ticker-chart-tooltip");
      const config = {
        bars: chart.bars,
        intraday: chart.intraday,
        previousClose: chart.range === "1d" ? chart.previousClose : null,
        showKeyPoints: state.tickerShowKp,
        showExtended: state.tickerShowExt,
        showTrades: state.tickerShowTrades,
        dividends: chart.dividends || [],
        splits: chart.splits || [],
        earnings: state.tickerEarningsSymbol === chart.symbol.toUpperCase() ? (state.tickerEarnings?.history || []) : [],
        recentReporting: state.tickerEarningsSymbol === chart.symbol.toUpperCase() ? (state.tickerEarnings?.recent || null) : null,
        trades: ctx?.trades || [],
        currency: chart.currency,
        timezone: LOCAL_TZ,
        formatPrice,
        onHover: (info) => {
          if (!info) {
            tooltip.classList.add("hidden");
            return;
          }
          const bar = info.bar;
          const timeLabel = chart.intraday ? formatLocalDateTime(bar.time) : bar.date;

          const sessionTag = chart.intraday && bar.session !== "regular"
            ? `<span style="color:${bar.session === "pre" ? "var(--amber)" : "var(--indigo)"}">${bar.session === "pre" ? "Pre-market" : "After-hours"}</span>`
            : "";
          const lines = [
            `<div class="tt-date"><span>${escapeHtml(timeLabel)}</span>${sessionTag}</div>`,
            `<div class="tt-row"><span>Open</span><strong>${formatPrice(bar.open)}</strong></div>`,
            `<div class="tt-row"><span>High</span><strong class="pos">${formatPrice(bar.high)}</strong></div>`,
            `<div class="tt-row"><span>Low</span><strong class="neg">${formatPrice(bar.low)}</strong></div>`,
            `<div class="tt-row"><span>Close</span><strong>${formatPrice(bar.close)}</strong></div>`,
          ];
          if (bar.volume !== null) lines.push(`<div class="tt-row"><span>Volume</span><strong>${formatVolume(bar.volume)}</strong></div>`);
          if (info.dividend) lines.push(`<div class="tt-row"><span style="color:var(--accent)">Dividend</span><strong>${formatPrice(info.dividend.amount)}</strong></div>`);
          if (info.split) lines.push(`<div class="tt-row"><span style="color:var(--indigo)">Split</span><strong>${escapeHtml(info.split.label)}</strong></div>`);
          if (info.earning) {
            const rep = info.earning;
            const epsSurp = isNumber(rep.epsSurprisePct) ? ` <span class="${signClass(rep.epsSurprisePct)}">${formatSignedPct(rep.epsSurprisePct)}</span>` : "";
            lines.push(`<div class="tt-row"><span style="color:var(--amber)">Earnings</span><strong>${escapeHtml(rep.quarter)}</strong></div>`);
            if (isNumber(rep.epsActual)) {
              const estPart = isNumber(rep.epsEstimate) ? ` / ${formatEps(rep.epsEstimate)}` : "";
              lines.push(`<div class="tt-row"><span>EPS</span><strong>${formatEps(rep.epsActual)}${estPart}${epsSurp}</strong></div>`);
            }
            if (isNumber(rep.revenueActual)) {
              const revSurp = isNumber(rep.revenueSurprisePct) ? ` <span class="${signClass(rep.revenueSurprisePct)}">${formatSignedPct(rep.revenueSurprisePct)}</span>` : "";
              lines.push(`<div class="tt-row"><span>Revenue</span><strong>${escapeHtml(formatCompactMoney(rep.revenueActual, rep.currency || chart.currency))}${revSurp}</strong></div>`);
            }
          }
          const tradeCurrency = ctx?.currency ?? state.currency;
          for (const trade of summarizeBarTrades(info.trades, tradeCurrency)) {
            const color = trade.side === "sell"
              ? "var(--text)"
              : trade.side === "dividend"
              ? "var(--accent)"
              : "var(--amber)";
            const label = trade.side === "dividend" ? "Dividend" : `Your ${trade.side}`;
            const outcome = isNumber(trade.pnl)
              ? ` <span class="${signClass(trade.pnl)}">${escapeHtml(formatSignedMoney(trade.pnl, tradeCurrency))}${isNumber(trade.returnPct) ? ` (${escapeHtml(formatSignedPct(trade.returnPct))})` : ""}</span>`
              : "";
            lines.push(`<div class="tt-row"><span style="color:${color}">${label}</span><strong>${escapeHtml(trade.value)}${outcome}</strong></div>`);
          }
          tooltip.innerHTML = lines.join("");
          tooltip.classList.remove("hidden");
          positionTooltip(tooltip, info);
        },
      };
      if (state.tickerChartHandle) state.tickerChartHandle.update(config);
      else state.tickerChartHandle = window.EyriCharts.createTickerChart($("ticker-chart-canvas"), config);
    }

    const stats = chart.stats;
    const yearEl = $("ticker-range-52w");
    const hasYearRange = isNumber(stats.fiftyTwoWeekLow) && isNumber(stats.fiftyTwoWeekHigh) && stats.fiftyTwoWeekHigh > stats.fiftyTwoWeekLow;
    yearEl.classList.toggle("hidden", !hasYearRange);
    if (hasYearRange) {
      const pct = Math.max(0, Math.min(100, ((chart.regularPrice - stats.fiftyTwoWeekLow) / (stats.fiftyTwoWeekHigh - stats.fiftyTwoWeekLow)) * 100));
      yearEl.innerHTML = `
        <div class="year-range-head"><span>52-week range</span></div>
        <div class="range-bar-track">
          <div class="range-bar-fill" style="width:${pct.toFixed(1)}%"></div>
          <div class="range-bar-thumb" style="left:${pct.toFixed(1)}%"></div>
        </div>
        <div class="range-bar-ends"><span>${formatPrice(stats.fiftyTwoWeekLow)}</span><span>${formatPrice(stats.fiftyTwoWeekHigh)}</span></div>`;
    }

    renderPositionCard();
    loadTickerEarnings(chart);
    renderTickerHoldings(chart);
  }

  function summarizeBarTrades(trades, reportingCurrency = state.currency) {
    const bySide = new Map();
    for (const trade of trades || []) {
      const side = trade.side === "sell" ? "sell" : trade.side === "dividend" ? "dividend" : "buy";
      let entry = bySide.get(side);
      if (!entry) {
        entry = { side, totals: new Map(), quantity: 0, missingPrice: false, pnl: 0, cost: 0, hasPnl: false, missingPnl: false };
        bySide.set(side, entry);
      }
      entry.quantity += isNumber(trade.quantity) ? trade.quantity : 0;
      if (isNumber(trade.total)) {
        const curr = String(reportingCurrency || state.currency || "USD").toUpperCase();
        entry.totals.set(curr, (entry.totals.get(curr) ?? 0) + trade.total);
      } else if (isNumber(trade.quantity) && isNumber(trade.price)) {
        const rawCurr = String(trade.currency || state.currency || "USD");
        const isPence = rawCurr === "GBX" || rawCurr === "GBp";
        const curr = isPence ? "GBP" : rawCurr.toUpperCase();
        const amount = trade.quantity * trade.price * (isPence ? 0.01 : 1);
        entry.totals.set(curr, (entry.totals.get(curr) ?? 0) + amount);
      } else {
        entry.missingPrice = true;
      }
      if (isNumber(trade.pnl)) {
        entry.hasPnl = true;
        entry.pnl += trade.pnl;
        if (isNumber(trade.total)) {
          entry.cost += side === "sell" ? trade.total - trade.pnl : trade.total;
        } else if (isNumber(trade.returnPct) && trade.returnPct !== 0) {
          entry.cost += (trade.pnl * 100) / trade.returnPct;
        }
      } else if (trade.pnl === null || "pnl" in trade) {
        entry.missingPnl = true;
      }
    }
    return [...bySide.values()].map((entry) => {
      const value = !entry.missingPrice && entry.totals.size
        ? [...entry.totals].map(([curr, amount]) => formatMoney(amount, curr)).join(" + ")
        : `${entry.quantity.toLocaleString("en-US", { maximumFractionDigits: 4 })} sh`;
      if (!entry.hasPnl || entry.missingPnl) return { side: entry.side, value };
      const returnPct = entry.cost > 0 ? (entry.pnl / entry.cost) * 100 : entry.pnl === 0 ? 0 : null;
      return { side: entry.side, value, pnl: entry.pnl, returnPct };
    });
  }

  const REPORTING_TIMING_LABEL = { bmo: "Before open", amc: "After close", dmh: "During market" };

  function formatEps(value) {
    return isNumber(value) ? value.toFixed(2) : "—";
  }

  function formatSignedEpsDiff(diff) {
    if (!isNumber(diff)) return "";
    const rounded = roundCents(diff);
    if (rounded === 0) return "";
    return `${rounded > 0 ? "+" : "-"}${Math.abs(rounded).toFixed(2)}`;
  }

  function formatCompactRevenue(value, currency = state.currency) {
    if (!isNumber(value)) return "—";
    try {
      return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: currency === "GBX" ? "GBP" : (currency || "USD"),
        notation: "compact",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(value);
    } catch {
      return formatVolume(value);
    }
  }

  function formatSignedRevenueDiff(diff, currency = state.currency) {
    if (!isNumber(diff) || Math.abs(diff) < 1) return "";
    const sign = diff > 0 ? "+" : "-";
    try {
      const formatted = new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: currency === "GBX" ? "GBP" : (currency || "USD"),
        notation: "compact",
        maximumFractionDigits: 1,
      }).format(Math.abs(diff));
      return `${sign}${formatted}`;
    } catch {
      return `${sign}${formatVolume(Math.abs(diff))}`;
    }
  }

  function formatCompactMovePct(pct) {
    if (!isNumber(pct)) return "";
    const abs = Math.abs(pct);
    const digits = abs >= 10 ? 1 : 1;
    return `${pct > 0 ? "+" : pct < 0 ? "-" : ""}${abs.toFixed(digits)}%`;
  }

  function formatReportingDate(isoDate) {
    const date = new Date(`${isoDate}T00:00:00`);
    if (Number.isNaN(date.getTime())) return isoDate;
    const sameYear = date.getFullYear() === new Date().getFullYear();
    return date.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      ...(sameYear ? {} : { year: "numeric" }),
    });
  }

  function daysUntilReporting(isoDate, timezone) {
    let todayIso;
    try {
      todayIso = new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone || LOCAL_TZ,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());
    } catch {
      todayIso = new Date().toISOString().slice(0, 10);
    }
    const diff = Math.round(daysBetween(todayIso, isoDate));
    if (!Number.isFinite(diff)) return "";
    if (diff === 0) return "Today";
    if (diff === 1) return "Tomorrow";
    if (diff > 1) return `in ${diff}d`;
    return "";
  }

  function phaseForTime(phases, unixMs) {
    return phases.find((p) => unixMs >= p.start && unixMs <= p.end) ?? phases[0] ?? null;
  }

  function updateReportingCountdown() {
    const recent = state.tickerEarnings?.recent;
    if (!recent || state.mainView !== "ticker") return;
    const now = Date.now();
    const meta = $("reporting-meta");
    if (meta) {
      if (!recent.isToday || now > recent.windowEnd) {
        meta.textContent = formatReportingDate(recent.report.date);
      } else {
        const activePhase = recent.phases.find((p) => now >= p.start && now < p.end);
        meta.textContent = activePhase
          ? `${activePhase.label} · ${formatCountdown(activePhase.end - now)}`
          : now < recent.windowStart
          ? `in ${formatCountdown((recent.expectedReleaseAt && recent.expectedReleaseAt > now ? recent.expectedReleaseAt : recent.windowStart) - now)}`
          : formatReportingDate(recent.report.date);
      }
    }

    const dot = $("reporting-now-dot");
    if (dot) {
      const total = Math.max(1, recent.windowEnd - recent.windowStart);
      const inside = recent.isToday && now >= recent.windowStart && now <= recent.windowEnd;
      dot.classList.toggle("hidden", !inside);
      if (inside) {
        dot.style.left = `${(((now - recent.windowStart) / total) * 100).toFixed(2)}%`;
      }
    }
  }

  function renderReportingCard() {
    const card = $("ticker-reporting-card");
    const data = state.tickerEarnings;
    if (!data || (!data.recent && !data.upcoming?.length && !data.history?.length)) {
      card.classList.add("hidden");
      return;
    }
    card.classList.remove("hidden");

    const chartCurrency = state.tickerData?.currency || "USD";
    const meta = $("reporting-meta");
    if (!data.recent) {
      meta.textContent = data.next ? daysUntilReporting(data.next.date, data.timezone) : "";
    }

    const sections = [];

    if (data.recent) {
      const recent = data.recent;
      const total = Math.max(1, recent.windowEnd - recent.windowStart);
      const pctOf = (ms) => Math.max(0, Math.min(100, ((ms - recent.windowStart) / total) * 100));
      const now = Date.now();
      const finished = recent.finished || now > recent.windowEnd;
      const inside = recent.isToday && !finished && now >= recent.windowStart && now <= recent.windowEnd;
      const moves = recent.sharpMoves || [];
      const scalePct = Math.max(4, ...moves.map((m) => Math.abs(m.pct)));
      let maxUpH = 0;
      let maxDownH = 0;

      const segs = recent.phases.map((phase) => {
        const active = !finished && now >= phase.start && now < phase.end;
        const done = finished || now >= phase.end;
        const width = (((phase.end - phase.start) / total) * 100).toFixed(2);
        const title = `${phase.label} · ${formatClock(phase.start, LOCAL_TZ)} – ${formatClock(phase.end, LOCAL_TZ)}`;
        return `<div class="ribbon-seg rep-${phase.key} ${active ? "active" : done ? "done" : ""}" style="width:${width}%" title="${escapeHtml(title)}"></div>`;
      }).join("");

      const legendHtml = recent.phases.map((phase) => {
        const left = pctOf(phase.start);
        const dotCls = phase.key === "call" ? "REP_CALL" : "REP_RELEASE";
        const shortLabel = phase.key === "call" ? "Call" : "Release";
        return `<span class="reporting-legend-item" style="left:${left.toFixed(2)}%"><span class="session-dot ${dotCls}"></span>${shortLabel}</span>`;
      }).join("");

      const spikesHtml = moves.map((move, idx) => {
        const left = pctOf(move.time);
        const ratio = Math.min(1, Math.abs(move.pct) / scalePct);
        const height = Math.round(3 + ratio * 41);
        const width = (1.5 + ratio * 1.5).toFixed(1);
        const dot = (5 + ratio * 4).toFixed(1);
        const alpha = (0.72 + ratio * 0.28).toFixed(2);
        if (move.direction === "up") maxUpH = Math.max(maxUpH, height);
        else maxDownH = Math.max(maxDownH, height);
        const edgeCls = left < 7 ? "edge-left" : left > 93 ? "edge-right" : "";
        const timeStr = formatClock(move.time, LOCAL_TZ);
        const valText = formatCompactMovePct(move.pct);
        const aria = `${timeStr} ${formatSignedPct(move.pct)} (${formatPrice(move.fromPrice)} to ${formatPrice(move.toPrice)})`;
        return `
          <button type="button" class="sharp-spike ${move.direction} ${edgeCls}" data-move-idx="${idx}" style="left:${left.toFixed(2)}%;--spike-h:${height}px;--spike-w:${width}px;--spike-dot:${dot}px;--spike-alpha:${alpha}" aria-label="${escapeHtml(aria)}">
            <span class="sharp-spike-val">${escapeHtml(valText)}</span>
          </button>`;
      }).join("");

      const upPad = maxUpH > 0 ? maxUpH + 26 : 14;
      const downPad = maxDownH > 0 ? maxDownH + 26 : 12;

      sections.push(`
        <div class="reporting-timeline">
          <div class="reporting-track-wrap ${moves.length ? "has-moves" : ""}" style="--up-pad:${upPad}px;--down-pad:${downPad}px">
            <div id="reporting-sharp-tooltip" class="sharp-tooltip hidden"></div>
            <div class="ribbon-track">
              ${segs}
              ${spikesHtml}
              <span id="reporting-now-dot" class="ribbon-now ${inside ? "" : "hidden"}" style="left:${pctOf(now).toFixed(2)}%"></span>
            </div>
          </div>
          <div class="reporting-legend">${legendHtml}</div>
        </div>`);
    }

    const upcoming = (data.upcoming || []).slice(0, 2);
    const history = data.history || [];
    const visibleHistory = state.tickerEarningsExpanded ? history : history.slice(0, 4);

    if (upcoming.length || visibleHistory.length) {
      const renderUpcomingRow = (item, isLastUpcoming) => {
        const ccy = item.currency || chartCurrency;
        const dateBase = item.dateEnd && item.dateEnd !== item.date
          ? `${formatReportingDate(item.date)} – ${formatReportingDate(item.dateEnd)}`
          : formatReportingDate(item.date);
        const dateLabel = item.status === "estimated" ? `~${dateBase}` : dateBase;
        const sub = joinParts(
          item.timing ? REPORTING_TIMING_LABEL[item.timing] : null,
          item.callAt ? formatClock(item.callAt, LOCAL_TZ) : null,
          daysUntilReporting(item.date, data.timezone),
        );
        return `
          <tr class="is-upcoming ${isLastUpcoming && visibleHistory.length ? "upcoming-divider" : ""}">
            <td><strong>${escapeHtml(item.quarter)}</strong></td>
            <td>${escapeHtml(dateLabel)}${sub ? `<span class="cell-sub">${escapeHtml(sub)}</span>` : ""}</td>
            <td class="num">—</td>
            <td class="num">${isNumber(item.epsEstimate) ? escapeHtml(formatEps(item.epsEstimate)) : "—"}</td>
            <td class="num hide-sm">${isNumber(item.revenueEstimate) ? escapeHtml(formatCompactRevenue(item.revenueEstimate, ccy)) : "—"}</td>
          </tr>`;
      };

      const renderHistoryRow = (item) => {
        const ccy = item.currency || chartCurrency;
        const timeSub = joinParts(
          item.timing ? REPORTING_TIMING_LABEL[item.timing] : null,
          item.releaseAt ? formatClock(item.releaseAt, LOCAL_TZ) : item.callAt ? formatClock(item.callAt, LOCAL_TZ) : null,
        );
        const priceTone = signClass(item.nextCloseChangePct);
        const priceSub = joinParts(
          isNumber(item.nextCloseChangePct) ? formatSignedPct(item.nextCloseChangePct) : null,
          item.nextCloseIsCurrent ? "now" : null,
        );
        const priceCell = isNumber(item.nextClosePrice)
          ? `<strong class="${priceTone}">${escapeHtml(formatPrice(item.nextClosePrice))}</strong>${priceSub ? `<span class="cell-sub ${priceTone}">${escapeHtml(priceSub)}</span>` : ""}`
          : "—";

        const epsDiff = isNumber(item.epsActual) && isNumber(item.epsEstimate) ? item.epsActual - item.epsEstimate : null;
        const epsTone = signClass(item.epsSurprisePct ?? epsDiff);
        const epsDelta = [formatSignedEpsDiff(epsDiff), isNumber(item.epsSurprisePct) ? formatSignedPct(item.epsSurprisePct) : ""].filter(Boolean).join(" · ");
        const epsTitle = isNumber(item.epsEstimate) ? ` title="Estimate ${escapeHtml(formatEps(item.epsEstimate))}"` : "";
        const epsCell = isNumber(item.epsActual)
          ? `<strong class="${epsTone}">${escapeHtml(formatEps(item.epsActual))}</strong>${epsDelta ? `<span class="cell-sub ${epsTone}">${escapeHtml(epsDelta)}</span>` : ""}`
          : "—";

        const revDiff = isNumber(item.revenueActual) && isNumber(item.revenueEstimate) ? item.revenueActual - item.revenueEstimate : null;
        const revTone = signClass(item.revenueSurprisePct ?? revDiff);
        const revDelta = [formatSignedRevenueDiff(revDiff, ccy), isNumber(item.revenueSurprisePct) ? formatSignedPct(item.revenueSurprisePct) : ""].filter(Boolean).join(" · ");
        const revTitle = isNumber(item.revenueEstimate) ? ` title="Estimate ${escapeHtml(formatCompactRevenue(item.revenueEstimate, ccy))}"` : "";
        const revCell = isNumber(item.revenueActual)
          ? `<strong class="${revTone}">${escapeHtml(formatCompactRevenue(item.revenueActual, ccy))}</strong>${revDelta ? `<span class="cell-sub ${revTone}">${escapeHtml(revDelta)}</span>` : ""}`
          : "—";

        return `
          <tr>
            <td><strong>${escapeHtml(item.quarter)}</strong></td>
            <td>${escapeHtml(formatReportingDate(item.date))}${timeSub ? `<span class="cell-sub">${escapeHtml(timeSub)}</span>` : ""}</td>
            <td class="num">${priceCell}</td>
            <td class="num"${epsTitle}>${epsCell}</td>
            <td class="num hide-sm"${revTitle}>${revCell}</td>
          </tr>`;
      };

      const rowsHtml = [
        ...upcoming.map((item, idx) => renderUpcomingRow(item, idx === upcoming.length - 1)),
        ...visibleHistory.map(renderHistoryRow),
      ].join("");

      const toggleBtn = history.length > 4
        ? `<button type="button" class="r-btn reporting-history-toggle" id="reporting-history-toggle">${state.tickerEarningsExpanded ? "Show less" : `Show all (${history.length})`}</button>`
        : "";

      sections.push(`
        <div class="reporting-table-wrap">
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Quarter</th><th>Date</th><th class="num">Next close</th><th class="num">EPS</th><th class="num hide-sm">Revenue</th></tr></thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
          ${toggleBtn}
        </div>`);
    }

    const body = $("reporting-body");
    body.innerHTML = `<div class="reporting-body">${sections.join("")}</div>`;

    if (data.recent) {
      updateReportingCountdown();
      const recent = data.recent;
      const moves = recent.sharpMoves || [];
      const tooltip = $("reporting-sharp-tooltip");
      const total = Math.max(1, recent.windowEnd - recent.windowStart);
      const showMove = (idx) => {
        const move = moves[idx];
        if (!move || !tooltip) return;
        const leftPct = Math.max(12, Math.min(88, ((move.time - recent.windowStart) / total) * 100));
        const phase = phaseForTime(recent.phases, move.time);
        const spanClock = move.endTime > move.time
          ? `${formatClock(move.time, LOCAL_TZ)}–${formatClock(move.endTime, LOCAL_TZ)}`
          : formatClock(move.time, LOCAL_TZ);
        tooltip.style.left = `${leftPct.toFixed(2)}%`;
        tooltip.innerHTML = `
          <div class="sharp-tooltip-top">
            <span>${escapeHtml(spanClock)}</span>
            <strong class="${move.direction === "up" ? "pos" : "neg"}">${escapeHtml(formatSignedPct(move.pct))}</strong>
          </div>
          <div class="sharp-tooltip-sub">${escapeHtml(`${formatPrice(move.fromPrice)} → ${formatPrice(move.toPrice)}`)}${phase ? ` · ${escapeHtml(phase.label)}` : ""}</div>`;
        tooltip.classList.remove("hidden");
      };
      const hideMove = () => {
        tooltip?.classList.add("hidden");
      };
      body.querySelectorAll("[data-move-idx]").forEach((el) => {
        const idx = Number(el.dataset.moveIdx);
        el.addEventListener("mouseenter", () => showMove(idx));
        el.addEventListener("focus", () => showMove(idx));
        el.addEventListener("mouseleave", hideMove);
        el.addEventListener("blur", hideMove);
      });
    }

    $("reporting-history-toggle")?.addEventListener("click", () => {
      state.tickerEarningsExpanded = !state.tickerEarningsExpanded;
      renderReportingCard();
    });
  }

  const pendingTickerEarnings = new Map();
  async function loadTickerEarnings(chart, opts = {}) {
    const symbolKey = chart.symbol.toUpperCase();
    const isEquity = chart.instrumentType === "EQUITY" &&
      !DERIVATIVE_TYPES.has(chart.instrumentType.toUpperCase()) &&
      !/^(CONID|VONTOBEL|MORGAN_STANLEY):/.test(state.activeSymbol || symbolKey);

    if (!isEquity) {
      state.tickerEarnings = null;
      state.tickerEarningsSymbol = null;
      $("ticker-reporting-card").classList.add("hidden");
      return;
    }

    const cached = state.earningsCache.get(symbolKey);
    const cacheValid = cached && cached.expiresAt > Date.now() && !(opts.silent && cached.data?.recent?.isToday);
    if (cacheValid) {
      if (state.tickerEarningsSymbol !== symbolKey || state.tickerEarnings !== cached.data) {
        state.tickerEarningsSymbol = symbolKey;
        state.tickerEarnings = cached.data;
        renderReportingCard();
      }
      return;
    }

    if (pendingTickerEarnings.has(symbolKey)) return;
    const query = new URLSearchParams();
    if (chart.exchange) query.set("exchange", chart.exchange);
    if (chart.timezone) query.set("tz", chart.timezone);

    const req = api(`/api/ticker/${encodeURIComponent(symbolKey)}/earnings?${query}`)
      .then((data) => {
        state.earningsCache.set(symbolKey, {
          expiresAt: Date.now() + (data.recent?.isToday ? 20_000 : 15 * 60_000),
          data,
        });
        if (state.mainView !== "ticker" || state.tickerData?.symbol.toUpperCase() !== symbolKey) return;
        const hadData = state.tickerEarningsSymbol === symbolKey && state.tickerEarnings !== null;
        state.tickerEarningsSymbol = symbolKey;
        state.tickerEarnings = data;
        renderReportingCard();
        if (!hadData && (data.history?.length || data.recent)) renderTickerView();
      })
      .catch(() => {
        if (state.mainView === "ticker" && state.tickerData?.symbol.toUpperCase() === symbolKey && !state.tickerEarnings) {
          $("ticker-reporting-card").classList.add("hidden");
        }
      })
      .finally(() => pendingTickerEarnings.delete(symbolKey));

    pendingTickerEarnings.set(symbolKey, req);
  }

  async function renderTickerHoldings(chart) {
    const isEtf = chart.instrumentType === "ETF";
    $("ticker-holdings-card").classList.toggle("hidden", !isEtf);
    if (!isEtf) {
      state.tickerHoldings = null;
      return;
    }

    const symbol = chart.symbol;
    const cached = state.tickerHoldings;
    if (cached?.symbol === symbol && cached.expiresAt > Date.now()) return;

    const entry = { symbol, expiresAt: Infinity, holdings: [], total: null, shown: 0 };
    state.tickerHoldings = entry;
    const status = $("ticker-holdings-status");
    $("ticker-holdings-count").textContent = "";
    $("ticker-holdings-list").replaceChildren();
    $("ticker-holdings-actions").classList.add("hidden");
    status.classList.remove("hidden");
    status.textContent = "Loading holdings…";
    const data = await api(`/api/ticker/${encodeURIComponent(symbol)}/holdings`).catch(() => null);
    if (state.tickerHoldings !== entry) return;
    entry.expiresAt = Date.now() + (data ? 15 : 1) * 60_000;
    entry.holdings = data?.holdings ?? [];
    if (data?.complete === true) entry.total = entry.holdings.length;
    if (!entry.holdings.length) {
      status.textContent = "Holdings data is unavailable.";
      return;
    }

    status.classList.add("hidden");
    showMoreTickerHoldings(entry);
  }

  function showMoreTickerHoldings(entry, amount = HOLDINGS_PAGE_SIZE) {
    const { holdings, shown } = entry;
    const largest = Math.max(...holdings.map(({ weightPct }) => Math.abs(weightPct))) || 1;
    const end = Math.min(shown + amount, holdings.length);
    const list = $("ticker-holdings-list");
    const compareIcon = $("ticker-compare-btn").querySelector("svg").outerHTML;
    list.insertAdjacentHTML("beforeend", holdings.slice(shown, end).map(({ symbol, name, weightPct }) => {
      const ticker = escapeHtml(symbol);
      const label = escapeHtml(name);
      const showTicker = symbol && symbol !== name;
      return `<li class="fund-holding${symbol ? " clickable" : ""}">
        <div class="fund-holding-name">
          ${symbol ? `
            <div class="rail-sym-line">
              <a class="fund-holding-link" href="#/t/${encodeURIComponent(symbol)}" data-open-holding="${ticker}"${showTicker ? ` aria-label="${label} (${ticker})"` : ""}><span class="rail-sym">${label}</span></a>
              <button class="compare-btn" type="button" data-compare-holding="${ticker}" aria-label="Compare ${ticker}">${compareIcon}</button>
            </div>
          ` : `<span class="rail-sym">${label}</span>`}
          ${showTicker ? `<span class="rail-sub">${ticker}</span>` : ""}
        </div>
        <span class="fund-holding-bar" aria-hidden="true">
          <span class="${weightPct < 0 ? "negative" : ""}" style="width:${Math.abs(weightPct) / largest * 100}%"></span>
        </span>
        <span class="weight-pct">${weightPct.toFixed(2)}%</span>
      </li>`;
    }).join(""));
    list.querySelectorAll("[data-compare-holding]").forEach((button) => renderCompareButton(button, button.dataset.compareHolding));
    entry.shown = end;
    $("ticker-holdings-count").textContent = `${end}/${entry.total ?? "?"}`;
    $("ticker-holdings-actions").classList.toggle("hidden", end === holdings.length);
    if (shown) list.children[shown]?.querySelector("a")?.focus({ preventScroll: true });
  }

  function renderPositionCard() {
    const ctx = state.tickerContext;
    const posCard = $("ticker-position-card");
    const show = Boolean(ctx?.position || state.contextPending);
    posCard.classList.toggle("hidden", !show);
    if (show) posCard.innerHTML = positionCardContents("Your position", ctx);
    const realizedCard = $("ticker-realized-card");
    const showRealized = Boolean(ctx?.realized);
    realizedCard.classList.toggle("hidden", !showRealized);
    if (showRealized) realizedCard.innerHTML = realizedCardContents("Realized position", ctx);
  }

  function realizedCardContents(title, { realized, currency }) {
    const cell = (name, value, cls = "") => `<div class="position-cell"><span>${name}</span><strong class="${cls}">${value}</strong></div>`;
    const cells = [
      cell("Shares sold", realized.shares.toLocaleString("en-US", { maximumFractionDigits: 4 })),
      cell("Average buy", formatMoney(realized.averageBuyPrice, currency)),
      cell("Average sell", formatMoney(realized.averageSellPrice, currency)),
      cell("Cost basis", formatMoney(realized.cost, currency)),
      cell("Proceeds", formatMoney(realized.proceeds, currency)),
      cell(
        "Realized P&amp;L",
        `${formatSignedMoney(realized.pnl, currency)} <small>${formatSignedPct(realized.returnPct)}</small>`,
        signClass(realized.pnl),
      ),
    ].join("");
    return `<div class="section-bar">
      <h2>${escapeHtml(title)}</h2>
      <span class="section-meta">${realized.period ? `Held ${escapeHtml(realized.period)}` : ""}</span>
    </div>
    <div class="position-grid">${cells}</div>`;
  }

  function positionCardContents(title, ctx) {
    const period = ctx?.position?.period;
    const cells = ctx?.position ? positionCells(ctx) : Array.from({ length: 6 }, () =>
      `<div class="position-cell">${skeleton("70px", 12)}${skeleton("110px", 20)}</div>`
    ).join("");
    return `<div class="section-bar">
      <h2>${escapeHtml(title)}</h2>
      <span class="section-meta">${period ? `Held ${escapeHtml(period)}` : ""}</span>
    </div>
    <div class="position-grid">${cells}</div>`;
  }

  function positionCells({ position, currency }) {
    const cell = (name, value, cls = "") => `<div class="position-cell"><span>${name}</span><strong class="${cls}">${value}</strong></div>`;
    const changeCell = (name, value, pct) =>
      cell(name, `${formatSignedMoney(value, currency)} <small>${formatSignedPct(pct)}</small>`, signClass(value));
    return [
      cell("Shares", position.amount.toLocaleString("en-US", { maximumFractionDigits: 4 })),
      cell("Average cost", formatMoney(position.averagePrice, currency)),
      cell("Market value", formatMoney(position.value, currency)),
      cell("Cost basis", formatMoney(position.cost, currency)),
      changeCell("Unrealized P&amp;L", position.pnl, position.returnPct),
      changeCell("Today", position.dailyPnl, position.dailyPct),
    ].join("");
  }

  function renderCompareButton(button = $("ticker-compare-btn"), symbol = state.activeSymbol) {
    const selected = state.comparison.has(symbol);
    button.setAttribute("aria-pressed", String(selected));
    button.title = selected ? "Remove from comparison" : "Add to comparison";
  }

  function nextComparisonColor() {
    const used = new Set([...state.comparison.values()].map(({ color }) => color));
    return COMPARISON_PALETTE.find((color) => !used.has(color))
      ?? COMPARISON_PALETTE[state.comparison.size % COMPARISON_PALETTE.length];
  }

  function portfolioComparisonKey(bucket = state.personalBucket, filter = state.personalFilter) {
    return `PORTFOLIO:${bucket || ""}:${filter || "all"}`;
  }

  function isPortfolioComparison(symbol, entry) {
    return entry?.kind === "portfolio" || symbol.startsWith("PORTFOLIO:");
  }

  function portfolioComparisonEntry(bucket = state.personalBucket, filter = state.personalFilter) {
    const filterLabel = filter === "stocks" ? "Stocks" : filter === "options" ? "Options" : "";
    const label = joinParts(bucket || "Portfolio", filterLabel);
    return {
      key: portfolioComparisonKey(bucket, filter),
      entry: {
        kind: "portfolio",
        bucket: bucket || "",
        filter: filter || "all",
        ticker: label,
        name: label,
      },
    };
  }

  function toggleComparison(symbol, ticker, name) {
    if (!symbol || !ticker) return;
    if (!state.comparison.delete(symbol)) {
      state.comparison.set(symbol, { ticker, name: name?.trim() || ticker, color: nextComparisonColor() });
    }
    updateComparison();
  }

  function togglePortfolioComparison(bucket = state.personalBucket, filter = state.personalFilter) {
    const { key, entry } = portfolioComparisonEntry(bucket, filter);
    if (!state.comparison.delete(key)) {
      state.comparison.set(key, { ...entry, color: nextComparisonColor() });
    }
    updateComparison();
  }

  const comparisonStorageKey = () => `eyri_comparison:${state.user.userId}`;

  function restoreComparison() {
    try {
      const saved = JSON.parse(localStorage.getItem(comparisonStorageKey()) ?? "null");
      const entries = Array.isArray(saved) ? saved : saved?.entries ?? [];
      for (const [symbol, entry] of entries) {
        if (typeof symbol !== "string" || typeof entry?.ticker !== "string" || typeof entry.name !== "string" ||
          typeof entry.color !== "string") continue;
        const color = COMPARISON_PALETTE.includes(entry.color) ? entry.color : nextComparisonColor();
        state.comparison.set(symbol, { ...entry, color });
      }
      if (state.comparison.size) {
        const name = typeof saved?.name === "string" ? saved.name.trim() : "";
        state.comparisonName = name || "Comparison";
        state.comparisonAlign = saved?.align === true;
        state.comparisonFill = saved?.fill === true;
      }
    } catch {
      // An invalid saved comparison should not prevent the workspace from opening.
    }
    renderComparisonSummary();
  }

  function updateComparison() {
    if (!state.comparison.size) state.comparisonName = "";
    if (state.comparisonName) {
      localStorage.setItem(comparisonStorageKey(), JSON.stringify({
        name: state.comparisonName,
        entries: [...state.comparison],
        align: state.comparisonAlign,
        fill: state.comparisonFill,
      }));
    } else {
      localStorage.removeItem(comparisonStorageKey());
    }
    renderComparisonSummary();
  }

  function renderComparisonSummary() {
    const entries = [...state.comparison.values()];
    $("comparison-row").classList.toggle("hidden", !entries.length);
    $("comparison-name").textContent = state.comparisonName || "Comparison";
    $("comparison-count").textContent = entries.length;
    $("comparison-tickers").textContent = entries.map(({ ticker }) => ticker).join(", ");
    $("comparison-title").textContent = state.comparisonName ||
      entries.map(({ name }) => Array.from(name).slice(0, 10).join("").trimEnd()).join(", ");
    $("comparison-badges").innerHTML = entries.map(({ ticker, color }) =>
      `<span class="ticker-label" style="--ticker-color:var(--comparison-${color})">${escapeHtml(ticker)}</span>`
    ).join("");
    const star = $("comparison-star");
    const saved = Boolean(state.comparisonName);
    star.classList.toggle("active", saved);
    star.setAttribute("aria-pressed", String(saved));
    star.setAttribute("aria-haspopup", saved ? "false" : "dialog");
    star.title = saved ? "Unsave comparison" : "Save comparison";
    star.setAttribute("aria-label", star.title);
    for (const [id, enabled] of [["comparison-align", state.comparisonAlign], ["comparison-fill", state.comparisonFill]]) {
      $(id).classList.toggle("active", enabled);
      $(id).setAttribute("aria-pressed", String(enabled));
    }
    renderCompareButton();
    const hasPortfolio = Boolean(state.overview?.hasIntegrations);
    const personalCompareBtn = $("personal-compare-btn");
    personalCompareBtn.classList.toggle("hidden", !hasPortfolio);
    renderCompareButton(personalCompareBtn, portfolioComparisonKey());
    const defaultPortfolioKey = portfolioComparisonKey("", "all");
    const portfolioInComp = state.comparison.has(defaultPortfolioKey);
    const compPortfolioBtn = $("comparison-portfolio");
    compPortfolioBtn.classList.toggle("hidden", !hasPortfolio);
    compPortfolioBtn.classList.toggle("active", portfolioInComp);
    compPortfolioBtn.setAttribute("aria-pressed", String(portfolioInComp));
    $("ticker-holdings-list").querySelectorAll("[data-compare-holding]").forEach((button) =>
      renderCompareButton(button, button.dataset.compareHolding));
  }

  function renderComparisonPositions() {
    $("comparison-positions").innerHTML = [...state.comparison].flatMap(([symbol, entry]) => {
      if (isPortfolioComparison(symbol, entry)) return [];
      const ctx = state.contextCache.get(symbol);
      const cards = [];
      if (ctx?.position) cards.push(`<section class="position-section">${positionCardContents(`$${entry.ticker} · Your position`, ctx)}</section>`);
      if (ctx?.realized) cards.push(`<section class="position-section">${realizedCardContents(`$${entry.ticker} · Realized position`, ctx)}</section>`);
      return cards;
    }).join("");
  }

  const pendingComparisonPortfolios = new Map();
  async function fetchComparisonPortfolioChart(entry, force = false) {
    const bucket = entry.bucket || "";
    const filter = entry.filter || "all";
    const buildQuery = (kind) => {
      const query = new URLSearchParams({ kind, benchmark: "none" });
      if (filter !== "all") query.set("filter", filter);
      if (bucket) query.set("bucket", bucket);
      return query.toString();
    };
    const loadKind = async (kind) => {
      const query = buildQuery(kind);
      if (!force) {
        const cached = state.personalCache.get(query);
        if (cached) return cached;
      }
      if (pendingComparisonPortfolios.has(query)) return pendingComparisonPortfolios.get(query);
      const url = `/api/portfolio/chart?${query}${force ? "&refresh=1" : ""}`;
      const request = api(url)
        .then((data) => {
          cachePersonalChart(query, data);
          return data;
        })
        .finally(() => pendingComparisonPortfolios.delete(query));
      pendingComparisonPortfolios.set(query, request);
      return request;
    };
    const cachedAlltime = !force
      ? [...state.personalCache.entries()].find(([key, data]) =>
        key.startsWith("kind=alltime&") &&
        (data.bucketName ?? "") === bucket &&
        (data.filter ?? "all") === filter &&
        data.points?.some((point) => isNumber(point.returnPct))
      )?.[1]
      : null;
    const alltime = cachedAlltime ?? await loadKind("alltime");
    if (alltime?.points?.some((point) => isNumber(point.returnPct))) return alltime;
    return loadKind("perf");
  }

  function buildPortfolioComparisonPoints(data, entry, range, tickerDatasets, alignStart, liveDailyPct) {
    const rawPoints = (data?.points ?? []).filter((point) => isNumber(point.value) || isNumber(point.returnPct));
    if (!rawPoints.length) return [];
    const intraday = (range === "1d" || range === "5d") && tickerDatasets.length > 0;
    const rebaseSlice = (slice) => {
      if (data.kind === "alltime" && slice.some((point) => isNumber(point.capital))) {
        return rebasePersonalPoints(slice);
      }
      const base = slice.find((point) => isNumber(point.returnPct));
      if (!base) return [];
      return slice.map((point) => ({
        ...point,
        returnPct: isNumber(point.returnPct) ? point.returnPct - base.returnPct : null,
      }));
    };

    if (intraday) {
      const allBars = tickerDatasets.flatMap((dataset) => dataset.prices);
      if (!allBars.length) return [];
      const minTime = alignStart ?? Math.min(...allBars.map((bar) => bar.time));
      const maxTime = Math.max(...allBars.map((bar) => bar.time));
      if (range === "1d") {
        const rebased = rebaseSlice(filterPersonalPointsByRange(rawPoints, "1d"));
        const pct = !entry.bucket && (entry.filter || "all") === "all" && isNumber(liveDailyPct)
          ? liveDailyPct
          : rebased.at(-1)?.returnPct;
        if (!isNumber(pct)) return [];
        return minTime < maxTime ? [{ time: minTime, value: 0 }, { time: maxTime, value: pct }] : [{ time: maxTime, value: pct }];
      }
      const lastTimeByDate = new Map();
      for (const bar of allBars) {
        if (bar.time < minTime) continue;
        const prev = lastTimeByDate.get(bar.date);
        if (prev === undefined || bar.time > prev) lastTimeByDate.set(bar.date, bar.time);
      }
      const dates = [...lastTimeByDate.keys()].sort();
      if (!dates.length) return [];
      const firstDate = dates[0];
      let baseIdx = rawPoints.findLastIndex((point) => point.date < firstDate);
      if (baseIdx < 0) baseIdx = rawPoints.findIndex((point) => point.date >= firstDate);
      if (baseIdx < 0) return [];
      const rebased = rebaseSlice(rawPoints.slice(baseIdx));
      const byDate = new Map(rebased.filter((point) => isNumber(point.returnPct)).map((point) => [point.date, point.returnPct]));
      const out = [{ time: minTime, value: 0 }];
      let lastVal = 0;
      for (const date of dates) {
        const val = byDate.get(date);
        if (isNumber(val)) lastVal = val;
        const time = lastTimeByDate.get(date);
        if (time > minTime) out.push({ time, value: lastVal });
      }
      return out;
    }

    const windowed = filterPersonalPointsByRange(rawPoints, range);
    let sliced = windowed;
    if (alignStart !== null) {
      const startDate = new Date(alignStart).toISOString().slice(0, 10);
      const baseIdx = windowed.findLastIndex((point) => point.date <= startDate);
      if (baseIdx >= 0) sliced = windowed.slice(baseIdx);
    }
    const points = range === "max" && alignStart === null ? sliced : rebaseSlice(sliced);
    const tickerHasWeekends = tickerDatasets.some((dataset) =>
      dataset.prices.some((bar) => {
        const day = new Date(bar.time).getUTCDay();
        return day === 0 || day === 6;
      })
    );
    const dropWeekends = tickerDatasets.length > 0 && !tickerHasWeekends;
    const result = [];
    for (const point of points) {
      if (!isNumber(point.returnPct)) continue;
      let time = Date.parse(point.date);
      if (!isNumber(time)) continue;
      if (alignStart !== null && time < alignStart) time = alignStart;
      const day = new Date(time).getUTCDay();
      if (dropWeekends && (day === 0 || day === 6) && time !== alignStart) continue;
      if (result.length && result.at(-1).time === time) result[result.length - 1] = { time, value: point.returnPct };
      else result.push({ time, value: point.returnPct });
    }
    return result;
  }

  async function loadComparisonView({ silent = false, positions = true, force = false } = {}) {
    const range = state.tickerRange;
    const entries = [...state.comparison.entries()];
    const tickerSymbols = entries.filter(([symbol, entry]) => !isPortfolioComparison(symbol, entry)).map(([symbol]) => symbol);
    const portfolioEntries = entries.filter(([symbol, entry]) => isPortfolioComparison(symbol, entry));
    const load = {};
    state.comparisonLoad = load;
    const hasCached = tickerSymbols.some((symbol) => state.tickerCache.get(`${symbol}|${range}`)?.bars.length) ||
      portfolioEntries.some(([symbol]) => state.comparisonPortfolioCache.get(symbol)?.points?.length);
    if (!silent && hasCached) {
      renderComparisonChart(range);
    } else if (!silent) {
      showTickerLoading(false);
    }

    const refreshPositions = positions && Promise.all(tickerSymbols.map(async (symbol) => {
      await fetchTickerContext(symbol).catch(() => {});
      if (state.mainView === "comparison") renderComparisonPositions();
    }));
    if (positions) renderComparisonPositions();
    const current = () => state.user && state.mainView === "comparison" && state.comparisonLoad === load;
    const loaded = await Promise.all([
      ...tickerSymbols.map(async (symbol) => {
        const chart = await fetchTickerChart(symbol, range).catch(() => null);
        if (chart && current()) renderComparisonChart(range);
        return chart;
      }),
      ...portfolioEntries.map(async ([symbol, entry]) => {
        const data = await fetchComparisonPortfolioChart(entry, force).catch(() => null);
        if (data) {
          state.comparisonPortfolioCache.set(symbol, data);
          if (current()) renderComparisonChart(range);
        }
        return data;
      }),
    ]);
    if (!silent && !loaded.some(Boolean) && current()) renderComparisonChart(range);
    await refreshPositions;
  }

  function renderComparisonChart(range) {
    const tickerDatasets = [];
    const portfolioDatasets = [];
    for (const [symbol, entry] of state.comparison) {
      if (isPortfolioComparison(symbol, entry)) {
        const data = state.comparisonPortfolioCache.get(symbol);
        if (data?.points?.length) portfolioDatasets.push({ entry, data });
        continue;
      }
      const chart = state.tickerCache.get(`${symbol}|${range}`);
      const bars = chart?.bars ?? [];
      const base = (range === "1d" ? chart?.previousClose : null) || bars[0]?.open;
      const intradayRange = range === "1d" || range === "5d";
      const prices = bars.map((bar) => ({
        time: intradayRange ? bar.time : Date.parse(bar.date),
        date: bar.date,
        close: bar.close,
      })).filter(({ time, close }) => isNumber(time) && isNumber(close));
      if (prices.length) tickerDatasets.push({ ...entry, base, prices });
    }

    const intraday = (range === "1d" || range === "5d") && tickerDatasets.length > 0;
    const datasetSpans = [
      ...tickerDatasets.map(({ prices }) => ({ first: prices[0].time, last: prices.at(-1).time })),
      ...(!intraday ? portfolioDatasets.flatMap(({ data }) => {
        const windowed = filterPersonalPointsByRange(
          data.points.filter((point) => isNumber(point.value) || isNumber(point.returnPct)),
          range,
        );
        if (!windowed.length) return [];
        return [{ first: Date.parse(windowed[0].date), last: Date.parse(windowed.at(-1).date) }];
      }) : []),
    ];
    const start = state.comparisonAlign && datasetSpans.length
      ? Math.max(...datasetSpans.map(({ first }) => first))
      : null;
    const noOverlap = start !== null && datasetSpans.some(({ last }) => last < start);
    const series = noOverlap ? [] : [
      ...tickerDatasets.flatMap(({ ticker, color, base, prices }) => {
        if (start !== null) {
          base = prices.findLast(({ time }) => time <= start)?.close;
          prices = [{ time: start, close: base }, ...prices.filter(({ time }) => time > start)];
        }
        if (!base) return [];
        const points = prices.map(({ time, close }) => ({ time, value: ((close - base) / base) * 100 }))
          .filter(({ value }) => isNumber(value));
        return points.length ? [{ ticker, color, points }] : [];
      }),
      ...portfolioDatasets.flatMap(({ entry, data }) => {
        const points = buildPortfolioComparisonPoints(
          data,
          entry,
          range,
          tickerDatasets,
          start,
          state.overview?.summary?.dailyPct,
        );
        return points.length ? [{ ticker: entry.ticker, color: entry.color, points }] : [];
      }),
    ];

    const empty = $("ticker-chart-empty");
    empty.textContent = noOverlap ? "No shared trading period for this range." : "No price bars available for this range.";
    empty.classList.toggle("hidden", Boolean(series.length));
    $("ticker-chart-loader").classList.add("hidden");
    if (!series.length) {
      resetTickerChart();
      return;
    }

    const tooltip = $("ticker-chart-tooltip");
    const config = {
      series,
      fill: state.comparisonFill,
      formatTime: (time) => intraday ? formatLocalTime(time) : formatShortDate(new Date(time).toISOString().slice(0, 10)),
      onHover: (info) => {
        tooltip.classList.toggle("hidden", !info);
        if (!info) return;
        const timeLabel = intraday ? formatLocalDateTime(info.time) : new Date(info.time).toISOString().slice(0, 10);
        const rows = info.values.map(({ ticker, color, value }) =>
          `<div class="tt-row"><span style="color:var(--comparison-${color})">${escapeHtml(ticker)}</span><strong>${formatSignedPct(value)}</strong></div>`
        );
        tooltip.innerHTML = `<div class="tt-date">${timeLabel}</div>${rows.join("")}`;
        positionTooltip(tooltip, info);
      },
    };
    if (state.tickerChartHandle) state.tickerChartHandle.update(config);
    else state.tickerChartHandle = window.EyriCharts.createComparisonChart($("ticker-chart-canvas"), config);
  }

  async function toggleWatchlist(symbol) {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    const labels = new Map(state.watchlistItems.map((item) => [item.symbol, item]));
    try {
      const res = watchedSymbols().includes(sym)
        ? await api(`/api/watchlist/${encodeURIComponent(sym)}`, { method: "DELETE" })
        : await api("/api/watchlist", { method: "POST", body: JSON.stringify({ symbol: sym }) });
      state.watchlistItems = (res.watchlist || []).map((item) => {
        const prev = labels.get(item.symbol);
        return { ...prev, ...item, label: item.label ?? prev?.label ?? null };
      });
      renderTickerView();
      renderTickersSidebar();
      await refreshSnapshots();
    } catch (err) {
      if (state.mainView !== "ticker") return;
      renderNoticeLines($("ticker-alert"), [err instanceof Error ? err.message : String(err)], "error");
    }
  }

  function localSearchEntries() {
    const entries = new Map();
    for (const holding of state.overview?.holdings || []) {
      const symbol = holdingOpenSymbol(holding);
      if (entries.has(symbol)) continue;
      entries.set(symbol, {
        symbol,
        title: holdingTitle(holding),
        name: joinParts(holding.label ? holding.displayTicker : null, formatShortExpiry(holding.optionMeta?.expiry), formatCompactMoney(holding.value)),
        badge: holding.assetType === "stock" ? "Owned" : holding.optionMeta ? "Option" : "Warrant",
        words: searchWords(holding.ticker, holding.displayTicker, holding.yahooSymbol, holding.label, optionWords(holding.optionMeta)),
      });
    }
    for (const watch of state.watchlistItems) {
      const symbol = watch.symbol.toUpperCase();
      if (entries.has(symbol)) continue;
      const snapName = state.snapshots.get(symbol)?.name;
      entries.set(symbol, {
        symbol,
        title: watch.label || symbol,
        name: joinParts(watch.label ? symbol : null, snapName !== symbol ? snapName : null),
        badge: "Watch",
        words: searchWords(symbol, watch.label, snapName),
      });
    }
    return [...entries.values()];
  }

  function searchLocal(query) {
    return localSearchEntries()
      .map((entry) => ({ entry, score: matchScore(entry.words, entry.title, query) }))
      .filter((match) => match.score !== null)
      .sort((first, second) => first.score - second.score || first.entry.title.localeCompare(second.entry.title))
      .slice(0, 6)
      .map((match) => match.entry);
  }

  function searchItems() {
    return [...state.searchLocal, ...state.searchRemote];
  }

  function openSearch() {
    closePopovers();
    closeMobileSidebar();
    $("search-overlay").classList.remove("hidden");
    $("global-search").focus();
    $("global-search").select();
    renderSearchDropdown();
  }

  function closeSearch() {
    $("search-overlay").classList.add("hidden");
    $("global-search").value = "";
    $("global-search").blur();
    state.searchLocal = [];
    state.searchRemote = [];
    state.searchIdx = -1;
    state.searchSeq++;
  }

  function pickSearchItem(item) {
    closeSearch();
    openTicker(item.symbol);
  }

  function renderSearchDropdown(pending = false) {
    const box = $("search-results");
    const query = $("global-search").value.trim();
    if (!query) {
      box.innerHTML = `<div class="search-empty">Type a ticker, a label or an option like <b>NVDA C300</b>.</div>`;
      return;
    }
    const itemHtml = (item, idx) => `
      <button class="search-item ${idx === state.searchIdx ? "selected" : ""}" data-search-idx="${idx}">
        <div class="search-item-left">
          <div class="search-item-sym">${escapeHtml(item.title)}</div>
          ${item.name ? `<div class="search-item-name">${escapeHtml(item.name)}</div>` : ""}
        </div>
        <span class="search-item-right">
          ${item.meta ? `<span class="search-item-meta">${escapeHtml(item.meta)}</span>` : ""}
          ${item.badge ? `<span class="badge">${escapeHtml(item.badge)}</span>` : ""}
        </span>
      </button>`;
    let html = "";
    if (state.searchLocal.length) {
      html += `<div class="search-group">Your tickers</div>${state.searchLocal.map(itemHtml).join("")}`;
    }
    if (state.searchRemote.length) {
      html += `<div class="search-group">Markets</div>${state.searchRemote.map((item, idx) => itemHtml(item, idx + state.searchLocal.length)).join("")}`;
    }
    if (!html) html = `<div class="search-empty">${pending ? "Searching…" : `No results for “${escapeHtml(query)}”. Press Enter to open it anyway.`}</div>`;
    box.innerHTML = html;
    box.querySelectorAll(".search-item").forEach((el) => {
      el.addEventListener("mousedown", (event) => {
        event.preventDefault();
        const item = searchItems()[Number(el.dataset.searchIdx)];
        if (item) pickSearchItem(item);
      });
    });
    box.querySelector(".search-item.selected")?.scrollIntoView({ block: "nearest" });
  }

  let searchDebounce = null;
  function bindSearch() {
    const input = $("global-search");
    input.addEventListener("input", () => {
      const query = input.value.trim();
      clearTimeout(searchDebounce);
      if (!query) {
        state.searchLocal = [];
        state.searchRemote = [];
        state.searchIdx = -1;
        renderSearchDropdown();
        return;
      }
      state.searchLocal = searchLocal(query);
      state.searchRemote = [];
      state.searchIdx = state.searchLocal.length ? 0 : -1;
      renderSearchDropdown(true);
      const seq = ++state.searchSeq;
      searchDebounce = setTimeout(async () => {
        try {
          const data = await api(`/api/tickers/search?q=${encodeURIComponent(query)}`);
          if (seq !== state.searchSeq) return;
          const localSymbols = new Set(state.searchLocal.map((item) => item.symbol));
          state.searchRemote = (data.results || [])
            .filter((result) => !localSymbols.has(result.symbol.toUpperCase()))
            .slice(0, 8)
            .map((result) => ({
              symbol: result.symbol,
              title: result.symbol,
              name: result.name,
              meta: result.exchange,
              badge: result.quoteType,
            }));
        } catch {
          state.searchRemote = [];
        }
        if (seq !== state.searchSeq) return;
        if (state.searchIdx < 0 && state.searchRemote.length) state.searchIdx = 0;
        renderSearchDropdown();
      }, 180);
    });

    input.addEventListener("keydown", (event) => {
      const items = searchItems();
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (!items.length) return;
        state.searchIdx = event.key === "ArrowDown"
          ? (state.searchIdx + 1) % items.length
          : (state.searchIdx - 1 + items.length) % items.length;
        renderSearchDropdown();
      } else if (event.key === "Enter") {
        event.preventDefault();
        const picked = items[state.searchIdx] ?? (input.value.trim() ? { symbol: input.value.trim() } : null);
        if (picked) pickSearchItem(picked);
      } else if (event.key === "Escape") {
        closeSearch();
      }
    });

    $("search-overlay").addEventListener("pointerdown", (event) => {
      if (event.target === event.currentTarget) closeSearch();
    });
    $("search-open").addEventListener("click", openSearch);
    $("search-open-mobile").addEventListener("click", openSearch);

    window.addEventListener("keydown", (event) => {
      if ($("comparison-save-dialog").open) return;
      if (event.key === "Escape") closePopovers();
      if ((event.key === "/" || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k")) &&
        !["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName)) {
        event.preventDefault();
        openSearch();
      }
    });
  }

  function closeMobileSidebar() {
    $("tickers-sidebar").classList.remove("open");
    $("sidebar-scrim").classList.add("hidden");
  }

  function bindSegment(groupId, onSelect) {
    const buttons = document.querySelectorAll(`#${groupId} .seg-btn, #${groupId} .r-btn, #${groupId} .u-tab`);
    buttons.forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.disabled) return;
        for (const other of buttons) other.classList.toggle("active", other === btn);
        onSelect(btn);
      });
    });
  }

  function bindToggle(id, key, render) {
    $(id).addEventListener("click", (event) => {
      state[key] = !state[key];
      event.currentTarget.classList.toggle("active", state[key]);
      render();
    });
  }

  function bindEvents() {
    bindSearch();
    $("refresh-btn").addEventListener("click", () => refreshAll(true));
    window.addEventListener("popstate", applyRoute);
    document.addEventListener("visibilitychange", () => {
      refreshMarket();
      refreshPortfolio();
    });
    for (const id of ["brand-home", "portfolio-home", "portfolio-home-mobile"]) {
      $(id).addEventListener("click", () => {
        closeMobileSidebar();
        switchMainView("personal");
      });
    }
    $("comparison-home").addEventListener("click", () => {
      closeMobileSidebar();
      switchMainView("comparison");
    });
    $("comparison-star").addEventListener("click", () => {
      if (!state.comparisonName) {
        $("comparison-name-input").value = "";
        $("comparison-save-dialog").showModal();
        return;
      }
      state.comparisonName = "";
      updateComparison();
    });
    $("comparison-save-cancel").addEventListener("click", () => $("comparison-save-dialog").close());
    $("comparison-save-form").addEventListener("submit", (event) => {
      event.preventDefault();
      const input = $("comparison-name-input");
      const name = input.value.trim();
      if (!name) {
        input.value = "";
        input.reportValidity();
        return;
      }
      state.comparisonName = name;
      updateComparison();
      $("comparison-save-dialog").close();
    });
    const applyComparisonSettings = () => {
      updateComparison();
      renderComparisonChart(state.tickerRange);
    };
    bindToggle("comparison-align", "comparisonAlign", applyComparisonSettings);
    bindToggle("comparison-fill", "comparisonFill", applyComparisonSettings);
    $("comparison-portfolio").addEventListener("click", () => {
      togglePortfolioComparison("", "all");
      if (state.comparison.size) loadComparisonView({ positions: false });
      else switchMainView("personal");
    });
    $("personal-compare-btn").addEventListener("click", () => {
      togglePortfolioComparison();
    });
    $("broker-status").addEventListener("click", (event) => openPopover("broker-popover", event.currentTarget, renderBrokerPopover));
    $("broker-status-mobile").addEventListener("click", (event) => openPopover("broker-popover", event.currentTarget, renderBrokerPopover));
    $("account-btn").addEventListener("click", (event) => openPopover("account-popover", event.currentTarget, renderAccountPopover));
    document.addEventListener("pointerdown", (event) => {
      if (event.target.closest(".popover, #broker-status, #broker-status-mobile, #account-btn")) return;
      closePopovers();
    });

    $("sidebar-toggle").addEventListener("click", () => {
      const open = $("tickers-sidebar").classList.toggle("open");
      $("sidebar-scrim").classList.toggle("hidden", !open);
    });
    $("sidebar-scrim").addEventListener("click", closeMobileSidebar);


    bindSegment("sidebar-tabs", (btn) => {
      state.panelTab = btn.dataset.panelTab;
      state.panelTabChosen = true;
      renderTickersSidebar();
    });
    dropdowns.sort = createDropdown($("sidebar-sort"), {
      options: [
        { value: "daily", label: "Daily %" },
        { value: "value", label: "Size" },
        { value: "alpha", label: "A–Z" },
      ],
      value: state.panelSort,
      onChange: (value) => {
        state.panelSort = value;
        renderTickersSidebar();
      },
    });
    $("sidebar-filter").addEventListener("input", (event) => {
      state.panelFilter = event.target.value;
      renderTickersSidebar();
    });

    bindSegment("personal-section-tabs", (btn) => setPersonalSection(btn.dataset.section));
    bindSegment("personal-unit-group", (btn) => {
      state.personalUnit = btn.dataset.unit;
      renderPersonalChart();
    });
    bindSegment("positions-range-group", (btn) => {
      state.positionsRange = btn.dataset.hrange;
      renderPositions();
    });
    bindSegment("personal-range-group", (btn) => {
      state.personalRange = btn.dataset.prange;
      renderPersonalChart();
    });

    dropdowns.benchmark = createDropdown($("personal-benchmark"), {
      options: BENCHMARK_PRESETS,
      value: state.personalBenchmark,
      format: (value) => BENCHMARK_PRESETS.find((option) => option.value === value)?.label ?? `vs ${value}`,
      search: {
        placeholder: "Any ticker…",
        groupTitle: "Tickers",
        query: async (text) => {
          const local = searchLocal(text).filter((entry) => !OCC_PATTERN.test(entry.symbol));
          const remote = await api(`/api/tickers/search?q=${encodeURIComponent(text)}`).then((data) => data.results || []).catch(() => []);
          const seen = new Set();
          return [
            ...local.map((entry) => ({ value: entry.symbol, label: entry.symbol, hint: entry.title !== entry.symbol ? entry.title : entry.badge })),
            ...remote.map((result) => ({ value: result.symbol.toUpperCase(), label: result.symbol, hint: result.name })),
          ].filter((option) => !seen.has(option.value) && seen.add(option.value)).slice(0, 10);
        },
      },
      onChange: (value) => {
        state.personalBenchmark = value;
        localStorage.setItem("eyri_benchmark", value);
        loadPersonalChart();
      },
    });
    dropdowns.filter = createDropdown($("personal-filter"), {
      options: [
        { value: "all", label: "All assets" },
        { value: "stocks", label: "Stocks" },
        { value: "options", label: "Options" },
      ],
      value: state.personalFilter,
      onChange: (value) => {
        state.personalFilter = value;
        renderComparisonSummary();
        loadOverview();
        loadPersonalChart();
      },
    });
    dropdowns.bucket = createDropdown($("personal-bucket"), {
      options: [{ value: "", label: "Default portfolio" }],
      value: state.personalBucket,
      onChange: (value) => {
        state.personalBucket = value;
        renderComparisonSummary();
        loadOverview();
        loadPersonalChart();
      },
    });

    bindToggle("personal-toggle-kp", "personalShowKp", renderPersonalChart);
    bindToggle("personal-toggle-buys", "personalShowBuys", renderPersonalChart);
    bindToggle("personal-toggle-sells", "personalShowSells", renderPersonalChart);

    $("ticker-watch-btn").addEventListener("click", () => {
      if (state.tickerData?.symbol) toggleWatchlist(state.tickerData.symbol);
    });
    $("ticker-compare-btn").addEventListener("click", () => {
      const chart = state.tickerData;
      toggleComparison(state.activeSymbol, chart?.symbol, chart?.name);
    });
    $("ticker-holdings-list").addEventListener("click", (event) => {
      const button = event.target.closest("[data-compare-holding]");
      if (button) {
        const ticker = button.dataset.compareHolding;
        const holding = state.tickerHoldings?.holdings.find(({ symbol }) => symbol === ticker);
        toggleComparison(ticker, ticker, holding?.name);
      }
      const link = event.target.closest("[data-open-holding]");
      if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      const stage = link.closest(".stage");
      openTicker(link.dataset.openHolding);
      stage.scrollTop = 0;
    });
    $("ticker-holdings-actions").addEventListener("click", (event) => {
      const button = event.target.closest("[data-load-holdings]");
      if (button) showMoreTickerHoldings(state.tickerHoldings, Number(button.dataset.loadHoldings));
    });
    bindSegment("ticker-range-group", (btn) => {
      state.tickerRange = btn.dataset.trange;
      if (state.mainView === "comparison") loadComparisonView({ positions: false });
      else loadTickerView(state.activeSymbol);
    });
    bindToggle("ticker-toggle-kp", "tickerShowKp", renderTickerView);
    bindToggle("ticker-toggle-ext", "tickerShowExt", renderTickerView);
    bindToggle("ticker-toggle-trades", "tickerShowTrades", renderTickerView);
  }

  bindEvents();
  boot();
})();
