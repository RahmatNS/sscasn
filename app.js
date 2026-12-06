/* SSCASN 2026 Standalone Vanilla JS Query, Grouping & Micro-Competition Engine */
(function () {
  "use strict";

  const B = window.SSCASN_BUNDLE;
  if (!B) {
    document.getElementById("meta-info").textContent = "Gagal memuat data/sscasn_bundle.js";
    return;
  }

  const STORAGE_BM = "sscasn_pub_bookmarks_v1";
  const STORAGE_PROFILE = "sscasn_pub_my_profile_v1";
  const STORAGE_STATS = "sscasn_pub_applicant_stats_v1";
  const PAGE_SIZE = 150;

  let bookmarks = new Set(JSON.parse(localStorage.getItem(STORAGE_BM) || "[]"));
  let bookmarksOnly = false;
  let applicantStats = {};
  let applicantLabel = B.applicantSnapshotLabel || "4 Desember 2026";

  // Hydrated in-memory objects for ultra-fast filtering & sorting (~5ms across 23k rows)
  let RECORDS = [];
  let RECORD_BY_ID = new Map();
  let PEND_BY_STR = new Map(); // exact upper string -> pid
  let JENJANG_STR_TO_ID = new Map();

  let filteredRecords = [];
  let sortedRecords = [];
  let visibleLimit = PAGE_SIZE;
  let lastGroups = [];
  let groupSortCol = "total_kuota";
  let groupSortAsc = false;
  let debounceTimer = null;

  const fmtNum = (n) => (n == null ? "-" : Number(n).toLocaleString("id-ID"));
  const fmtRp = (n) => (n == null || n === 0 ? "-" : "Rp " + (Number(n) / 1e6).toFixed(2) + " Jt");
  const escHtml = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  function loadStoredStats() {
    const bundleVer = B.applicantStatsVersion || "2026-12-04";
    try {
      const raw = localStorage.getItem(STORAGE_STATS);
      if (raw) {
        const parsed = JSON.parse(raw);
        // Only keep user's custom localStorage override if it matches current server release version;
        // when site owner publishes a newer official snapshot version, auto-upgrade everyone cleanly!
        if (parsed.baseVersion === bundleVer && parsed.stats) {
          applicantStats = parsed.stats;
          applicantLabel = parsed.label || B.applicantSnapshotLabel;
          return;
        }
      }
    } catch (_) {}
    applicantStats = JSON.parse(JSON.stringify(B.defaultApplicantStats));
    applicantLabel = B.applicantSnapshotLabel;
  }

  function computeMicroScore(rec, subRatio) {
    if (rec.isOpenSlta) {
      let baseHs = 82.0 + Math.min(14.0, subRatio * 0.9) + (rec.isJakarta ? 4.0 : 0.0);
      if (rec.jumlah >= 500) baseHs -= 5.0;
      else if (rec.jumlah >= 100) baseHs -= 2.0;
      const score = Math.round(Math.max(78.0, Math.min(99.0, baseHs)) * 10) / 10;
      return { score, label: "Zona Merah (SLTA Umum)" };
    }

    let score = Math.min(45.0, subRatio * 3.2);
    score += Math.min(25.0, rec.prodiCount * 0.65);
    if (rec.hasCrowd) score += 15.0;
    if (rec.isJakarta) score += 9.0;
    if (rec.hasToefl) score -= 12.0;
    if (rec.hasDokter) score -= 7.0;
    if ((rec.usiaMax || 35) <= 28) score -= 7.0;
    if (rec.jumlah >= 50) score -= 8.0;
    else if (rec.jumlah >= 15) score -= 4.0;

    score = Math.round(Math.max(3.0, Math.min(99.0, score)) * 10) / 10;
    let label = "Zona Merah (Sangat Padat)";
    if (score < 28) label = "Rendah (Peluang Tinggi)";
    else if (score < 50) label = "Moderat (Terkendali)";
    else if (score < 70) label = "Ketat";
    return { score, label };
  }

  function recomputeAllScores() {
    for (let i = 0; i < RECORDS.length; i++) {
      const rec = RECORDS[i];
      const st = applicantStats[rec.instansi] || { pelamar: 0, submit: 0 };
      const totQ = Math.max(1, B.agencyQuotas[rec.instansi] || 1);
      const ratio = Math.round((st.submit / totQ) * 100) / 100;
      rec.agencyPelamar = st.pelamar || 0;
      rec.agencySubmit = st.submit || 0;
      rec.agencyKuota = totQ;
      rec.agencyRatio = ratio;
      const m = computeMicroScore(rec, ratio);
      rec.microScore = m.score;
      rec.microLabel = m.label;
    }
    updateHeaderMeta();
  }

  function hydrateBundle() {
    B.jenjang.forEach((j, idx) => JENJANG_STR_TO_ID.set(j[0], idx));
    B.pendidikan.forEach((p, idx) => PEND_BY_STR.set(p[0].toUpperCase(), idx));

    RECORDS = B.rows.map((r) => {
      const flags = r[14];
      const inst = B.instansi[r[2]] || "-";
      const jab = B.jabatan[r[5]] || "-";
      const lok = r[6] || "";
      const pIds = r[16] || [];
      const jSet = new Set();
      for (let i = 0; i < pIds.length; i++) {
        jSet.add(B.pendidikan[pIds[i]][1]);
      }
      const obj = {
        id: r[0],
        eventId: B.eventIds[r[1]] || "",
        instansi: inst,
        pengadaan: B.pengadaan[r[3]] || "-",
        jenisFormasi: B.jenisFormasi[r[4]] || "-",
        jabatan: jab,
        lokasi: lok,
        lokasi2: r[7] || lok,
        jumlah: r[8] || 0,
        usiaMin: r[9],
        usiaMax: r[10],
        gajiMin: r[11],
        gajiMax: r[12],
        prodiCount: r[13] || 0,
        hasToefl: Boolean(flags & 1),
        hasDokter: Boolean(flags & 2),
        hasHassle: Boolean(flags & 4),
        hasCrowd: Boolean(flags & 8),
        isOpenSlta: Boolean(flags & 16),
        isJakarta: Boolean(flags & 32),
        jobdescIdx: r[15],
        pendIds: pIds,
        jenjangSet: jSet,
        syaratIds: r[17] || [],
        searchBlob: (jab + " " + lok + " " + inst).toUpperCase(),
        agencyPelamar: 0,
        agencySubmit: 0,
        agencyKuota: 1,
        agencyRatio: 0,
        microScore: 0,
        microLabel: "",
      };
      RECORD_BY_ID.set(obj.id, obj);
      return obj;
    });
  }

  function updateHeaderMeta() {
    document.getElementById("meta-info").textContent =
      `Mode Offline Vanilla JS • ${fmtNum(RECORDS.length)} formasi (${B.events.length} event) • Data Pelamar: ${applicantLabel}`;
  }

  function updateBmCount() {
    document.getElementById("bm-count").textContent = bookmarks.size;
    localStorage.setItem(STORAGE_BM, JSON.stringify([...bookmarks]));
  }

  function checkSavedProfileBtn() {
    const hasProf = Boolean(localStorage.getItem(STORAGE_PROFILE));
    document.getElementById("btn-load-profile").style.display = hasProf ? "inline-block" : "none";
  }

  window.saveMyProfile = function () {
    const prof = {
      event: document.getElementById("f-event").value,
      jenjang: document.getElementById("f-jenjang").value,
      jenisFormasi: document.getElementById("f-jenis-formasi").value,
      pendidikan: document.getElementById("f-pendidikan-input").value,
      prodiLike: document.getElementById("f-prodi-like").value,
      instansi: document.getElementById("f-instansi").value,
      q: document.getElementById("f-q").value,
      usia: document.getElementById("f-usia").value,
      minGaji: document.getElementById("f-min-gaji").value,
      maxProdi: document.getElementById("f-max-prodi").value,
      jkt: document.getElementById("t-jkt").checked,
      noToefl: document.getElementById("t-no-toefl").checked,
      noDokter: document.getElementById("t-no-dokter").checked,
      noHassle: document.getElementById("t-no-hassle").checked,
      noCrowd: document.getElementById("t-no-crowd").checked,
      groupBy: document.getElementById("group-by").value,
      sortBy: document.getElementById("sort-by").value,
    };
    localStorage.setItem(STORAGE_PROFILE, JSON.stringify(prof));
    checkSavedProfileBtn();
    alert("Filter berhasil disimpan di browser ini! Anda bisa memanggilnya kapan saja lewat tombol '⚡ Muat Filter Saya'.");
  };

  window.loadMyProfile = function () {
    const raw = localStorage.getItem(STORAGE_PROFILE);
    if (!raw) return;
    const p = JSON.parse(raw);
    document.getElementById("f-event").value = p.event || "";
    document.getElementById("f-jenjang").value = p.jenjang || "";
    document.getElementById("f-jenis-formasi").value = p.jenisFormasi || "";
    document.getElementById("f-pendidikan-input").value = p.pendidikan || "";
    document.getElementById("f-prodi-like").value = p.prodiLike || "";
    document.getElementById("f-instansi").value = p.instansi || "";
    document.getElementById("f-q").value = p.q || "";
    document.getElementById("f-usia").value = p.usia || "";
    document.getElementById("f-min-gaji").value = p.minGaji || "";
    document.getElementById("f-max-prodi").value = p.maxProdi || "";
    document.getElementById("t-jkt").checked = Boolean(p.jkt);
    document.getElementById("t-no-toefl").checked = Boolean(p.noToefl);
    document.getElementById("t-no-dokter").checked = Boolean(p.noDokter);
    document.getElementById("t-no-hassle").checked = Boolean(p.noHassle);
    document.getElementById("t-no-crowd").checked = Boolean(p.noCrowd);
    if (p.groupBy) document.getElementById("group-by").value = p.groupBy;
    if (p.sortBy) document.getElementById("sort-by").value = p.sortBy;
    syncSortIndicators();
    runQuery();
  };

  window.applyPreset = function (name) {
    document.getElementById("f-event").value = "";
    document.getElementById("f-instansi").value = "";
    document.getElementById("f-q").value = "";
    document.getElementById("f-pendidikan-input").value = "";
    document.getElementById("f-prodi-like").value = "";
    document.getElementById("f-usia").value = "";
    document.getElementById("f-min-gaji").value = "";
    document.getElementById("f-max-prodi").value = "";
    document.getElementById("t-jkt").checked = false;
    document.getElementById("t-no-toefl").checked = false;
    document.getElementById("t-no-dokter").checked = false;
    document.getElementById("t-no-hassle").checked = false;
    document.getElementById("t-no-crowd").checked = false;

    if (name === "reset") {
      setBookmarksOnly(false, true);
    }

    if (name === "it") {
      document.getElementById("f-jenjang").value = "S-1";
      document.getElementById("f-jenis-formasi").value = "UMUM";
      document.getElementById("f-prodi-like").value = "KOMPUTER";
      document.getElementById("f-min-gaji").value = "7500000";
      document.getElementById("t-no-crowd").checked = true;
      document.getElementById("sort-by").value = "micro_asc";
    } else if (name === "no_hassle") {
      document.getElementById("f-jenjang").value = "S-1";
      document.getElementById("f-jenis-formasi").value = "UMUM";
      document.getElementById("t-no-toefl").checked = true;
      document.getElementById("t-no-dokter").checked = true;
      document.getElementById("t-no-hassle").checked = true;
      document.getElementById("t-no-crowd").checked = true;
      document.getElementById("sort-by").value = "micro_asc";
    } else {
      document.getElementById("f-jenjang").value = "";
      document.getElementById("f-jenis-formasi").value = "";
    }
    syncSortIndicators();
    runQuery();
  };

  window.showPendidikanSuggestions = function () {
    const q = document.getElementById("f-pendidikan-input").value.trim().toUpperCase();
    const jenjangStr = document.getElementById("f-jenjang").value;
    const jId = jenjangStr ? JENJANG_STR_TO_ID.get(jenjangStr) : null;
    const box = document.getElementById("prodi-suggest");

    const matches = [];
    for (let i = 0; i < B.pendidikan.length; i++) {
      const p = B.pendidikan[i];
      if (jId != null && p[1] !== jId) continue;
      if (q && !p[0].toUpperCase().includes(q)) continue;
      matches.push(p);
    }
    matches.sort((a, b) => b[2] - a[2]);
    const top = matches.slice(0, 60);
    if (!top.length) {
      box.style.display = "none";
      return;
    }
    box.innerHTML =
      `<div onclick="selectPendidikan('')"><span>-- Kosongkan Pilihan Eksak --</span><span></span></div>` +
      top
        .map(
          (it) =>
            `<div onclick="selectPendidikan('${it[0].replace(/\\/g, "\\\\").replace(/'/g, "\\'")}')">
              <span>${escHtml(it[0])}</span>
              <span style="color:var(--muted)">${fmtNum(it[2])}</span>
            </div>`
        )
        .join("");
    box.style.display = "block";
  };

  window.onPendidikanInput = function () {
    showPendidikanSuggestions();
    debouncedQuery();
  };

  window.selectPendidikan = function (val) {
    document.getElementById("f-pendidikan-input").value = val;
    document.getElementById("prodi-suggest").style.display = "none";
    runQuery();
  };

  window.debouncedQuery = function () {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(runQuery, 150);
  };

  function microBadge(score, label) {
    if (score == null) return "-";
    let cls = "b-green";
    if (score >= 70) cls = "b-red";
    else if (score >= 50) cls = "b-amber";
    else if (score >= 28) cls = "b-blue";
    return `<span class="badge ${cls}">${score}${label ? " • " + escHtml(label) : ""}</span>`;
  }

  window.runQuery = function () {
    const t0 = performance.now();
    const evId = document.getElementById("f-event").value;
    const jenjangStr = document.getElementById("f-jenjang").value;
    const jId = jenjangStr ? JENJANG_STR_TO_ID.get(jenjangStr) : null;
    const jfVal = document.getElementById("f-jenis-formasi").value;
    const exactPendStr = document.getElementById("f-pendidikan-input").value.trim().toUpperCase();
    const exactPid = exactPendStr ? PEND_BY_STR.get(exactPendStr) : undefined;
    const prodiLike = document.getElementById("f-prodi-like").value.trim().toUpperCase();
    const instVal = document.getElementById("f-instansi").value;
    const qVal = document.getElementById("f-q").value.trim().toUpperCase();
    const usiaStr = document.getElementById("f-usia").value.trim();
    const usiaNum = usiaStr !== "" ? parseInt(usiaStr, 10) : null;
    const minGajiStr = document.getElementById("f-min-gaji").value.trim();
    const minGaji = minGajiStr !== "" ? parseInt(minGajiStr, 10) : null;
    const maxProdiStr = document.getElementById("f-max-prodi").value.trim();
    const maxProdi = maxProdiStr !== "" ? parseInt(maxProdiStr, 10) : null;

    const reqJkt = document.getElementById("t-jkt").checked;
    const noToefl = document.getElementById("t-no-toefl").checked;
    const noDokter = document.getElementById("t-no-dokter").checked;
    const noHassle = document.getElementById("t-no-hassle").checked;
    const noCrowd = document.getElementById("t-no-crowd").checked;

    // Pre-match prodi substring IDs once per query for instant lookup
    let likePidSet = null;
    if (prodiLike) {
      likePidSet = new Set();
      for (let i = 0; i < B.pendidikan.length; i++) {
        if (B.pendidikan[i][0].toUpperCase().includes(prodiLike)) likePidSet.add(i);
      }
    }
    // If user typed partial text in exactPendStr that doesn't match an exact key yet, treat as substring
    let partialExactSet = null;
    if (exactPendStr && exactPid === undefined) {
      partialExactSet = new Set();
      for (let i = 0; i < B.pendidikan.length; i++) {
        if (B.pendidikan[i][0].toUpperCase().includes(exactPendStr)) partialExactSet.add(i);
      }
    }

    const res = [];
    let totalKuota = 0;
    let sumGajiMax = 0;
    let cntGaji = 0;
    let topGajiMax = 0;
    let sumMicro = 0;
    const instSeen = new Set();

    for (let i = 0; i < RECORDS.length; i++) {
      const r = RECORDS[i];
      if (bookmarksOnly && !bookmarks.has(r.id)) continue;
      if (evId && r.eventId !== evId) continue;
      if (instVal && r.instansi !== instVal) continue;
      if (jfVal && r.jenisFormasi !== jfVal) continue;
      if (reqJkt && !r.isJakarta) continue;
      if (noToefl && r.hasToefl) continue;
      if (noDokter && r.hasDokter) continue;
      if (noHassle && r.hasHassle) continue;
      if (noCrowd && r.hasCrowd) continue;

      if (usiaNum != null && !isNaN(usiaNum)) {
        if ((r.usiaMin != null && usiaNum < r.usiaMin) || (r.usiaMax != null && usiaNum > r.usiaMax)) continue;
      }
      if (minGaji != null && !isNaN(minGaji)) {
        if ((r.gajiMax || 0) < minGaji) continue;
      }
      if (maxProdi != null && !isNaN(maxProdi)) {
        if (r.prodiCount === 0 || r.prodiCount > maxProdi) continue;
      }

      if (exactPid !== undefined) {
        if (!r.pendIds.includes(exactPid)) continue;
      } else if (partialExactSet !== null) {
        let hit = false;
        for (let k = 0; k < r.pendIds.length; k++) {
          if (partialExactSet.has(r.pendIds[k])) { hit = true; break; }
        }
        if (!hit) continue;
      } else if (jId != null) {
        if (!r.jenjangSet.has(jId)) continue;
      }

      if (likePidSet !== null) {
        let hit = false;
        for (let k = 0; k < r.pendIds.length; k++) {
          if (likePidSet.has(r.pendIds[k])) { hit = true; break; }
        }
        if (!hit) continue;
      }

      if (qVal && !r.searchBlob.includes(qVal)) continue;

      res.push(r);
      totalKuota += r.jumlah;
      instSeen.add(r.instansi);
      sumMicro += r.microScore;
      if (r.gajiMax) {
        sumGajiMax += r.gajiMax;
        cntGaji++;
        if (r.gajiMax > topGajiMax) topGajiMax = r.gajiMax;
      }
    }

    filteredRecords = res;
    const elapsed = (performance.now() - t0).toFixed(1);

    // Update KPIs
    document.getElementById("k-formasi").textContent = fmtNum(res.length);
    document.getElementById("k-instansi").textContent = `${fmtNum(instSeen.size)} instansi`;
    document.getElementById("k-kuota").textContent = fmtNum(totalKuota);
    document.getElementById("k-avg-gaji").textContent = cntGaji ? fmtRp(sumGajiMax / cntGaji) : "-";
    document.getElementById("k-top-gaji").textContent = "Tertinggi: " + fmtRp(topGajiMax);
    document.getElementById("k-micro").textContent = res.length ? (sumMicro / res.length).toFixed(1) : "-";
    document.getElementById("k-query-ms").textContent = `Dieksekusi dlm ${elapsed} ms • 0=Longgar`;

    buildGroups(res);
    sortAndRenderRows();
  };

  function buildGroups(rows) {
    const mode = document.getElementById("group-by").value;
    const map = new Map();

    const addRec = (key, r) => {
      let g = map.get(key);
      if (!g) {
        g = {
          group_key: key,
          jml_formasi: 0,
          total_kuota: 0,
          min_gaji: null,
          max_gaji: 0,
          sum_prodi: 0,
          sum_ratio: 0,
          sum_micro: 0,
        };
        map.set(key, g);
      }
      g.jml_formasi++;
      g.total_kuota += r.jumlah;
      if (r.gajiMin != null && (g.min_gaji === null || r.gajiMin < g.min_gaji)) g.min_gaji = r.gajiMin;
      if (r.gajiMax != null && r.gajiMax > g.max_gaji) g.max_gaji = r.gajiMax;
      g.sum_prodi += r.prodiCount;
      g.sum_ratio += r.agencyRatio;
      g.sum_micro += r.microScore;
    };

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (mode === "prodi") {
        for (let k = 0; k < r.pendIds.length; k++) {
          addRec(B.pendidikan[r.pendIds[k]][0], r);
        }
      } else {
        let key = r.instansi;
        if (mode === "nama_jabatan") key = r.jabatan;
        else if (mode === "lokasi_level_2") key = r.lokasi2 || r.lokasi;
        else if (mode === "jenis_formasi") key = r.jenisFormasi;
        else if (mode === "micro_comp_label") key = r.microLabel;
        else if (mode === "rentang_gaji") {
          const gm = r.gajiMax || 0;
          if (gm >= 12000000) key = "1. >= Rp 12 Juta";
          else if (gm >= 9000000) key = "2. Rp 9 - 12 Juta";
          else if (gm >= 7500000) key = "3. Rp 7,5 - 9 Juta";
          else if (gm > 0) key = "4. < Rp 7,5 Juta";
          else key = "5. Belum Tercantum";
        }
        addRec(key, r);
      }
    }

    lastGroups = Array.from(map.values()).map((g) => ({
      group_key: g.group_key,
      jml_formasi: g.jml_formasi,
      total_kuota: g.total_kuota,
      min_gaji: g.min_gaji,
      max_gaji: g.max_gaji || null,
      avg_prodi_width: Math.round((g.sum_prodi / g.jml_formasi) * 10) / 10,
      avg_agency_ratio: Math.round((g.sum_ratio / g.jml_formasi) * 100) / 100,
      avg_micro_score: Math.round((g.sum_micro / g.jml_formasi) * 10) / 10,
    }));

    renderGroups();
  }

  window.sortGroupTable = function (col) {
    if (groupSortCol === col) {
      groupSortAsc = !groupSortAsc;
    } else {
      groupSortCol = col;
      groupSortAsc = ["group_key", "avg_prodi_width", "avg_micro_score", "avg_agency_ratio"].includes(col);
    }
    renderGroups();
  };

  function renderGroups() {
    const cols = ["group_key", "jml_formasi", "total_kuota", "max_gaji", "avg_prodi_width", "avg_agency_ratio", "avg_micro_score"];
    cols.forEach((c) => {
      const el = document.getElementById("gs-" + c);
      if (!el) return;
      const th = el.parentElement;
      if (c === groupSortCol) {
        el.textContent = groupSortAsc ? "↑" : "↓";
        th.classList.add("active");
      } else {
        el.textContent = "↕";
        th.classList.remove("active");
      }
    });

    const sorted = [...lastGroups].sort((a, b) => {
      const va = a[groupSortCol] ?? (groupSortCol === "group_key" ? "" : -1);
      const vb = b[groupSortCol] ?? (groupSortCol === "group_key" ? "" : -1);
      if (groupSortCol === "group_key") {
        return groupSortAsc ? String(va).localeCompare(String(vb)) : String(vb).localeCompare(String(va));
      }
      return groupSortAsc ? va - vb : vb - va;
    });

    const topGroups = sorted.slice(0, 120);
    const maxKuota = Math.max(1, ...topGroups.map((g) => g.total_kuota || 0));
    const gbMode = document.getElementById("group-by").value;
    document.getElementById("group-tbody").innerHTML = topGroups
      .map((g) => {
        const pct = Math.round(((g.total_kuota || 0) / maxKuota) * 100);
        const keySafe = String(g.group_key || "-").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
        return `<tr onclick="drillDownGroup('${gbMode}', '${keySafe}')">
          <td><strong>${escHtml(g.group_key || "(Kosong)")}</strong></td>
          <td class="num">${fmtNum(g.jml_formasi)}</td>
          <td class="num"><span class="bar-bg"><span class="bar-fill" style="width:${pct}%"></span></span><strong>${fmtNum(g.total_kuota)}</strong></td>
          <td class="num">${fmtRp(g.min_gaji)} – ${fmtRp(g.max_gaji)}</td>
          <td class="num">${g.avg_prodi_width} prodi</td>
          <td class="num">${g.avg_agency_ratio}x</td>
          <td class="num">${microBadge(g.avg_micro_score, "")}</td>
        </tr>`;
      })
      .join("");
  }

  window.drillDownGroup = function (mode, val) {
    if (!val || val === "-") return;
    if (bookmarksOnly) setBookmarksOnly(false, true);
    if (mode === "instansi") document.getElementById("f-instansi").value = val;
    else if (mode === "prodi") document.getElementById("f-pendidikan-input").value = val;
    else if (mode === "jenis_formasi") document.getElementById("f-jenis-formasi").value = val;
    else if (mode === "nama_jabatan" || mode === "lokasi_level_2") document.getElementById("f-q").value = val;
    runQuery();
  };

  window.toggleRowSort = function (prefix, defaultDir) {
    const sel = document.getElementById("sort-by");
    const cur = sel.value;
    if (cur === `${prefix}_asc`) sel.value = `${prefix}_desc`;
    else if (cur === `${prefix}_desc`) sel.value = `${prefix}_asc`;
    else sel.value = `${prefix}_${defaultDir}`;
    syncSortIndicators();
    sortAndRenderRows();
  };

  window.syncSortIndicators = function () {
    const cur = document.getElementById("sort-by").value;
    ["kuota", "gaji", "prodi", "micro"].forEach((k) => {
      const span = document.getElementById("rs-" + k);
      const th = document.getElementById("th-" + k);
      if (!span || !th) return;
      if (cur === k + "_asc") {
        span.textContent = "↑";
        th.classList.add("active");
      } else if (cur === k + "_desc") {
        span.textContent = "↓";
        th.classList.add("active");
      } else {
        span.textContent = "↕";
        th.classList.remove("active");
      }
    });
  };

  window.sortAndRenderRows = function () {
    visibleLimit = PAGE_SIZE;
    const sortBy = document.getElementById("sort-by").value;
    const base = [...filteredRecords];

    base.sort((a, b) => {
      if (sortBy === "micro_asc") return a.microScore - b.microScore || (b.gajiMax || 0) - (a.gajiMax || 0) || b.jumlah - a.jumlah;
      if (sortBy === "micro_desc") return b.microScore - a.microScore || b.jumlah - a.jumlah;
      if (sortBy === "kuota_desc") return b.jumlah - a.jumlah || a.microScore - b.microScore;
      if (sortBy === "kuota_asc") return a.jumlah - b.jumlah || a.microScore - b.microScore;
      if (sortBy === "prodi_asc") {
        const pa = a.prodiCount === 0 ? 9999 : a.prodiCount;
        const pb = b.prodiCount === 0 ? 9999 : b.prodiCount;
        return pa - pb || (b.gajiMax || 0) - (a.gajiMax || 0);
      }
      if (sortBy === "prodi_desc") return b.prodiCount - a.prodiCount || (b.gajiMax || 0) - (a.gajiMax || 0);
      if (sortBy === "gaji_desc") return (b.gajiMax || 0) - (a.gajiMax || 0) || a.microScore - b.microScore;
      if (sortBy === "gaji_asc") {
        const ga = a.gajiMax || 999999999;
        const gb = b.gajiMax || 999999999;
        return ga - gb || a.microScore - b.microScore;
      }
      if (sortBy === "ratio_asc") return a.agencyRatio - b.agencyRatio || (b.gajiMax || 0) - (a.gajiMax || 0);
      if (sortBy === "ratio_desc") return b.agencyRatio - a.agencyRatio || (b.gajiMax || 0) - (a.gajiMax || 0);
      return 0;
    });

    sortedRecords = base;
    renderVisibleRows();
  };

  window.loadMoreRows = function () {
    visibleLimit += PAGE_SIZE;
    renderVisibleRows();
  };

  function renderVisibleRows() {
    const slice = sortedRecords.slice(0, visibleLimit);
    document.getElementById("rows-shown").textContent = fmtNum(slice.length);
    document.getElementById("rows-total").textContent = fmtNum(sortedRecords.length);

    const moreWrap = document.getElementById("load-more-wrap");
    if (sortedRecords.length > visibleLimit) {
      const rem = sortedRecords.length - visibleLimit;
      document.getElementById("btn-load-more").textContent =
        `Muat ${Math.min(PAGE_SIZE, rem)} Formasi Berikutnya (Sisa ${fmtNum(rem)})`;
      moreWrap.style.display = "block";
    } else {
      moreWrap.style.display = "none";
    }

    if (!slice.length) {
      const bmNote = bookmarksOnly
        ? `<div style="margin-top:8px;"><button class="btn btn-primary" onclick="setBookmarksOnly(false)">Tampilkan Semua Formasi (Matikan Filter ★ Tersimpan)</button></div>`
        : "";
      document.getElementById("rows-tbody").innerHTML = `
        <tr style="cursor:default;">
          <td colspan="8" style="text-align:center;padding:28px;color:var(--muted);">
            Tidak ada formasi yang cocok dengan kombinasi filter saat ini${bookmarksOnly ? " di dalam daftar ★ Tersimpan Anda" : ""}.
            ${bmNote}
          </td>
        </tr>`;
      return;
    }

    document.getElementById("rows-tbody").innerHTML = slice
      .map((r) => {
        const starred = bookmarks.has(r.id);
        const docBadges = [];
        if (r.hasToefl) docBadges.push(`<span class="badge b-amber">TOEFL</span>`);
        if (r.hasDokter) docBadges.push(`<span class="badge b-amber">Dokter</span>`);
        if (!r.hasHassle) docBadges.push(`<span class="badge b-green">Simpel</span>`);

        const prodiWarn = r.isOpenSlta
          ? `<div style="font-size:10.5px;color:#f87171;font-weight:600;">SLTA Umum (Terbuka)</div>`
          : r.hasCrowd
          ? `<div style="font-size:10.5px;color:#fbbf24;">+Prodi Umum</div>`
          : `<div style="font-size:10.5px;color:#34d399;">Spesifik</div>`;

        return `<tr onclick="openDetail('${r.id}')">
          <td onclick="toggleBookmark(event, '${r.id}')" style="font-size:16px;color:${starred ? "#fbbf24" : "#475569"}">${starred ? "★" : "☆"}</td>
          <td>
            <div style="font-weight:600;color:#fff">${escHtml(r.jabatan)}</div>
            <div style="font-size:11.5px;color:var(--accent)">${escHtml(r.instansi)}</div>
            <div style="font-size:10.5px;color:var(--muted)">${escHtml(r.pengadaan)} • ${escHtml(r.jenisFormasi)} • Usia ${r.usiaMin ?? "-"}-${r.usiaMax ?? "-"}</div>
          </td>
          <td style="max-width:290px;font-size:12px;color:#cbd5e1">${escHtml(r.lokasi || "-")}</td>
          <td class="num"><strong style="font-size:14px">${fmtNum(r.jumlah)}</strong></td>
          <td class="num">
            <div style="font-weight:600;color:#34d399">${fmtRp(r.gajiMax)}</div>
            <div style="font-size:10.5px;color:var(--muted)">min ${fmtRp(r.gajiMin)}</div>
          </td>
          <td class="num">
            <strong>${r.prodiCount} prodi</strong>
            ${prodiWarn}
          </td>
          <td>${docBadges.join(" ")}</td>
          <td>
            ${microBadge(r.microScore, r.microLabel)}
            <div style="font-size:10.5px;color:var(--muted);margin-top:3px;">
              Agregat Instansi: <strong>${r.agencyRatio}x</strong> (${fmtNum(r.agencySubmit)} submit / ${fmtNum(r.agencyKuota)} kursi)
            </div>
          </td>
        </tr>`;
      })
      .join("");
  }

  window.toggleBookmark = function (ev, id) {
    ev.stopPropagation();
    if (bookmarks.has(id)) bookmarks.delete(id);
    else bookmarks.add(id);
    updateBmCount();
    if (bookmarksOnly) runQuery();
    else renderVisibleRows();
  };

  window.setBookmarksOnly = function (val, skipRun) {
    bookmarksOnly = Boolean(val);
    const btn = document.getElementById("btn-bookmarks");
    btn.style.borderColor = bookmarksOnly ? "#38bdf8" : "";
    btn.style.background = bookmarksOnly ? "#1e3a8a" : "";
    if (!skipRun) runQuery();
  };

  window.toggleBookmarksOnly = function () {
    setBookmarksOnly(!bookmarksOnly);
  };

  window.openDetail = function (id) {
    const r = RECORD_BY_ID.get(id);
    if (!r) return;
    const jobdesc = r.jobdescIdx >= 0 ? B.jobdesc[r.jobdescIdx] : "Tidak dicantumkan.";
    const pendNames = r.pendIds.map((pid) => B.pendidikan[pid][0]).sort();
    const syaratItems = r.syaratIds.map((sid) => B.persyaratan[sid]);

    const drawer = document.getElementById("drawer-content");
    drawer.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;">
        <div>
          <div style="font-size:12px;color:var(--accent);font-weight:600;">${escHtml(r.instansi)} • ${escHtml(r.pengadaan)} (${escHtml(r.jenisFormasi)})</div>
          <h3>${escHtml(r.jabatan)}</h3>
        </div>
        <button class="btn" onclick="closeDrawer()">Tutup ✕</button>
      </div>

      <div style="background:#0f172a;border:1px solid var(--border);border-radius:8px;padding:12px;font-size:12.5px;display:grid;grid-template-columns:1fr 1fr;gap:8px;">
        <div><span style="color:var(--muted)">Kuota Kebutuhan:</span> <strong>${fmtNum(r.jumlah)} kursi</strong></div>
        <div><span style="color:var(--muted)">Batas Usia:</span> <strong>${r.usiaMin ?? "-"} – ${r.usiaMax ?? "-"} tahun</strong></div>
        <div><span style="color:var(--muted)">Rentang Penghasilan:</span> <strong style="color:#34d399">Rp ${fmtNum(r.gajiMin)} – Rp ${fmtNum(r.gajiMax)}</strong></div>
        <div><span style="color:var(--muted)">Skor Mikro:</span> ${microBadge(r.microScore, r.microLabel)}</div>
        <div style="grid-column:1/-1"><span style="color:var(--muted)">Unit Penempatan:</span><br/><strong>${escHtml(r.lokasi || "-")}</strong></div>
      </div>

      <div>
        <div style="font-size:12px;font-weight:700;color:var(--muted);margin-bottom:6px;text-transform:uppercase;">Deskripsi Tugas (Jobdesc)</div>
        <div style="background:#0f172a;border:1px solid var(--border);border-radius:8px;padding:10px 12px;font-size:12.5px;color:#e2e8f0;">
          ${escHtml(jobdesc)}
        </div>
      </div>

      <div>
        <div style="font-size:12px;font-weight:700;color:var(--muted);margin-bottom:6px;text-transform:uppercase;">
          Daftar Kualifikasi Pendidikan (${pendNames.length} Prodi Diizinkan)
        </div>
        <div class="chip-list">
          ${pendNames.map((p) => `<span class="chip">${escHtml(p)}</span>`).join("")}
        </div>
      </div>

      <div>
        <div style="font-size:12px;font-weight:700;color:var(--muted);margin-bottom:6px;text-transform:uppercase;">
          Dokumen Persyaratan (${syaratItems.length})
        </div>
        ${syaratItems
          .map(
            (s) => `
          <div class="req-item">
            <span class="badge ${s[1] === 1 ? "b-blue" : "b-muted"}" style="margin-bottom:4px;">
              ${s[1] === 1 ? "WAJIB UPLOAD" : "OPSIONAL / TAMBAHAN"}
            </span>
            <div>${escHtml(s[0])}</div>
          </div>`
          )
          .join("")}
      </div>
    `;
    document.getElementById("drawer-bg").classList.add("open");
  };

  window.closeDrawer = function () {
    document.getElementById("drawer-bg").classList.remove("open");
  };

  // Editable Applicant Stats Modal Functions
  window.openApplicantModal = function () {
    document.getElementById("stats-label-input").value = applicantLabel;
    const agencies = [...B.instansi].sort((a, b) => (B.agencyQuotas[b] || 0) - (B.agencyQuotas[a] || 0));
    document.getElementById("stats-modal-tbody").innerHTML = agencies
      .map((inst, idx) => {
        const st = applicantStats[inst] || { pelamar: 0, submit: 0 };
        const q = Math.max(1, B.agencyQuotas[inst] || 1);
        const ratio = ((st.submit || 0) / q).toFixed(2);
        return `<tr style="cursor:default;">
          <td><strong>${escHtml(inst)}</strong></td>
          <td class="num">${fmtNum(q)}</td>
          <td class="num"><input type="number" min="0" class="stats-input" data-inst="${escHtml(inst)}" data-field="pelamar" value="${st.pelamar || 0}" /></td>
          <td class="num"><input type="number" min="0" class="stats-input" data-inst="${escHtml(inst)}" data-field="submit" value="${st.submit || 0}" oninput="updateModalRowRatio(this, ${q}, 'mr-${idx}')" /></td>
          <td class="num"><strong id="mr-${idx}">${ratio}x</strong></td>
        </tr>`;
      })
      .join("");
    document.getElementById("stats-modal-bg").classList.add("open");
  };

  window.updateModalRowRatio = function (inputEl, quota, targetId) {
    const val = parseInt(inputEl.value || "0", 10) || 0;
    document.getElementById(targetId).textContent = (val / Math.max(1, quota)).toFixed(2) + "x";
  };

  window.closeApplicantModal = function () {
    document.getElementById("stats-modal-bg").classList.remove("open");
  };

  window.saveApplicantStats = function () {
    const newStats = {};
    document.querySelectorAll("#stats-modal-tbody input.stats-input").forEach((inp) => {
      const inst = inp.getAttribute("data-inst");
      const field = inp.getAttribute("data-field");
      if (!newStats[inst]) newStats[inst] = { pelamar: 0, submit: 0 };
      newStats[inst][field] = Math.max(0, parseInt(inp.value || "0", 10) || 0);
    });
    applicantStats = newStats;
    applicantLabel = document.getElementById("stats-label-input").value.trim() || "Custom User Update";
    localStorage.setItem(
      STORAGE_STATS,
      JSON.stringify({
        baseVersion: B.applicantStatsVersion || "2026-12-04",
        label: applicantLabel,
        stats: applicantStats,
      })
    );
    recomputeAllScores();
    closeApplicantModal();
    runQuery();
  };

  window.resetApplicantStats = function () {
    localStorage.removeItem(STORAGE_STATS);
    loadStoredStats();
    recomputeAllScores();
    openApplicantModal();
    runQuery();
  };

  window.exportCSV = function () {
    if (!sortedRecords.length) return;
    const headers = [
      "instansi",
      "jabatan",
      "pengadaan",
      "jenisFormasi",
      "lokasi",
      "jumlah",
      "gajiMin",
      "gajiMax",
      "prodiCount",
      "agencyRatio",
      "microScore",
      "microLabel",
    ];
    const csv = [
      headers.join(","),
      ...sortedRecords.map((r) => headers.map((h) => `"${String(r[h] ?? "").replace(/"/g, '""')}"`).join(",")),
    ].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "sscasn_2026_filtered.csv";
    a.click();
  };

  function initUI() {
    loadStoredStats();
    hydrateBundle();
    recomputeAllScores();
    updateBmCount();
    checkSavedProfileBtn();

    const evSel = document.getElementById("f-event");
    evSel.innerHTML =
      `<option value="">Semua Event (${fmtNum(RECORDS.length)})</option>` +
      B.events.map((e) => `<option value="${escHtml(e.event_id)}">${escHtml(e.nama_event)} (${fmtNum(e.total_formasi)})</option>`).join("");

    const jSorted = [...B.jenjang].sort((a, b) => b[1] - a[1]);
    document.getElementById("f-jenjang").innerHTML =
      `<option value="">Semua</option>` + jSorted.map((j) => `<option value="${escHtml(j[0])}">${escHtml(j[0])}</option>`).join("");

    const jfSorted = [...B.jenisFormasi].sort();
    document.getElementById("f-jenis-formasi").innerHTML =
      `<option value="">Semua</option>` + jfSorted.map((j) => `<option value="${escHtml(j)}">${escHtml(j)}</option>`).join("");

    const instSorted = [...B.instansi].sort();
    document.getElementById("f-instansi").innerHTML =
      `<option value="">Semua Instansi (${instSorted.length})</option>` +
      instSorted.map((i) => `<option value="${escHtml(i)}">${escHtml(i)}</option>`).join("");

    document.addEventListener("click", (e) => {
      if (!e.target.closest("#f-pendidikan-input") && !e.target.closest("#prodi-suggest")) {
        document.getElementById("prodi-suggest").style.display = "none";
      }
    });

    // If user saved a personal profile in browser, load it; otherwise show all formations cleanly
    if (localStorage.getItem(STORAGE_PROFILE)) {
      loadMyProfile();
    } else {
      syncSortIndicators();
      runQuery();
    }
  }

  initUI();
})();
