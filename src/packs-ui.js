// Dedicated Full-Screen Offline Maps & Packs Subpage Controller
// Supports:
//  - Instant search across Country -> Region/State -> Sub-region + cities/peaks keywords
//  - Graduated 3-level drill-down with Download / Update / Remove at ANY level
//  - "Near Me" X-mile travel radius download + suggested overlapping packs
//  - Explicit "Check Updates" & "Update All" controls (never hides updates silently)
//  - Mobile-data & large-download size warnings + live cancellable progress

import { getNetworkInfo, formatBytesMb } from './datastore.js';
import { logInfo, logWarn } from './logger.js';

const RADIUS_STEPS_MI = [10, 25, 50, 75, 100, 150];
const RADIUS_STEPS_KM = [15, 40, 80, 120, 160, 240];
const KM_PER_MILE = 1.609344;

export class PacksPageController {
  constructor({
    datastore,
    getState,
    showToast,
    showConfirmModal,
    onDataChanged,
  }) {
    this.datastore = datastore;
    this.getState = getState;
    this.showToast = showToast;
    this.showConfirmModal = showConfirmModal;
    this.onDataChanged = onDataChanged;

    this.isOpen = false;
    this.activeTab = 'near'; // 'near' | 'browse' | 'downloaded'
    this.browseStack = []; // array of node IDs from root down
    this.radiusStepIdx = 2; // default: 50 mi / 80 km
    this.includeHorizonHalo = true;
    this.isDownloading = false;
    this.abortCtrl = null;
    this.installedState = null;

    // Bind DOM elements
    this.pageEl = document.getElementById('packs-page');
    this.backBtn = document.getElementById('packs-back-btn');
    this.checkUpdatesBtn = document.getElementById('packs-check-updates-btn');
    this.netBadge = document.getElementById('packs-net-badge');
    this.storageBadge = document.getElementById('packs-storage-badge');
    this.clearBtn = document.getElementById('packs-clear-btn');

    this.progressBox = document.getElementById('packs-progress-box');
    this.progressText = document.getElementById('packs-progress-text');
    this.progressBar = document.getElementById('packs-progress-fill');
    this.cancelDlBtn = document.getElementById('packs-cancel-dl-btn');

    this.updatesBanner = document.getElementById('packs-updates-banner');
    this.updatesBannerText = document.getElementById('packs-updates-text');
    this.updateAllBtn = document.getElementById('packs-update-all-btn');
    this.errorBanner = document.getElementById('packs-error-banner');
    this.errorBannerText = document.getElementById('packs-error-text');
    this.errorDismissBtn = document.getElementById('packs-error-dismiss-btn');

    this.searchInput = document.getElementById('packs-search-input');
    this.searchClearBtn = document.getElementById('packs-search-clear');
    this.tabsBar = document.getElementById('packs-tabs');
    this.tabBtns = [...document.querySelectorAll('.packs-tab-btn')];
    this.breadcrumbsEl = document.getElementById('packs-breadcrumbs');
    this.contentEl = document.getElementById('packs-content');

    this._bindEvents();
  }

