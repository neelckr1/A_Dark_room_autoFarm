'use strict';

const DEFAULT_SETTINGS = {
  enabled: false,
  autoGather: true,
  autoTraps: true,
  autoStoke: true,
  autoEvents: true,
  autoApplyWorkers: false,
  burnStockpile: false,
  notificationsEnabled: true,
  notifyCombat: true,
  notifyGoals: true,
  eventRules: {
    healVillagers: true,
    freeInvestigate: true,
    thiefAction: 'spare', // 'spare' | 'kill'
    generousTradeMinSurplus: 0, // 0 = disabled, else min reserve (e.g. 300, 1000)
    nomadBuyBaitMinFur: 0, // 0 = disabled, else min fur reserve
    shadyBuilderMinWood: 0 // 0 = disabled, else min wood reserve
  },
  resourceGoals: {},
  targets: { wood: 1 }
};

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get('adrSettings');
  if (!existing.adrSettings) {
    await chrome.storage.local.set({ adrSettings: DEFAULT_SETTINGS });
  }
  updateBadge(false, false);
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'STATUS_UPDATE' && sender?.tab) {
    updateBadge(Boolean(msg.enabled), Boolean(msg.combatActive), sender.tab.id);
    return;
  }

  if (msg.type === 'ALERT_NOTIFY') {
    handleAlertNotify(msg);
  }
});

async function handleAlertNotify(msg) {
  if (!chrome.notifications?.create) return;
  const data = await chrome.storage.local.get('adrSettings');
  const settings = { ...DEFAULT_SETTINGS, ...(data?.adrSettings || {}) };
  if (!settings.notificationsEnabled) return;
  if (msg.category === 'combat' && !settings.notifyCombat) return;
  if (msg.category === 'goal' && !settings.notifyGoals) return;

  const iconUrl = chrome.runtime?.getURL ? chrome.runtime.getURL('icons/icon128.png') : 'icons/icon128.png';
  chrome.notifications.create(msg.alertId || `adr-${Date.now()}`, {
    type: 'basic',
    iconUrl,
    title: msg.title || 'A Dark Room Farmer',
    message: msg.message || ''
  });
}

function updateBadge(enabled, combatActive, tabId) {
  const target = tabId ? { tabId } : {};
  if (combatActive) {
    chrome.action.setBadgeText({ text: 'CBT', ...target });
    chrome.action.setBadgeBackgroundColor({ color: '#d97706', ...target });
  } else if (enabled) {
    chrome.action.setBadgeText({ text: 'ON', ...target });
    chrome.action.setBadgeBackgroundColor({ color: '#16a34a', ...target });
  } else {
    chrome.action.setBadgeText({ text: 'OFF', ...target });
    chrome.action.setBadgeBackgroundColor({ color: '#475569', ...target });
  }
}
