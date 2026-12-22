(() => {
  "use strict";

  const HISTORY_LEN = 30;
  const state = {
    view: "overview",
    staticData: null,
    liveData: null,
    unit: localStorage.getItem("sysinfo_unit") || "C",
    theme: localStorage.getItem("sysinfo_theme") || "light",
    hideIds: false,
    paused: false,
    intervalMs: 2000,
    search: "",
    procSort: { key: "cpu_pct", dir: "desc" },
    timer: null,
    history: {
      cpu: [],
      gpu: [],
      mem: [],
      tempC: [],
      rx: [],
      tx: [],
    },
  };

  // DOM helpers
  const $ = (sel) => document.querySelector(sel);
  const contentEl = $("#content");

  function esc(val) {
    if (val === null || val === undefined) return "—";
    return String(val)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showToast(msg) {
    const t = $("#toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => t.classList.remove("show"), 1800);
  }

  function fmtBytes(bytes, decimals = 1) {
    if (bytes === null || bytes === undefined || isNaN(bytes)) return "—";
    if (bytes === 0) return "0 B";
    const k = 1024;
    const units = ["B", "KB", "MB", "GB", "TB"];
    const i = Math.min(units.length - 1, Math.floor(Math.log(Math.abs(bytes)) / Math.log(k)));
    return `${(bytes / Math.pow(k, i)).toFixed(i === 0 ? 0 : decimals)} ${units[i]}`;
  }

  function fmtBytesDecimal(bytes, decimals = 1) {
    if (bytes === null || bytes === undefined || isNaN(bytes)) return "—";
    if (bytes === 0) return "0 B";
    const k = 1000;
    const units = ["B", "KB", "MB", "GB", "TB"];
    const i = Math.min(units.length - 1, Math.floor(Math.log(Math.abs(bytes)) / Math.log(k)));
    return `${(bytes / Math.pow(k, i)).toFixed(i === 0 ? 0 : decimals)} ${units[i]}`;
  }

  function fmtRate(bps) {
    if (bps === null || bps === undefined || isNaN(bps)) return "—";
    if (bps < 1024) return `${bps.toFixed(0)} B/s`;
    if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
    return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
  }

  function fmtTemp(c) {
    if (c === null || c === undefined || isNaN(c)) return "—";
    if (state.unit === "F") {
      return `${((c * 9) / 5 + 32).toFixed(1)} °F`;
    }
    return `${Number(c).toFixed(1)} °C`;
  }

  function fmtUptime(sec) {
    if (!sec && sec !== 0) return "—";
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const parts = [];
    if (d) parts.push(`${d}d`);
    if (h || d) parts.push(`${h}h`);
    parts.push(`${m}m`);
    return parts.join(" ");
  }

  function fmtCache(bytes) {
    if (!bytes) return "—";
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
    return `${(bytes / 1024).toFixed(0)} KB`;
  }

  function pushHist(key, val) {
    if (val === null || val === undefined || isNaN(val)) return;
    const arr = state.history[key];
    arr.push(Number(val));
    if (arr.length > HISTORY_LEN) arr.shift();
  }

  function sparklineSvg(data, color, minV = 0, maxV = 100) {
    const w = 180, h = 36, pad = 2;
    if (!data || data.length < 2) {
      return `<svg class="sparkline" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
        <line x1="0" y1="${h - 4}" x2="${w}" y2="${h - 4}" stroke="var(--border)" stroke-width="1.5" stroke-dasharray="3 3"/>
      </svg>`;
    }
    const lo = minV !== null ? minV : Math.min(...data);
    let hi = maxV !== null ? maxV : Math.max(...data);
    if (hi <= lo) hi = lo + 1;
    const pts = data.map((v, idx) => {
      const x = (idx / (HISTORY_LEN - 1)) * w;
      const offsetX = w - ((data.length - 1) / (HISTORY_LEN - 1)) * w + x;
      const norm = Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
      const y = h - pad - norm * (h - pad * 2);
      return `${offsetX.toFixed(1)},${y.toFixed(1)}`;
    });
    const lastPt = pts[pts.length - 1].split(",");
    const firstPt = pts[0].split(",");
    const areaPath = `M ${firstPt[0]},${h} L ${pts.join(" L ")} L ${lastPt[0]},${h} Z`;
    return `<svg class="sparkline" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
      <path d="${areaPath}" fill="${color}" fill-opacity="0.14"/>
      <polyline fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${pts.join(" ")}"/>
    </svg>`;
  }

  function copyIcon() {
    return `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
  }

  function kvRow(label, value, opts = {}) {
    const { mono = false, copy = false, secret = false, badge = null } = opts;
    const display = value === null || value === undefined || value === "" ? "—" : value;
    const cls = ["kv-val"];
    if (mono) cls.push("mono");
    if (secret && state.hideIds && display !== "—") cls.push("masked");
    const copyHtml = copy && display !== "—"
      ? `<button class="copy-btn" data-copy="${esc(display)}" title="Copy ${esc(label)}">${copyIcon()}</button>`
      : "";
    const valHtml = badge
      ? `<span class="chip ${badge}">${esc(display)}</span>`
      : `<span>${esc(display)}</span>`;
    return `<div class="kv-row">
      <div class="kv-key">${esc(label)}</div>
      <div class="${cls.join(" ")}">${valHtml}${copyHtml}</div>
    </div>`;
  }

  function kvCard(title, rows, sub = "") {
    return `<section class="card">
      <div class="card-header">
        <h2 class="card-title">${esc(title)}</h2>
        ${sub ? `<span class="card-sub">${esc(sub)}</span>` : ""}
      </div>
      <div class="kv-list">${rows.join("")}</div>
    </section>`;
  }

  // ---- View Renderers ----

  function renderOverview(s, l) {
    const hw = s.hardware || {};
    const os = s.os || {};
    const cpu = l.cpu || {};
    const gpu = l.gpu || {};
    const mem = l.memory || {};
    const batt = l.battery || {};
    const disks = l.disks || [];
    const dataDisk = disks.find((d) => d.mount === "/System/Volumes/Data") || disks.find((d) => d.mount === "/") || disks[0];
    const freePct = dataDisk ? (100 - dataDisk.used_pct).toFixed(1) : null;
    const tempColor = batt.temperature_c >= 42 ? "var(--rose)" : batt.temperature_c >= 36 ? "var(--amber)" : "var(--green)";
    const storageTone = dataDisk && dataDisk.used_pct >= 88 ? "var(--rose)" : dataDisk && dataDisk.used_pct >= 75 ? "var(--amber)" : "var(--green)";

    const hero = `
      <div class="hero">
        <div class="hero-left">
          <div class="hero-badge-icon">
            <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="12" rx="2"/><line x1="2" y1="20" x2="22" y2="20"/></svg>
          </div>
          <div>
            <h1 class="hero-title">${esc(hw.model_name || "Mac")} <span style="color:var(--text-muted);font-weight:500;">· ${esc(hw.chip || "")}</span></h1>
            <div class="hero-meta">
              <span class="chip blue">${esc(hw.model_identifier)}</span>
              <span class="chip">${esc(s.cpu?.total_cores || "—")} CPU Cores</span>
              <span class="chip">${esc(s.gpu?.cores || "—")} GPU Cores</span>
              <span class="chip">${esc(hw.memory || "—")} RAM</span>
              <span class="chip green">${esc(os.product_name)} ${esc(os.product_version)}</span>
            </div>
          </div>
        </div>
        <div class="hero-right">
          <div class="hero-stat">
            <div class="hero-stat-label">Uptime</div>
            <div class="hero-stat-val">${esc(fmtUptime(cpu.uptime_seconds))}</div>
          </div>
          <div class="hero-stat">
            <div class="hero-stat-label">Battery</div>
            <div class="hero-stat-val">${batt.percent ?? "—"}% · ${esc(batt.power_source || "—")}</div>
          </div>
          <div class="hero-stat">
            <div class="hero-stat-label">Thermal State</div>
            <div class="hero-stat-val" style="color:var(--green)">${esc(l.thermals?.thermal_warning === "None" ? "Normal" : (l.thermals?.thermal_warning || "Normal"))}</div>
          </div>
        </div>
      </div>`;

    const kpis = `
      <div class="kpi-grid">
        <div class="kpi-card" data-jump="cpu">
          <div class="kpi-top"><span class="kpi-label">CPU Usage</span><span class="kpi-dot" style="background:var(--accent)"></span></div>
          <div class="kpi-value">${cpu.total_pct !== null && cpu.total_pct !== undefined ? `${cpu.total_pct}%` : "—"}</div>
          ${sparklineSvg(state.history.cpu, "#2563eb", 0, 100)}
          <div class="kpi-foot"><span>User ${cpu.user_pct ?? "—"}% · Sys ${cpu.sys_pct ?? "—"}%</span><span>Load ${(cpu.load_avg || [])[0] ?? "—"}</span></div>
        </div>

        <div class="kpi-card" data-jump="gpu">
          <div class="kpi-top"><span class="kpi-label">GPU Utilization</span><span class="kpi-dot" style="background:var(--indigo)"></span></div>
          <div class="kpi-value">${gpu.device_utilization_pct ?? "—"}%</div>
          ${sparklineSvg(state.history.gpu, "#4f46e5", 0, 100)}
          <div class="kpi-foot"><span>Renderer ${gpu.renderer_utilization_pct ?? "—"}%</span><span>${fmtBytes(gpu.in_use_memory_bytes)} used</span></div>
        </div>

        <div class="kpi-card" data-jump="memory">
          <div class="kpi-top"><span class="kpi-label">Memory Used</span><span class="kpi-dot" style="background:#0891b2"></span></div>
          <div class="kpi-value">${mem.used_pct ?? "—"}%</div>
          ${sparklineSvg(state.history.mem, "#0891b2", 0, 100)}
          <div class="kpi-foot"><span>${fmtBytes(mem.used_bytes)} / ${fmtBytes(mem.total_bytes, 0)}</span><span>${esc(mem.pressure || "Nominal")}</span></div>
        </div>

        <div class="kpi-card" data-jump="thermals">
          <div class="kpi-top"><span class="kpi-label">Battery Temp</span><span class="kpi-dot" style="background:${tempColor}"></span></div>
          <div class="kpi-value">${fmtTemp(batt.temperature_c)}</div>
          ${sparklineSvg(state.history.tempC, batt.temperature_c >= 42 ? "#e11d48" : "#d97706", 20, 50)}
          <div class="kpi-foot"><span>Load ${batt.system_load_w ?? "—"} W</span><span>${batt.voltage_v ?? "—"} V</span></div>
        </div>

        <div class="kpi-card" data-jump="storage">
          <div class="kpi-top"><span class="kpi-label">Storage Free</span><span class="kpi-dot" style="background:${storageTone}"></span></div>
          <div class="kpi-value">${dataDisk ? fmtBytesDecimal(dataDisk.avail_bytes) : "—"}</div>
          <div class="bar-track" style="margin:13px 0">
            <div class="bar-fill" style="width:${dataDisk ? dataDisk.used_pct : 0}%;background:${storageTone}"></div>
          </div>
          <div class="kpi-foot"><span>${freePct ?? "—"}% free</span><span>of ${dataDisk ? fmtBytesDecimal(dataDisk.total_bytes, 0) : "—"}</span></div>
        </div>
      </div>`;

    const netCard = `
      <section class="card">
        <div class="card-header">
          <h2 class="card-title">Live Network Throughput</h2>
          <span class="card-sub">Down ${fmtRate(l.network?.total_rx_bps)} · Up ${fmtRate(l.network?.total_tx_bps)}</span>
        </div>
        <div class="grid-2" style="margin-bottom:0">
          <div>
            <div style="font-size:12px;color:var(--text-muted);margin-bottom:4px;">Download (Rx)</div>
            ${sparklineSvg(state.history.rx, "#059669", 0, null)}
          </div>
          <div>
            <div style="font-size:12px;color:var(--text-muted);margin-bottom:4px;">Upload (Tx)</div>
            ${sparklineSvg(state.history.tx, "#2563eb", 0, null)}
          </div>
        </div>
      </section>`;

    const quickSpecs = `
      <div class="grid-2">
        ${kvCard("Hardware Summary", [
          kvRow("Model Name", hw.model_name),
          kvRow("Model Identifier", hw.model_identifier, { mono: true }),
          kvRow("Model Number", hw.model_number, { mono: true }),
          kvRow("Chip", hw.chip),
          kvRow("Memory", `${hw.memory} ${s.memory?.dimm_type || ""} (${s.memory?.manufacturer || "—"})`.trim()),
          kvRow("Internal SSD", s.nvme?.["Model Number"] || "—"),
          kvRow("Serial Number", hw.serial_number, { mono: true, copy: true, secret: true }),
        ])}
        ${kvCard("System & Power Snapshot", [
          kvRow("macOS Version", `${os.product_name} ${os.product_version} (${os.build_version})`),
          kvRow("Architecture", os.architecture, { mono: true }),
          kvRow("Hostname", os.computer_name),
          kvRow("Battery Health", batt.health_percent !== null ? `${batt.health_percent}%` : "—", { badge: batt.health_percent >= 80 ? "green" : "amber" }),
          kvRow("Cycle Count", batt.cycle_count ? `${batt.cycle_count} / ${batt.design_cycle_count}` : "—"),
          kvRow("System Power Draw", batt.system_load_w !== null ? `${batt.system_load_w} W` : "—"),
          kvRow("Thermal Warning", l.thermals?.thermal_warning || "None", { badge: l.thermals?.thermal_warning === "None" ? "green" : "amber" }),
        ])}
      </div>`;

    return hero + kpis + netCard + quickSpecs;
  }

  function renderThermals(s, l) {
    const b = l.battery || {};
    const t = l.thermals || {};
    const minT = b.lifetime_temp_min_c ?? 0;
    const maxT = b.lifetime_temp_max_c ?? 50;
    const curT = b.temperature_c ?? 25;
    const pct = Math.max(0, Math.min(100, ((curT - 0) / 55) * 100));

    return `
      <div class="page-header">
        <div>
          <h1 class="page-title">Thermals &amp; Power</h1>
          <p class="page-subtitle">Live temperature readings, power draw, battery telemetry, and thermal warning states</p>
        </div>
      </div>

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-top"><span class="kpi-label">Battery Temperature</span><span class="kpi-dot" style="background:var(--amber)"></span></div>
          <div class="kpi-value">${fmtTemp(b.temperature_c)}</div>
          ${sparklineSvg(state.history.tempC, "#d97706", 20, 50)}
          <div class="kpi-foot"><span>Virtual ${fmtTemp(b.virtual_temperature_c)}</span><span>Live sensor</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-top"><span class="kpi-label">System Load</span><span class="kpi-dot" style="background:var(--accent)"></span></div>
          <div class="kpi-value">${b.system_load_w ?? "—"} W</div>
          <div class="kpi-foot"><span>Battery ${b.battery_power_w ?? "—"} W</span><span>In ${b.system_power_in_w ?? "—"} W</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-top"><span class="kpi-label">Battery Charge</span><span class="kpi-dot" style="background:var(--green)"></span></div>
          <div class="kpi-value">${b.percent ?? "—"}%</div>
          <div class="bar-track" style="margin:8px 0"><div class="bar-fill" style="width:${b.percent ?? 0}%;background:var(--green)"></div></div>
          <div class="kpi-foot"><span>${esc(b.power_source || "—")}</span><span>${esc(b.time_remaining || (b.is_charging ? "Charging" : "—"))}</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-top"><span class="kpi-label">Battery Health</span><span class="kpi-dot" style="background:var(--indigo)"></span></div>
          <div class="kpi-value">${b.health_percent ?? "—"}%</div>
          <div class="bar-track" style="margin:8px 0"><div class="bar-fill" style="width:${b.health_percent ?? 0}%;background:var(--indigo)"></div></div>
          <div class="kpi-foot"><span>Cycle ${b.cycle_count ?? "—"} / ${b.design_cycle_count ?? 1000}</span><span>Nominal ${b.nominal_health_percent ?? "—"}%</span></div>
        </div>
      </div>

      <section class="card">
        <div class="card-header">
          <h2 class="card-title">Thermal Envelope (Lifetime Recorded Range)</h2>
          <span class="chip ${t.thermal_warning === "None" ? "green" : "amber"}">Warning: ${esc(t.thermal_warning || "None")}</span>
        </div>
        <div class="thermal-range">
          <div style="display:flex;justify-content:space-between;font-size:13px;font-weight:600">
            <span>Current: ${fmtTemp(curT)}</span>
            <span>Lifetime Avg: ${fmtTemp(b.lifetime_temp_avg_c)}</span>
          </div>
          <div class="thermal-track">
            <div class="thermal-marker" style="left:${pct.toFixed(1)}%" title="Current ${fmtTemp(curT)}"></div>
          </div>
          <div class="thermal-labels">
            <span>Min Recorded: ${fmtTemp(minT)}</span>
            <span>0–55 °C Scale</span>
            <span>Max Recorded: ${fmtTemp(maxT)}</span>
          </div>
        </div>
        <div class="callout">
          <span><strong>Sensor Note:</strong> macOS exposes live battery temperature, virtual pack temperature, power telemetry, and thermal warning states without elevated privileges. Individual Apple Silicon SoC die core temperatures require root-level <code>powermetrics</code> or private SMC entitlements.</span>
        </div>
      </section>

      <div class="grid-2">
        ${kvCard("Battery Details", [
          kvRow("Power Source", b.power_source),
          kvRow("Charging", b.is_charging ? "Yes" : "No"),
          kvRow("Time Remaining", b.time_remaining || "—"),
          kvRow("Current Capacity", b.current_capacity_mah ? `${b.current_capacity_mah} mAh` : "—"),
          kvRow("Full Charge Capacity", b.max_capacity_mah ? `${b.max_capacity_mah} mAh` : "—"),
          kvRow("Nominal Capacity", b.nominal_capacity_mah ? `${b.nominal_capacity_mah} mAh` : "—"),
          kvRow("Design Capacity", b.design_capacity_mah ? `${b.design_capacity_mah} mAh` : "—"),
          kvRow("Cycle Count", b.cycle_count ? `${b.cycle_count} / ${b.design_cycle_count}` : "—"),
          kvRow("Battery Serial", b.serial, { mono: true, copy: true, secret: true }),
        ])}
        ${kvCard("Electrical & Thermal Status", [
          kvRow("Pack Voltage", b.voltage_v ? `${b.voltage_v} V` : "—"),
          kvRow("Instant Amperage", b.amperage_ma !== null ? `${b.amperage_ma} mA` : "—"),
          kvRow("Min / Max Pack Voltage", b.min_pack_voltage_v && b.max_pack_voltage_v ? `${b.min_pack_voltage_v} V – ${b.max_pack_voltage_v} V` : "—"),
          kvRow("Max Charge Current", b.max_charge_current_ma ? `${b.max_charge_current_ma} mA` : "—"),
          kvRow("Max Discharge Current", b.max_discharge_current_ma !== null ? `${b.max_discharge_current_ma} mA` : "—"),
          kvRow("Thermal Warning Level", t.thermal_warning || "None", { badge: t.thermal_warning === "None" ? "green" : "amber" }),
          kvRow("Performance Warning", t.performance_warning || "None", { badge: t.performance_warning === "None" ? "green" : "amber" }),
          kvRow("CPU Power Status", t.cpu_power_status || "Normal", { badge: "green" }),
        ])}
      </div>`;
  }

  function renderCPU(s, l) {
    const c = s.cpu || {};
    const live = l.cpu || {};
    const p0 = c.perf_level0 || {};
    const p1 = c.perf_level1 || {};
    const loads = live.load_avg || [];

    const pPills = Array.from({ length: p0.cores || 0 }, (_, i) => `<div class="core-pill perf">P${i}</div>`).join("");
    const ePills = Array.from({ length: p1.cores || 0 }, (_, i) => `<div class="core-pill eff">E${i}</div>`).join("");

    return `
      <div class="page-header">
        <div>
          <h1 class="page-title">Processor (CPU)</h1>
          <p class="page-subtitle">${esc(c.brand)} · ${c.total_cores || "—"} cores (${p0.cores || 0} Performance, ${p1.cores || 0} Efficiency)</p>
        </div>
      </div>

      <div class="grid-2">
        <section class="card">
          <div class="card-header">
            <h2 class="card-title">Live Utilization</h2>
            <span class="card-sub">Total ${live.total_pct ?? "—"}%</span>
          </div>
          <div style="font-size:34px;font-weight:700;letter-spacing:-0.03em;margin-bottom:8px;">${live.total_pct ?? "—"}%</div>
          ${sparklineSvg(state.history.cpu, "#2563eb", 0, 100)}
          <div class="bar-track lg" style="margin-top:14px">
            <div class="bar-fill" style="width:${live.user_pct || 0}%;background:var(--accent)"></div>
            <div class="bar-fill" style="width:${live.sys_pct || 0}%;background:var(--rose)"></div>
          </div>
          <div class="legend">
            <span class="legend-item"><span class="legend-swatch" style="background:var(--accent)"></span>User ${live.user_pct ?? "—"}%</span>
            <span class="legend-item"><span class="legend-swatch" style="background:var(--rose)"></span>System ${live.sys_pct ?? "—"}%</span>
            <span class="legend-item"><span class="legend-swatch" style="background:var(--border-strong)"></span>Idle ${live.idle_pct ?? "—"}%</span>
          </div>
        </section>

        ${kvCard("Load & Scheduling", [
          kvRow("Processor Brand", c.brand),
          kvRow("Architecture", s.os?.architecture, { mono: true }),
          kvRow("Physical / Logical Cores", `${c.physical_cores || "—"} / ${c.logical_cores || "—"}`),
          kvRow("Load Average (1m / 5m / 15m)", loads.length ? loads.join("  ·  ") : "—", { mono: true }),
          kvRow("Uptime", fmtUptime(live.uptime_seconds)),
          kvRow("Last Boot Time", live.boot_iso || "—", { mono: true }),
        ])}
      </div>

      <section class="card">
        <div class="card-header">
          <h2 class="card-title">Core Topology &amp; Cache Hierarchy</h2>
          <span class="card-sub">Hybrid Apple Silicon Clusters</span>
        </div>
        <div class="core-cluster-grid">
          <div class="core-box">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <strong>${esc(p0.name || "Performance")} Cluster</strong>
              <span class="chip blue">${p0.cores || 0} Cores</span>
            </div>
            <div class="core-pills">${pPills}</div>
            <div class="kv-list" style="margin-top:12px">
              ${kvRow("L1 Instruction Cache", fmtCache(p0.l1i_bytes))}
              ${kvRow("L1 Data Cache", fmtCache(p0.l1d_bytes))}
              ${kvRow("Shared L2 Cache", fmtCache(p0.l2_bytes))}
            </div>
          </div>
          <div class="core-box">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <strong>${esc(p1.name || "Efficiency")} Cluster</strong>
              <span class="chip green">${p1.cores || 0} Cores</span>
            </div>
            <div class="core-pills">${ePills}</div>
            <div class="kv-list" style="margin-top:12px">
              ${kvRow("L1 Instruction Cache", fmtCache(p1.l1i_bytes))}
              ${kvRow("L1 Data Cache", fmtCache(p1.l1d_bytes))}
              ${kvRow("Shared L2 Cache", fmtCache(p1.l2_bytes))}
            </div>
          </div>
        </div>
      </section>`;
  }

  function renderGPU(s, l) {
    const g = s.gpu || {};
    const live = l.gpu || {};
    const displays = g.displays || [];

    const displayCards = displays.map((d) => kvCard(`Display: ${d._name || "Display"}`, [
      kvRow("Type", d.spdisplays_display_type || "—"),
      kvRow("Resolution", d._spdisplays_pixels || d.spdisplays_resolution || "—"),
      kvRow("Main Display", d.spdisplays_main === "spdisplays_yes" ? "Yes" : "No"),
      kvRow("Online", d.spdisplays_online === "spdisplays_yes" ? "Yes" : "No", { badge: "green" }),
      kvRow("Mirroring", d.spdisplays_mirror === "spdisplays_on" ? "On" : "Off"),
      kvRow("Auto Brightness", d.spdisplays_automatic_brightness === "spdisplays_yes" ? "Yes" : "No"),
      kvRow("Connection", d.spdisplays_connection_type || "—"),
    ]));

    return `
      <div class="page-header">
        <div>
          <h1 class="page-title">Graphics &amp; Display</h1>
          <p class="page-subtitle">${esc(g.model || "GPU")} · ${esc(g.cores || "—")} Cores · ${esc(g.metal_support || "")}</p>
        </div>
      </div>

      <div class="grid-2">
        <section class="card">
          <div class="card-header">
            <h2 class="card-title">Live GPU Utilization</h2>
            <span class="card-sub">Device ${live.device_utilization_pct ?? "—"}%</span>
          </div>
          <div style="font-size:34px;font-weight:700;letter-spacing:-0.03em;margin-bottom:8px;">${live.device_utilization_pct ?? "—"}%</div>
          ${sparklineSvg(state.history.gpu, "#4f46e5", 0, 100)}
          <div class="kv-list" style="margin-top:14px">
            ${kvRow("Renderer Utilization", live.renderer_utilization_pct !== null ? `${live.renderer_utilization_pct}%` : "—")}
            ${kvRow("Tiler Utilization", live.tiler_utilization_pct !== null ? `${live.tiler_utilization_pct}%` : "—")}
            ${kvRow("In-Use System Memory", fmtBytes(live.in_use_memory_bytes))}
            ${kvRow("Allocated System Memory", fmtBytes(live.alloc_memory_bytes))}
          </div>
        </section>

        ${kvCard("GPU Specifications", [
          kvRow("Chipset Model", g.model || live.model),
          kvRow("Total Cores", g.cores),
          kvRow("Vendor", g.vendor),
          kvRow("Bus", g.bus),
          kvRow("Metal Support", g.metal_support, { badge: "indigo" }),
          kvRow("PB Size Allocated", fmtBytes(live.pb_size_bytes)),
          kvRow("GPU Recovery Count", live.recovery_count ?? 0),
        ])}
      </div>

      ${displayCards.length ? `<div class="grid-2">${displayCards.join("")}</div>` : ""}`;
  }

  function renderMemory(s, l) {
    const m = s.memory || {};
    const live = l.memory || {};
    const total = live.total_bytes || m.total_bytes || 1;
    const pct = (b) => ((b || 0) / total) * 100;
    const pressureBadge = live.pressure === "Nominal" ? "green" : live.pressure === "Moderate" ? "amber" : "rose";

    return `
      <div class="page-header">
        <div>
          <h1 class="page-title">Memory (RAM)</h1>
          <p class="page-subtitle">${fmtBytes(total, 0)} Unified Memory · ${esc(m.dimm_type || "")} (${esc(m.manufacturer || "—")})</p>
        </div>
      </div>

      <section class="card">
        <div class="card-header">
          <h2 class="card-title">Memory Composition</h2>
          <span class="chip ${pressureBadge}">Pressure: ${esc(live.pressure || "Nominal")}</span>
        </div>
        <div style="display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:10px">
          <div><span style="font-size:32px;font-weight:700;letter-spacing:-0.03em">${fmtBytes(live.used_bytes)}</span> <span style="color:var(--text-muted)">used of ${fmtBytes(total, 0)} (${live.used_pct ?? "—"}%)</span></div>
          <span style="font-size:13px;color:var(--text-muted)">Free + Speculative: ${fmtBytes(live.free_bytes)}</span>
        </div>
        <div class="bar-track lg">
          <div class="bar-fill" style="width:${pct(live.active_bytes).toFixed(2)}%;background:#2563eb" title="Active"></div>
          <div class="bar-fill" style="width:${pct(live.wired_bytes).toFixed(2)}%;background:#4f46e5" title="Wired"></div>
          <div class="bar-fill" style="width:${pct(live.compressed_bytes).toFixed(2)}%;background:#d97706" title="Compressed"></div>
          <div class="bar-fill" style="width:${pct(live.inactive_bytes).toFixed(2)}%;background:#0891b2" title="Inactive / Cached"></div>
        </div>
        <div class="legend">
          <span class="legend-item"><span class="legend-swatch" style="background:#2563eb"></span>Active ${fmtBytes(live.active_bytes)}</span>
          <span class="legend-item"><span class="legend-swatch" style="background:#4f46e5"></span>Wired ${fmtBytes(live.wired_bytes)}</span>
          <span class="legend-item"><span class="legend-swatch" style="background:#d97706"></span>Compressed ${fmtBytes(live.compressed_bytes)}</span>
          <span class="legend-item"><span class="legend-swatch" style="background:#0891b2"></span>Inactive ${fmtBytes(live.inactive_bytes)}</span>
          <span class="legend-item"><span class="legend-swatch" style="background:var(--border-strong)"></span>Free ${fmtBytes(live.free_bytes)}</span>
        </div>
      </section>

      <div class="grid-2">
        ${kvCard("Hardware & Layout", [
          kvRow("Total Installed", fmtBytes(total, 0)),
          kvRow("Memory Type", m.dimm_type || "Unified LPDDR"),
          kvRow("Manufacturer", m.manufacturer || "—"),
          kvRow("Page Size", live.page_size ? `${live.page_size.toLocaleString()} bytes` : "—"),
          kvRow("Cached Files", fmtBytes(live.cached_bytes)),
          kvRow("Purgeable Memory", fmtBytes(live.purgeable_bytes)),
        ])}
        ${kvCard("Virtual Memory & Swap", [
          kvRow("Swap Total", live.swap?.total || "0.00M"),
          kvRow("Swap Used", live.swap?.used || "0.00M"),
          kvRow("Swap Free", live.swap?.free || "0.00M"),
          kvRow("Page Ins", (live.pageins ?? 0).toLocaleString()),
          kvRow("Page Outs", (live.pageouts ?? 0).toLocaleString()),
          kvRow("Swap Ins / Outs", `${(live.swapins ?? 0).toLocaleString()} / ${(live.swapouts ?? 0).toLocaleString()}`),
        ])}
      </div>`;
  }

  function renderStorage(s, l) {
    const nvme = s.nvme || {};
    const disks = l.disks || [];
    const volumes = s.storage || [];

    const mainDisk = disks.find((d) => d.mount === "/System/Volumes/Data") || disks[0];
    const warnHtml = mainDisk && mainDisk.used_pct >= 85
      ? `<div class="callout ${mainDisk.used_pct >= 92 ? "rose" : "amber"}">
          <span><strong>Storage Headroom Notice:</strong> Your primary data volume is <strong>${mainDisk.used_pct}% full</strong> (${fmtBytesDecimal(mainDisk.avail_bytes)} remaining). Keeping 15–20% free helps SSD wear leveling and macOS swap performance.</span>
        </div>`
      : "";

    const volumeCards = disks.map((d) => {
      const tone = d.used_pct >= 90 ? "var(--rose)" : d.used_pct >= 75 ? "var(--amber)" : "var(--green)";
      const match = volumes.find((v) => v.mount_point === d.mount);
      const name = match?._name || d.mount;
      return `<section class="card" style="margin-bottom:0">
        <div class="card-header">
          <h2 class="card-title">${esc(name)}</h2>
          <span class="chip" style="font-family:monospace">${esc(d.device)}</span>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:8px">
          <span style="font-size:20px;font-weight:700">${fmtBytesDecimal(d.avail_bytes)} <span style="font-size:13px;font-weight:500;color:var(--text-muted)">free</span></span>
          <span style="font-size:13px;color:var(--text-muted)">${d.used_pct}% used of ${fmtBytesDecimal(d.total_bytes)}</span>
        </div>
        <div class="bar-track lg"><div class="bar-fill" style="width:${d.used_pct}%;background:${tone}"></div></div>
        <div class="kv-list" style="margin-top:12px">
          ${kvRow("Mount Point", d.mount, { mono: true })}
          ${kvRow("File System", match?.file_system || "—")}
          ${kvRow("Writable", match?.writable === "yes" ? "Yes" : (match?.writable === "no" ? "No (Read-Only)" : "—"))}
          ${kvRow("S.M.A.R.T. Status", match?.physical_drive?.smart_status || "—", { badge: match?.physical_drive?.smart_status === "Verified" ? "green" : null })}
        </div>
      </section>`;
    });

    return `
      <div class="page-header">
        <div>
          <h1 class="page-title">Storage &amp; Disks</h1>
          <p class="page-subtitle">Internal NVMe controller details, APFS volumes, and live free space</p>
        </div>
      </div>

      ${kvCard("Internal SSD Controller", [
        kvRow("Model Number", nvme["Model Number"] || "—"),
        kvRow("Firmware Revision", nvme["Firmware Revision"] || "—", { mono: true }),
        kvRow("NVMe Revision", nvme["NVMe Revision Supported"] || "—"),
        kvRow("Protocol", "Apple Fabric"),
        kvRow("Serial Number", nvme["Serial Number"] || "—", { mono: true, copy: true, secret: true }),
      ])}
      ${warnHtml}
      <div class="grid-2" style="margin-top:16px">${volumeCards.join("")}</div>`;
  }

  function renderNetwork(s, l) {
    const ifaces = s.network_interfaces || [];
    const wifi = s.wifi || {};
    const bt = s.bluetooth || {};
    const btCtrl = bt.controller_properties || {};
    const btNotConn = bt.device_not_connected || [];
    const btConn = bt.device_connected || [];
    const netRates = l.network?.rates || {};
    const netTotals = l.network?.interfaces || {};

    const ifaceRows = ifaces.map((i) => {
      const r = netRates[i.name] || {};
      const t = netTotals[i.name] || {};
      return `<tr>
        <td><strong>${esc(i.name)}</strong></td>
        <td><span class="chip ${i.status === "active" ? "green" : ""}">${esc(i.status)}</span></td>
        <td style="font-family:monospace">${esc((i.ipv4 || []).join(", ") || "—")}</td>
        <td style="font-family:monospace">${esc(state.hideIds && i.mac ? "••:••:••:••:••:••" : (i.mac || "—"))}</td>
        <td class="num">${esc(i.mtu || "—")}</td>
        <td class="num">${fmtRate(r.rx_bps || 0)}</td>
        <td class="num">${fmtRate(r.tx_bps || 0)}</td>
        <td class="num">${fmtBytes(t.rx_bytes || 0)} / ${fmtBytes(t.tx_bytes || 0)}</td>
      </tr>`;
    }).join("");

    const allBt = [
      ...btConn.map((d) => { const k = Object.keys(d)[0]; return { name: k, status: "Connected", ...d[k] }; }),
      ...btNotConn.map((d) => { const k = Object.keys(d)[0]; return { name: k, status: "Paired", ...d[k] }; }),
    ];

    const btRows = allBt.map((d) => `<tr>
      <td><strong>${esc(d.name)}</strong></td>
      <td><span class="chip ${d.status === "Connected" ? "green" : ""}">${esc(d.status)}</span></td>
      <td>${esc(d.device_minorType || "—")}</td>
      <td style="font-family:monospace">${esc(state.hideIds && d.device_address ? "••:••:••:••:••:••" : (d.device_address || "—"))}</td>
      <td>${esc(d.device_firmwareVersion || "—")}</td>
    </tr>`).join("");

    return `
      <div class="page-header">
        <div>
          <h1 class="page-title">Network &amp; Wireless</h1>
          <p class="page-subtitle">Active interfaces, live throughput, Wi-Fi link status, and Bluetooth controller</p>
        </div>
      </div>

      <div class="grid-2">
        ${kvCard("Wi-Fi Summary (en0)", [
          kvRow("Link Status", wifi.LinkStatusActive === "TRUE" ? "Active" : (wifi.LinkStatusActive || "—"), { badge: wifi.LinkStatusActive === "TRUE" ? "green" : null }),
          kvRow("Security", wifi.Security || "—"),
          kvRow("Live Download (Rx)", fmtRate(l.network?.total_rx_bps || 0)),
          kvRow("Live Upload (Tx)", fmtRate(l.network?.total_tx_bps || 0)),
        ])}
        ${kvCard("Bluetooth Controller", [
          kvRow("State", btCtrl.controller_state === "attrib_on" ? "On" : (btCtrl.controller_state || "—"), { badge: btCtrl.controller_state === "attrib_on" ? "green" : null }),
          kvRow("Chipset", btCtrl.controller_chipset || "—", { mono: true }),
          kvRow("Firmware Version", btCtrl.controller_firmwareVersion || "—", { mono: true }),
          kvRow("Transport", btCtrl.controller_transport || "—"),
          kvRow("Address", btCtrl.controller_address || "—", { mono: true, copy: true, secret: true }),
        ])}
      </div>

      <section class="card">
        <div class="card-header">
          <h2 class="card-title">Network Interfaces</h2>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Interface</th><th>Status</th><th>IPv4</th><th>MAC Address</th><th class="num">MTU</th><th class="num">Rx/s</th><th class="num">Tx/s</th><th class="num">Total Rx / Tx</th></tr></thead>
            <tbody>${ifaceRows || `<tr><td colspan="8" style="color:var(--text-muted)">No active interfaces</td></tr>`}</tbody>
          </table>
        </div>
      </section>

      ${allBt.length ? `<section class="card">
        <div class="card-header"><h2 class="card-title">Bluetooth Devices (${allBt.length})</h2></div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Device</th><th>Status</th><th>Type</th><th>Address</th><th>Firmware</th></tr></thead>
            <tbody>${btRows}</tbody>
          </table>
        </div>
      </section>` : ""}`;
  }

  function renderPeripherals(s) {
    const audio = s.audio || [];
    const usb = s.usb || [];

    const audioCards = audio.map((d) => kvCard(d._name || "Audio Device", [
      kvRow("Manufacturer", d.coreaudio_device_manufacturer || "—"),
      kvRow("Transport", d.coreaudio_device_transport || "—"),
      kvRow("Sample Rate", d.coreaudio_device_srate ? `${d.coreaudio_device_srate.toLocaleString()} Hz` : "—"),
      kvRow("Input Channels", d.coreaudio_device_input ?? "—"),
      kvRow("Output Channels", d.coreaudio_device_output ?? "—"),
      kvRow("Default Input", d.coreaudio_default_audio_input_device === "spaudio_yes" ? "Yes" : "No", { badge: d.coreaudio_default_audio_input_device === "spaudio_yes" ? "blue" : null }),
      kvRow("Default Output", d.coreaudio_default_audio_output_device === "spaudio_yes" ? "Yes" : "No", { badge: d.coreaudio_default_audio_output_device === "spaudio_yes" ? "green" : null }),
    ]));

    return `
      <div class="page-header">
        <div>
          <h1 class="page-title">Audio &amp; Peripherals</h1>
          <p class="page-subtitle">Audio inputs/outputs and connected USB buses</p>
        </div>
      </div>

      <h2 style="font-size:15px;font-weight:650;margin:0 0 12px;">Audio Devices (${audio.length})</h2>
      <div class="grid-2">${audioCards.join("")}</div>

      ${kvCard("USB Buses", usb.length
        ? usb.map((u) => kvRow(u._name || "USB Bus", `${(u._items || []).length} device(s) connected`))
        : [kvRow("USB Devices", "No external USB devices reported")]
      )}`;
  }

  function renderOS(s) {
    const os = s.os || {};
    const hw = s.hardware || {};
    return `
      <div class="page-header">
        <div>
          <h1 class="page-title">Operating System &amp; Security</h1>
          <p class="page-subtitle">${esc(os.product_name)} ${esc(os.product_version)} (${esc(os.build_version)}) · ${esc(os.kernel)}</p>
        </div>
      </div>

      <div class="grid-2">
        ${kvCard("Operating System", [
          kvRow("Product Name", os.product_name),
          kvRow("Version", os.product_version),
          kvRow("Build Version", os.build_version, { mono: true }),
          kvRow("Kernel", os.kernel, { mono: true }),
          kvRow("Architecture", os.architecture, { mono: true }),
          kvRow("Computer Name", os.computer_name),
          kvRow("Local Hostname", os.local_hostname, { mono: true }),
          kvRow("Timezone", os.timezone),
          kvRow("Current User", os.user, { mono: true }),
          kvRow("Shell", os.shell, { mono: true }),
        ])}
        ${kvCard("Firmware & Identifiers", [
          kvRow("System Firmware", hw.boot_rom_version, { mono: true }),
          kvRow("OS Loader Version", hw.os_loader_version, { mono: true }),
          kvRow("Serial Number", hw.serial_number, { mono: true, copy: true, secret: true }),
          kvRow("Hardware UUID", hw.hardware_uuid, { mono: true, copy: true, secret: true }),
          kvRow("Provisioning UDID", hw.provisioning_udid, { mono: true, copy: true, secret: true }),
          kvRow("Activation Lock", hw.activation_lock_status, { badge: hw.activation_lock_status === "activation_lock_enabled" ? "green" : null }),
          kvRow("System Integrity Protection", os.sip),
          kvRow("FileVault", os.filevault),
          kvRow("Collector Runtime", `Python ${os.python_version}`),
        ])}
      </div>`;
  }

  function renderProcesses(_s, l) {
    const procs = [...(l.processes || [])];
    const { key, dir } = state.procSort;
    procs.sort((a, b) => {
      const av = a[key], bv = b[key];
      if (typeof av === "string") return dir === "asc" ? av.localeCompare(bv) : bv.localeCompare(av);
      return dir === "asc" ? av - bv : bv - av;
    });
    const arrow = (k) => (state.procSort.key === k ? (state.procSort.dir === "asc" ? " ↑" : " ↓") : "");

    const rows = procs.map((p) => `<tr>
      <td class="num" style="color:var(--text-muted)">${p.pid}</td>
      <td><strong>${esc(p.name)}</strong></td>
      <td style="color:var(--text-muted)">${esc(p.user)}</td>
      <td class="num" style="font-weight:600;color:${p.cpu_pct >= 25 ? "var(--amber)" : "var(--text)"}">${p.cpu_pct.toFixed(1)}%</td>
      <td class="num">${p.mem_pct.toFixed(1)}%</td>
      <td class="num">${fmtBytes(p.rss_bytes)}</td>
    </tr>`).join("");

    return `
      <div class="page-header">
        <div>
          <h1 class="page-title">Top Processes</h1>
          <p class="page-subtitle">Live snapshot of highest CPU-consuming processes (click any column header to sort)</p>
        </div>
      </div>

      <section class="card">
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th class="num" data-sort="pid">PID${arrow("pid")}</th>
                <th data-sort="name">Process${arrow("name")}</th>
                <th data-sort="user">User${arrow("user")}</th>
                <th class="num" data-sort="cpu_pct">CPU %${arrow("cpu_pct")}</th>
                <th class="num" data-sort="mem_pct">MEM %${arrow("mem_pct")}</th>
                <th class="num" data-sort="rss_bytes">Memory (RSS)${arrow("rss_bytes")}</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </section>`;
  }

  // ---- Global Search ----
  function renderSearchResults(q, s, l) {
    const query = q.toLowerCase();
    const pairs = [];
    const add = (cat, key, val, opts = {}) => {
      if (val === null || val === undefined || val === "") return;
      const text = `${cat} ${key} ${val}`.toLowerCase();
      if (text.includes(query)) pairs.push({ cat, key, val: String(val), opts });
    };

    const hw = s.hardware || {}, os = s.os || {}, cpu = s.cpu || {}, g = s.gpu || {}, b = l.battery || {}, m = l.memory || {};
    Object.entries(hw).forEach(([k, v]) => add("Hardware", k.replace(/_/g, " "), v, { secret: /serial|uuid|udid/i.test(k), mono: true, copy: true }));
    Object.entries(os).forEach(([k, v]) => add("Operating System", k.replace(/_/g, " "), v));
    add("CPU", "Brand", cpu.brand);
    add("CPU", "Total Cores", cpu.total_cores);
    add("CPU", "Usage %", `${l.cpu?.total_pct ?? "—"}%`);
    add("GPU", "Model", g.model);
    add("GPU", "Cores", g.cores);
    add("GPU", "Metal Support", g.metal_support);
    add("GPU", "Utilization %", `${l.gpu?.device_utilization_pct ?? "—"}%`);
    add("Memory", "Total RAM", fmtBytes(m.total_bytes, 0));
    add("Memory", "Used RAM", `${fmtBytes(m.used_bytes)} (${m.used_pct}%)`);
    add("Memory", "Type", s.memory?.dimm_type);
    add("Memory", "Manufacturer", s.memory?.manufacturer);
    add("Thermals & Power", "Battery Temperature", fmtTemp(b.temperature_c));
    add("Thermals & Power", "Virtual Temperature", fmtTemp(b.virtual_temperature_c));
    add("Thermals & Power", "Battery Percent", `${b.percent}%`);
    add("Thermals & Power", "Battery Health", `${b.health_percent}%`);
    add("Thermals & Power", "Cycle Count", b.cycle_count);
    add("Thermals & Power", "System Load", `${b.system_load_w} W`);
    add("Thermals & Power", "Voltage", `${b.voltage_v} V`);
    add("Thermals & Power", "Thermal Warning", l.thermals?.thermal_warning);
    Object.entries(s.nvme || {}).forEach(([k, v]) => add("Storage", k, v));
    (l.disks || []).forEach((d) => add("Storage", d.mount, `${fmtBytesDecimal(d.avail_bytes)} free of ${fmtBytesDecimal(d.total_bytes)} (${d.used_pct}% used)`));
    (s.network_interfaces || []).forEach((i) => add("Network", i.name, `${(i.ipv4 || []).join(", ")} · ${i.status} · ${i.mac || ""}`));
    (s.audio || []).forEach((a) => add("Audio", a._name, `${a.coreaudio_device_manufacturer || ""} · ${a.coreaudio_device_srate || ""} Hz`));
    (l.processes || []).forEach((p) => add("Processes", p.name, `PID ${p.pid} · CPU ${p.cpu_pct}% · MEM ${fmtBytes(p.rss_bytes)}`));

    return `
      <div class="page-header">
        <div>
          <h1 class="page-title">Search Results</h1>
          <p class="page-subtitle">${pairs.length} match${pairs.length === 1 ? "" : "es"} for “${esc(q)}”</p>
        </div>
      </div>
      ${pairs.length
        ? kvCard("Matching Specifications & Sensors", pairs.map((p) => kvRow(`${p.cat} · ${p.key}`, p.val, p.opts)))
        : `<section class="card" style="text-align:center;color:var(--text-muted);padding:38px">No matching specs found for “${esc(q)}”.</section>`}`;
  }

  function render() {
    if (!state.staticData || !state.liveData) return;
    const s = state.staticData;
    const l = state.liveData;

    $("#sidebar-model").textContent = `${s.hardware?.model_name || "Mac"} · ${s.hardware?.chip || ""}`;

    let html = "";
    if (state.search.trim()) {
      html = renderSearchResults(state.search.trim(), s, l);
    } else {
      switch (state.view) {
        case "overview":    html = renderOverview(s, l); break;
        case "thermals":    html = renderThermals(s, l); break;
        case "cpu":         html = renderCPU(s, l); break;
        case "gpu":         html = renderGPU(s, l); break;
        case "memory":      html = renderMemory(s, l); break;
        case "storage":     html = renderStorage(s, l); break;
        case "network":     html = renderNetwork(s, l); break;
        case "peripherals": html = renderPeripherals(s, l); break;
        case "os":          html = renderOS(s, l); break;
        case "processes":   html = renderProcesses(s, l); break;
        default:            html = renderOverview(s, l);
      }
    }

    contentEl.innerHTML = html;
    $("#last-updated").textContent = l.iso_time || "—";
  }

  // ---- Data Fetching ----
  async function fetchAll(forceRefresh = false) {
    try {
      const res = await fetch(`/api/all${forceRefresh ? "?refresh=1" : ""}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      state.staticData = payload.static;
      state.liveData = payload.live;
      recordHistory(payload.live);
      render();
    } catch (err) {
      contentEl.innerHTML = `<div class="card callout rose">Failed to load system details: ${esc(err.message)}</div>`;
    }
  }

  async function fetchLive() {
    if (state.paused) return;
    try {
      const res = await fetch("/api/live", { cache: "no-store" });
      if (!res.ok) return;
      const live = await res.json();
      state.liveData = live;
      recordHistory(live);
      render();
    } catch {
      // ignore transient poll errors
    }
  }

  function recordHistory(live) {
    pushHist("cpu", live.cpu?.total_pct);
    pushHist("gpu", live.gpu?.device_utilization_pct);
    pushHist("mem", live.memory?.used_pct);
    pushHist("tempC", live.battery?.temperature_c);
    pushHist("rx", live.network?.total_rx_bps);
    pushHist("tx", live.network?.total_tx_bps);
  }

  function restartTimer() {
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(fetchLive, state.intervalMs);
  }

  function setTheme(theme) {
    state.theme = theme;
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("sysinfo_theme", theme);
    $("#theme-icon-moon").style.display = theme === "light" ? "block" : "none";
    $("#theme-icon-sun").style.display = theme === "dark" ? "block" : "none";
  }

  function setUnit(unit) {
    state.unit = unit;
    localStorage.setItem("sysinfo_unit", unit);
    $("#unit-c").classList.toggle("active", unit === "C");
    $("#unit-f").classList.toggle("active", unit === "F");
    render();
  }

  function switchView(view) {
    state.view = view;
    state.search = "";
    $("#search-input").value = "";
    $("#search-clear").hidden = true;
    document.querySelectorAll(".nav-item").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === view);
    });
    $("#sidebar").classList.remove("open");
    render();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // ---- Events ----
  document.addEventListener("click", (e) => {
    const navBtn = e.target.closest(".nav-item");
    if (navBtn) {
      switchView(navBtn.dataset.view);
      return;
    }

    const jumpCard = e.target.closest("[data-jump]");
    if (jumpCard) {
      switchView(jumpCard.dataset.jump);
      return;
    }

    const copyBtn = e.target.closest(".copy-btn");
    if (copyBtn) {
      const val = copyBtn.dataset.copy;
      navigator.clipboard?.writeText(val).then(() => showToast("Copied to clipboard"));
      return;
    }

    const sortTh = e.target.closest("th[data-sort]");
    if (sortTh) {
      const k = sortTh.dataset.sort;
      if (state.procSort.key === k) {
        state.procSort.dir = state.procSort.dir === "asc" ? "desc" : "asc";
      } else {
        state.procSort.key = k;
        state.procSort.dir = k === "name" || k === "user" ? "asc" : "desc";
      }
      render();
    }
  });

  $("#search-input").addEventListener("input", (e) => {
    state.search = e.target.value;
    $("#search-clear").hidden = !state.search;
    render();
  });

  $("#search-clear").addEventListener("click", () => {
    state.search = "";
    $("#search-input").value = "";
    $("#search-clear").hidden = true;
    render();
  });

  $("#unit-c").addEventListener("click", () => setUnit("C"));
  $("#unit-f").addEventListener("click", () => setUnit("F"));

  $("#privacy-btn").addEventListener("click", () => {
    state.hideIds = !state.hideIds;
    $("#privacy-btn").classList.toggle("active", state.hideIds);
    showToast(state.hideIds ? "Sensitive IDs hidden" : "Sensitive IDs visible");
    render();
  });

  $("#interval-select").addEventListener("change", (e) => {
    state.intervalMs = Number(e.target.value);
    restartTimer();
  });

  $("#pause-btn").addEventListener("click", () => {
    state.paused = !state.paused;
    $("#pause-btn").textContent = state.paused ? "Resume" : "Pause";
    $("#pause-btn").classList.toggle("active", state.paused);
    $("#live-status-pill").classList.toggle("paused", state.paused);
    $("#live-status-text").textContent = state.paused ? "Paused" : "Live";
  });

  $("#refresh-btn").addEventListener("click", async () => {
    showToast("Rescanning hardware & OS…");
    await fetchAll(true);
    showToast("Specs updated");
  });

  $("#export-btn").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify({ static: state.staticData, live: state.liveData }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `system-specs-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("Exported JSON snapshot");
  });

  $("#theme-btn").addEventListener("click", () => setTheme(state.theme === "light" ? "dark" : "light"));
  $("#mobile-menu-btn").addEventListener("click", () => $("#sidebar").classList.toggle("open"));

  // Boot
  setTheme(state.theme);
  setUnit(state.unit);
  fetchAll(false).then(restartTimer);
})();