  _bindEvents() {
    this.backBtn.addEventListener('click', () => this.close());
    this.checkUpdatesBtn.addEventListener('click', () => this.handleCheckUpdates());
    this.cancelDlBtn.addEventListener('click', () => {
      if (this.abortCtrl) this.abortCtrl.abort();
    });
    this.errorDismissBtn.addEventListener('click', () => {
      this.errorBanner.classList.add('hidden');
    });

    this.clearBtn.addEventListener('click', () => {
      this.showConfirmModal({
        title: 'Clear All Offline Maps?',
        body: 'This removes every downloaded terrain tile and peak pack from your device. You will need a connection to re-download them before going offline.',
        confirmLabel: 'Clear Offline Data',
        cancelLabel: 'Cancel',
        onConfirm: async () => {
          logInfo('PACKS', 'Clearing all offline data');
          await this.datastore.clearAllOfflineData();
          await this.render();
          await this.onDataChanged();
          this.showToast('All offline maps cleared');
        },
      });
    });

    this.updateAllBtn.addEventListener('click', async () => {
      const check = await this.datastore.checkForUpdates();
      if (!check.online) {
        this.showToast('Connect to the internet to download updates');
        return;
      }
      if (check.updates.length === 0) {
        this.showToast('All installed packs are already up to date');
        await this.render();
        return;
      }
      this.requestDownload({
        label: `${check.updates.length} Pack Update${check.updates.length === 1 ? '' : 's'}`,
        tileIds: [],
        leafPacks: check.updates,
        bytes: check.totalUpdateBytes,
      });
    });

    for (const btn of this.tabBtns) {
      btn.addEventListener('click', () => {
        this.activeTab = btn.dataset.tab;
        if (this.activeTab === 'browse') {
          this.browseStack = [];
        }
        this.render();
      });
    }

    this.searchInput.addEventListener('input', () => {
      this.searchClearBtn.classList.toggle('hidden', !this.searchInput.value.trim());
      this.renderBody();
    });

    this.searchClearBtn.addEventListener('click', () => {
      this.searchInput.value = '';
      this.searchClearBtn.classList.add('hidden');
      this.renderBody();
      this.searchInput.focus();
    });
  }

  async open(initialTab = null) {
    if (initialTab) {
      this.activeTab = initialTab;
      if (initialTab === 'browse') this.browseStack = [];
    }
    this.isOpen = true;
    this.pageEl.classList.remove('hidden');
    await this.render();
  }

  close() {
    this.isOpen = false;
    this.pageEl.classList.add('hidden');
  }

  updateNetworkBadge() {
    const net = getNetworkInfo();
    this.netBadge.textContent = net.label;
    this.netBadge.className = `net-badge ${
      !net.online ? 'offline' : net.isWifi ? 'wifi' : net.isCellular ? 'cellular' : ''
    }`;
  }

  async handleCheckUpdates() {
    const net = getNetworkInfo();
    if (!net.online) {
      this.showToast('You are offline — connect to check for updates');
      return;
    }
    this.checkUpdatesBtn.disabled = true;
    this.checkUpdatesBtn.textContent = 'Checking…';
    try {
      const res = await this.datastore.checkForUpdates();
      await this.render();
      await this.onDataChanged();
      if (res.updates.length > 0) {
        this.showToast(
          `${res.updates.length} pack update${res.updates.length === 1 ? '' : 's'} available (${formatBytesMb(res.totalUpdateBytes)})`
        );
      } else {
        this.showToast('All installed packs are up to date');
      }
    } catch (err) {
      this.showToast('Update check failed: ' + err.message);
    } finally {
      this.checkUpdatesBtn.disabled = false;
      this.checkUpdatesBtn.textContent = 'Check Updates';
    }
  }

  // Trigger a download with Wi-Fi vs Mobile Data warning & large-region (>150 MB) safeguard
  requestDownload({ label, tileIds, leafPacks, bytes, altAction = null }) {
    if (this.isDownloading) {
      this.showToast('A download is already in progress');
      return;
    }
    const net = getNetworkInfo();
    if (!net.online) {
      this.showToast('You are offline — connect to Wi-Fi to download maps');
      return;
    }

    const sizeStr = formatBytesMb(bytes);
    const tileCount = tileIds.length;
    const isVeryLarge = bytes >= 150 * 1024 * 1024;
    const warnCellular =
      (net.isCellular && bytes > 1024 * 1024) ||
      (net.isUnverifiedMobile && bytes > 5 * 1024 * 1024);

    if (warnCellular || isVeryLarge) {
      let title = 'Confirm Offline Download';
      let body = '';
      if (warnCellular) {
        title = net.isCellular ? 'Mobile Data Download Warning' : 'Confirm Download Size';
        body = `${net.isCellular ? `You are on ${net.label}.` : `Wi-Fi could not be verified (${net.label}).`} ` +
          `Downloading "${label}" will transfer ${sizeStr}` +
          `${tileCount > 0 ? ` (${tileCount} terrain tile${tileCount === 1 ? '' : 's'})` : ''}. ` +
          `Once saved, it works 100% offline.`;
      } else {
        title = `Large Download (${sizeStr})`;
        body = `"${label}" is ${sizeStr} across ${tileCount} terrain tiles. ` +
          `You can drill down to a smaller state/sub-region or use "Near Me" to minimise storage and download time.`;
      }

      this.showConfirmModal({
        title,
        body,
        confirmLabel: `Download (${sizeStr})`,
        altLabel: altAction ? altAction.label : null,
        cancelLabel: warnCellular ? 'Wait for Wi-Fi' : 'Cancel',
        onConfirm: () => this._runDownload({ label, tileIds, leafPacks }),
        onAlt: altAction ? altAction.onClick : null,
      });
      return;
    }

    this._runDownload({ label, tileIds, leafPacks });
  }

  async _runDownload({ label, tileIds, leafPacks }) {
    this.isDownloading = true;
    this.abortCtrl = new AbortController();
    this.errorBanner.classList.add('hidden');
    this.progressBox.classList.remove('hidden');
    this.progressBar.style.width = '2%';
    this.progressText.textContent = `Starting ${label}…`;

    const appState = this.getState();
    try {
      const res = await this.datastore.downloadSelection(
        {
          tileIds,
          leafPacks,
          label,
          priorityLat: appState.lat,
          priorityLon: appState.lon,
        },
        ({ label: stepLabel, pct, doneBytes, totalBytes }) => {
          this.progressBar.style.width = `${Math.max(2, pct)}%`;
          const sizePart = totalBytes > 0 ? ` · ${formatBytesMb(doneBytes)} / ${formatBytesMb(totalBytes)}` : '';
          this.progressText.textContent = `${stepLabel} (${pct}%${sizePart})`;
        },
        this.abortCtrl.signal
      );
      if (res?.failedItems?.length > 0) {
        const names = res.failedItems.slice(0, 3).map((x) => `${x.name} (${x.error})`).join(', ');
        logWarn('PACKS', `Download incomplete for "${label}": ${res.failedItems.length} failed (${names})`);
        this.errorBannerText.textContent = `${res.failedItems.length} item${res.failedItems.length === 1 ? '' : 's'} failed: ${names}. Tap Download again to retry.`;
        this.errorBanner.classList.remove('hidden');
        this.showToast(`Download incomplete (${res.failedItems.length} failed)`);
      } else {
        this.showToast(`${label} ready offline`);
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        logInfo('PACKS', `Download cancelled: "${label}"`);
        this.showToast('Download cancelled (completed tiles were kept)');
      } else {
        logWarn('PACKS', `Download failed for "${label}": ${err?.message || err}`);
        this.errorBannerText.textContent = 'Download failed: ' + err.message;
        this.errorBanner.classList.remove('hidden');
        this.showToast('Download failed: ' + err.message);
      }
    } finally {
      this.isDownloading = false;
      this.abortCtrl = null;
      this.progressBox.classList.add('hidden');
      await this.render();
      await this.onDataChanged();
    }
  }

  async _runRemove({ label, tileIds, leafPacks }) {
    const res = await this.datastore.removeSelection({ tileIds, leafPacks });
    await this.render();
    await this.onDataChanged();
    this.showToast(
      `Removed ${label} (${res.removedTiles} tile${res.removedTiles === 1 ? '' : 's'}, ${res.removedPacks} pack${res.removedPacks === 1 ? '' : 's'})`
    );
  }

  async render() {
    this.updateNetworkBadge();
    if (!this.datastore.catalog) {
      this.contentEl.innerHTML = `<div class="search-empty">Offline catalog not loaded yet. Connect briefly to browse regions.</div>`;
      return;
    }

    this.installedState = await this.datastore.getInstalledState();
    const sum = await this.datastore.getCacheSummary();
    this.storageBadge.textContent = sum.persisted
      ? `${sum.cachedTiles} tiles · ${formatBytesMb(sum.cachedBytes)} · Persistent`
      : `${sum.cachedTiles} tiles · ${formatBytesMb(sum.cachedBytes)}`;
    this.clearBtn.disabled = sum.cachedTiles === 0 && sum.installedLeafCount === 0;

    if (sum.outdatedLeafCount > 0) {
      this.updatesBannerText.textContent =
        `${sum.outdatedLeafCount} installed pack${sum.outdatedLeafCount === 1 ? ' has' : 's have'} updated peak data (${formatBytesMb(sum.updateBytes)})`;
      this.updatesBanner.classList.remove('hidden');
    } else {
      this.updatesBanner.classList.add('hidden');
    }

    for (const btn of this.tabBtns) {
      btn.classList.toggle('active', btn.dataset.tab === this.activeTab);
    }

    this.renderBody();
  }

  renderBody() {
    if (!this.datastore.catalog || !this.installedState) return;
    const q = this.searchInput.value.trim();

    if (q) {
      this.tabsBar.classList.add('hidden');
      this.breadcrumbsEl.classList.add('hidden');
      this._renderSearchResults(q);
      return;
    }

    this.tabsBar.classList.remove('hidden');
    if (this.activeTab === 'near') {
      this.breadcrumbsEl.classList.add('hidden');
      this._renderNearMe();
    } else if (this.activeTab === 'browse') {
      this._renderBrowse();
    } else {
      this.breadcrumbsEl.classList.add('hidden');
      this._renderDownloaded();
    }
  }

  _renderSearchResults(q) {
    const results = this.datastore.searchCatalog(q, this.installedState);
    this.contentEl.innerHTML = '';

    const hdr = document.createElement('div');
    hdr.className = 'packs-section-head';
    hdr.textContent = `${results.length} matching region${results.length === 1 ? '' : 's'} across all levels`;
    this.contentEl.appendChild(hdr);

    if (results.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'search-empty';
      empty.textContent = `No countries, states, counties, regions, cities, or peaks matching "${q}" in the global catalog.`;
      this.contentEl.appendChild(empty);
      return;
    }

    for (const st of results) {
      this.contentEl.appendChild(this._createNodeCard(st, { showBreadcrumb: true }));
    }
  }

  _renderNearMe() {
    const appState = this.getState();
    const hasLoc = typeof appState.lat === 'number' && typeof appState.lon === 'number' && Number.isFinite(appState.lat) && Number.isFinite(appState.lon);
    if (!hasLoc) {
      this.contentEl.innerHTML = '';
      const card = document.createElement('div');
      card.className = 'packs-radius-card';
      card.innerHTML =
        `<div><strong>Waiting for Location</strong>` +
        `<div class="pack-desc" style="margin-top:4px">Allow GPS location or enter manual coordinates in Settings to download maps around you — or browse all countries and regions worldwide.</div></div>`;
      const btnRow = document.createElement('div');
      btnRow.className = 'pack-actions';
      btnRow.style.marginTop = '10px';
      const browseBtn = document.createElement('button');
      browseBtn.type = 'button';
      browseBtn.className = 'pack-btn primary';
      browseBtn.textContent = 'Browse Worldwide Regions';
      browseBtn.addEventListener('click', () => {
        this.activeTab = 'browse';
        this.browseStack = [];
        this.render();
      });
      btnRow.appendChild(browseBtn);
      card.appendChild(btnRow);
      this.contentEl.appendChild(card);
      return;
    }

    const isMi = appState.distUnit === 'mi';
    const steps = isMi ? RADIUS_STEPS_MI : RADIUS_STEPS_KM;
    const stepVal = steps[this.radiusStepIdx] ?? steps[2];
    const plan = this.datastore.getRadiusPlan(
      appState.lat,
      appState.lon,
      isMi ? stepVal : stepVal / KM_PER_MILE,
      this.installedState,
      this.includeHorizonHalo,
      isMi ? null : stepVal
    );

    this.contentEl.innerHTML = '';

    // Travel Radius selector card
    const radiusCard = document.createElement('div');
    radiusCard.className = 'packs-radius-card';

    const rHead = document.createElement('div');
    rHead.className = 'packs-radius-head';
    const distDisplay = isMi ? `${stepVal} miles` : `${stepVal} km`;
    rHead.innerHTML =
      `<div><strong>Download Around Current Location</strong>` +
      `<div class="pack-desc">${appState.locationName} (${appState.lat.toFixed(4)}, ${appState.lon.toFixed(4)})</div></div>` +
      `<span class="pack-size">${distDisplay}</span>`;
    radiusCard.appendChild(rHead);

    const pillsRow = document.createElement('div');
    pillsRow.className = 'radius-pills';
    for (let idx = 0; idx < steps.length; idx++) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `radius-pill${idx === this.radiusStepIdx ? ' active' : ''}`;
      b.textContent = isMi ? `${steps[idx]} mi` : `${steps[idx]} km`;
      b.addEventListener('click', () => {
        this.radiusStepIdx = idx;
        this.renderBody();
      });
      pillsRow.appendChild(b);
    }
    radiusCard.appendChild(pillsRow);

    // Tall-mountain & cross-border outward horizon sightline buffer toggle
    const haloToggleRow = document.createElement('label');
    haloToggleRow.className = 'halo-toggle-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = this.includeHorizonHalo;
    cb.addEventListener('change', () => {
      this.includeHorizonHalo = cb.checked;
      this.renderBody();
    });
    const cbText = document.createElement('span');
    const reachDisplay = isMi
      ? `${Math.round(plan.haloMaxReachKm / KM_PER_MILE)} mi`
      : `${plan.haloMaxReachKm} km`;
    cbText.innerHTML =
      `<strong>Include surrounding horizon view</strong>` +
      (plan.haloTileCount > 0
        ? ` <span class="pack-desc">(+${plan.haloTileCount} sightline tiles, +${formatBytesMb(plan.haloMissingBytes)}, sees peaks up to ${plan.haloTallestPeakM.toLocaleString()}m out to ${reachDisplay})</span>`
        : ` <span class="pack-desc">(adds tiles &amp; cross-border peaks visible beyond travel zone)</span>`);
    haloToggleRow.appendChild(cb);
    haloToggleRow.appendChild(cbText);
    radiusCard.appendChild(haloToggleRow);

    if (!plan.inSupportedRegion) {
      const note = document.createElement('div');
      note.className = 'pack-desc';
      note.style.marginTop = '8px';
      note.textContent =
        'No land terrain tiles found at these coordinates (open ocean or polar region). Use Browse to pick a country or region.';
      radiusCard.appendChild(note);
    } else {
      const meta = document.createElement('div');
      meta.className = 'pack-desc';
      meta.style.marginTop = '8px';
      meta.textContent =
        `${plan.totalTileCount} terrain tile${plan.totalTileCount === 1 ? '' : 's'} ` +
        `(${plan.coreTileCount} core${this.includeHorizonHalo && plan.haloTileCount > 0 ? ` + ${plan.haloTileCount} horizon` : ''}, ${plan.cachedTileCount} cached) · ` +
        `${plan.leafPacks.length} feature pack${plan.leafPacks.length === 1 ? '' : 's'} · ` +
        `Total ${formatBytesMb(plan.totalBytes)}`;
      radiusCard.appendChild(meta);

      const actRow = document.createElement('div');
      actRow.className = 'pack-actions';
      actRow.style.marginTop = '8px';

      const stSpan = document.createElement('span');
      stSpan.className = `pack-status${plan.ready ? ' ok' : ''}`;
      stSpan.textContent = plan.ready
        ? `Ready offline (${distDisplay}${this.includeHorizonHalo ? ' + horizon' : ''})`
        : plan.missingTileIds.length === 0 && plan.updatePacks.length > 0
          ? `Feature updates available (${formatBytesMb(plan.missingBytes)})`
          : `${formatBytesMb(plan.missingBytes)} needed`;
      actRow.appendChild(stSpan);

      if (!plan.ready) {
        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'pack-btn primary';
        const isOnlyUpdate = plan.missingTileIds.length === 0 && plan.missingPacks.length === 0 && plan.updatePacks.length > 0;
        dlBtn.textContent = isOnlyUpdate
          ? `Update (${formatBytesMb(plan.missingBytes)})`
          : `Download ${distDisplay} (${formatBytesMb(plan.missingBytes)})`;
        dlBtn.addEventListener('click', () => {
          this.requestDownload({
            label: `${distDisplay}${this.includeHorizonHalo ? ' + Horizon View' : ' Core'}`,
            tileIds: plan.tileIds,
            leafPacks: plan.leafPacks,
            bytes: plan.missingBytes,
          });
        });
        actRow.appendChild(dlBtn);
      }
      radiusCard.appendChild(actRow);
    }

    this.contentEl.appendChild(radiusCard);

    // Suggested regional packs overlapping this travel radius
    if (plan.suggestedPacks.length > 0) {
      const hdr = document.createElement('div');
      hdr.className = 'packs-section-head';
      hdr.textContent = `Suggested Regional Packs Within ${distDisplay}`;
      this.contentEl.appendChild(hdr);

      for (const st of plan.suggestedPacks) {
        this.contentEl.appendChild(this._createNodeCard(st, { showBreadcrumb: true }));
      }
    }
  }

  _renderBrowse() {
    this.contentEl.innerHTML = '';

    // Resolve current parent node from browseStack
    let currentNode = null;
    const validStack = [];
    for (const id of this.browseStack) {
      const n = this.datastore.nodeById.get(id);
      if (n) {
        currentNode = n;
        validStack.push(id);
      }
    }
    this.browseStack = validStack;

    // Breadcrumb trail
    this.breadcrumbsEl.classList.remove('hidden');
    this.breadcrumbsEl.innerHTML = '';

    const rootCrumb = document.createElement('button');
    rootCrumb.type = 'button';
    rootCrumb.className = `crumb-btn${!currentNode ? ' active' : ''}`;
    rootCrumb.textContent = 'World';
    rootCrumb.addEventListener('click', () => {
      this.browseStack = [];
      this.renderBody();
    });
    this.breadcrumbsEl.appendChild(rootCrumb);

    for (let i = 0; i < this.browseStack.length; i++) {
      const sep = document.createElement('span');
      sep.className = 'crumb-sep';
      sep.textContent = '›';
      this.breadcrumbsEl.appendChild(sep);

      const n = this.datastore.nodeById.get(this.browseStack[i]);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `crumb-btn${i === this.browseStack.length - 1 ? ' active' : ''}`;
      btn.textContent = n.name;
      const depth = i + 1;
      btn.addEventListener('click', () => {
        this.browseStack = this.browseStack.slice(0, depth);
        this.renderBody();
      });
      this.breadcrumbsEl.appendChild(btn);
    }

    // If drilled into a Country or Region/State, show "Download Entire [Parent]" card at the top!
    if (currentNode) {
      const parentStatus = this.datastore.computeNodeStatus(currentNode, this.installedState);
      const allCard = this._createNodeCard(parentStatus, {
        isParentBanner: true,
        customTitle: `Entire ${currentNode.name}`,
      });
      this.contentEl.appendChild(allCard);

      const subHdr = document.createElement('div');
      subHdr.className = 'packs-section-head';
      subHdr.textContent =
        currentNode.level === 'continent'
          ? `Countries in ${currentNode.name} (${currentNode.children.length})`
          : currentNode.level === 'country'
            ? `Regions / States in ${currentNode.name} (${currentNode.children.length})`
            : `Sub-regions in ${currentNode.name} (${currentNode.children.length})`;
      this.contentEl.appendChild(subHdr);
    } else {
      const hdr = document.createElement('div');
      hdr.className = 'packs-section-head';
      hdr.textContent = 'Browse Worldwide (Continent › Country › Region › Sub-region)';
      this.contentEl.appendChild(hdr);
    }

    const list = currentNode ? currentNode.children || [] : this.datastore.catalog.tree || [];
    for (const node of list) {
      const st = this.datastore.computeNodeStatus(node, this.installedState);
      this.contentEl.appendChild(this._createNodeCard(st, { showBreadcrumb: false }));
    }
  }

  _renderDownloaded() {
    this.contentEl.innerHTML = '';
    const installed = [];
    for (const lp of this.datastore.leafPacks) {
      const st = this.datastore.computeNodeStatus(lp, this.installedState);
      if (st.installed || st.partial || st.updateAvailable) {
        installed.push(st);
      }
    }
    installed.sort((a, b) => (b.updateAvailable ? 1 : 0) - (a.updateAvailable ? 1 : 0) || b.cachedBytes - a.cachedBytes);

    const hdr = document.createElement('div');
    hdr.className = 'packs-section-head';
    hdr.textContent = `Downloaded Packs (${installed.length})`;
    this.contentEl.appendChild(hdr);

    if (installed.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'search-empty';
      empty.textContent =
        'No offline packs downloaded yet. Switch to "Near Me" for a 50-mile download around you, or "Browse" to pick a country or region.';
      this.contentEl.appendChild(empty);
      return;
    }

    for (const st of installed) {
      this.contentEl.appendChild(this._createNodeCard(st, { showBreadcrumb: true }));
    }
  }

  _createNodeCard(st, { showBreadcrumb = false, isParentBanner = false, customTitle = null } = {}) {
    const canDrill = !isParentBanner && !st.isLeaf && st.childCount > 0;
    const card = document.createElement('div');
    card.className = `pack-card${st.installed && !st.updateAvailable ? ' installed' : ''}${
      st.updateAvailable ? ' has-update' : ''
    }${isParentBanner ? ' parent-banner' : ''}`;

    // Top clickable area (drills down if non-leaf)
    const topEl = document.createElement(canDrill ? 'button' : 'div');
    if (canDrill) topEl.type = 'button';
    topEl.className = `pack-card-top${canDrill ? ' drillable' : ''}`;

    const head = document.createElement('div');
    head.className = 'pack-head';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'pack-title-wrap';
    const nameEl = document.createElement('span');
    nameEl.className = 'pack-name';
    nameEl.textContent = customTitle || st.name;
    titleWrap.appendChild(nameEl);

    if (canDrill) {
      const chev = document.createElement('span');
      chev.className = 'pack-chevron';
      chev.textContent = `${st.childCount} sub-areas ›`;
      titleWrap.appendChild(chev);
    }
    head.appendChild(titleWrap);

    const sizeEl = document.createElement('span');
    sizeEl.className = 'pack-size';
    sizeEl.textContent = formatBytesMb(st.totalBytes);
    head.appendChild(sizeEl);
    topEl.appendChild(head);

    if (showBreadcrumb && st.pathStr && st.pathStr !== st.name) {
      const crumb = document.createElement('div');
      crumb.className = 'pack-breadcrumb-sub';
      crumb.textContent = st.pathStr;
      topEl.appendChild(crumb);
    }

    const desc = document.createElement('div');
    desc.className = 'pack-desc';
    const baseDesc = st.node.desc ? `${st.node.desc} · ` : '';
    desc.textContent = `${baseDesc}${st.totalTiles} tile${st.totalTiles === 1 ? '' : 's'} · ${st.peaksCount.toLocaleString()} features`;
    topEl.appendChild(desc);

    if (st.matchedPlaces && st.matchedPlaces.length > 0) {
      const matchEl = document.createElement('div');
      matchEl.className = 'pack-match-hint';
      matchEl.textContent = `Includes: ${st.matchedPlaces.join(', ')}`;
      topEl.appendChild(matchEl);
    }

    if (canDrill) {
      topEl.addEventListener('click', () => {
        // Build full path from root to this node so drilling works seamlessly even from Search results!
        const chain = [];
        let cur = st.node;
        while (cur) {
          chain.unshift(cur.id);
          cur = cur._parentId ? this.datastore.nodeById.get(cur._parentId) : null;
        }
        this.searchInput.value = '';
        this.searchClearBtn.classList.add('hidden');
        this.activeTab = 'browse';
        this.browseStack = chain;
        this.render();
      });
    }
    card.appendChild(topEl);

    // Bottom action bar: Status + Update / Download / Remove buttons at ANY level
    const actions = document.createElement('div');
    actions.className = 'pack-actions';

    const statusEl = document.createElement('span');
    statusEl.className = `pack-status${
      st.updateAvailable ? ' update' : st.installed ? ' ok' : ''
    }`;
    if (st.updateAvailable) {
      statusEl.textContent = `Update available (${formatBytesMb(st.updateBytes)})`;
    } else if (st.installed) {
      statusEl.textContent = `Up to date (${st.cachedTiles}/${st.totalTiles} tiles)`;
    } else if (st.partial) {
      statusEl.textContent = `${st.cachedTiles}/${st.totalTiles} tiles cached`;
    } else {
      statusEl.textContent = 'Not downloaded';
    }
    actions.appendChild(statusEl);

    const btnGroup = document.createElement('div');
    btnGroup.className = 'pack-btn-group';

    if (st.updateAvailable) {
      const updBtn = document.createElement('button');
      updBtn.type = 'button';
      updBtn.className = 'pack-btn update';
      updBtn.textContent = `Update (${formatBytesMb(st.updateBytes)})`;
      updBtn.addEventListener('click', () => {
        this.requestDownload({
          label: `${st.name} Update`,
          tileIds: [],
          leafPacks: st.updatePacks,
          bytes: st.updateBytes,
        });
      });
      btnGroup.appendChild(updBtn);
    }

    if (!st.installed) {
      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'pack-btn primary';
      dlBtn.textContent = `Download (${formatBytesMb(st.missingBytes)})`;
      dlBtn.addEventListener('click', () => {
        // For leaf / region downloads (<= 40 tiles), automatically offer the physics sightline halo (including cross-border mountains!)
        if (this.includeHorizonHalo && st.node._tileIds.length <= 40) {
          const halo = this.datastore.computeSightlineHalo(
            st.node._tileIds,
            st.node._leafPacks,
            this.installedState,
            st.node.bbox || null
          );
          if (halo.haloTileIds.length > 0 && halo.haloMissingBytes > 0) {
            const fullTileIds = [...new Set([...st.node._tileIds, ...halo.haloTileIds])];
            const fullPacks = [...st.node._leafPacks, ...halo.haloLeafPacks];
            const fullMissing = st.missingBytes + halo.haloMissingBytes;
            const reachKm = halo.maxReachKm;
            const appState = this.getState();
            const reachStr = appState.distUnit === 'mi'
              ? `${Math.round(reachKm / KM_PER_MILE)} mi`
              : `${reachKm} km`;
            this.showConfirmModal({
              title: `Download ${st.name}`,
              body:
                `Include surrounding horizon terrain (+${halo.haloTileIds.length} tiles, +${formatBytesMb(halo.haloMissingBytes)}) so distant peaks up to ${halo.tallestPeakM.toLocaleString()}m (out to ${reachStr}) and cross-border skylines are visible from the edges of ${st.name}?`,
              confirmLabel: `With Horizon View (${formatBytesMb(fullMissing)})`,
              altLabel: `Core Area Only (${formatBytesMb(st.missingBytes)})`,
              cancelLabel: 'Cancel',
              onConfirm: () =>
                this.requestDownload({
                  label: `${st.name} + Horizon View`,
                  tileIds: fullTileIds,
                  leafPacks: fullPacks,
                  bytes: fullMissing,
                }),
              onAlt: () =>
                this.requestDownload({
                  label: st.name,
                  tileIds: st.node._tileIds,
                  leafPacks: st.node._leafPacks,
                  bytes: st.missingBytes,
                }),
            });
            return;
          }
        }
        this.requestDownload({
          label: st.name,
          tileIds: st.node._tileIds,
          leafPacks: st.node._leafPacks,
          bytes: st.missingBytes,
        });
      });
      btnGroup.appendChild(dlBtn);
    }

    if (st.installed || st.partial) {
      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'pack-btn';
      rmBtn.textContent = 'Remove';
      rmBtn.addEventListener('click', () => {
        this._runRemove({
          label: st.name,
          tileIds: st.node._tileIds,
          leafPacks: st.node._leafPacks,
        });
      });
      btnGroup.appendChild(rmBtn);
    }

    actions.appendChild(btnGroup);
    card.appendChild(actions);
    return card;
  }
}
