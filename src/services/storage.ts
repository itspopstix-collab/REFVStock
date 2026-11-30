import { AppDatabaseState, PosConnectionSettings } from '../types';
import { createInitialSeedState } from './seedData';
import {
  getActiveBackend,
  getPendingOrdersCount,
  isOnline,
  markStateDirty,
  pullStateFromActiveCloud,
  pushStateToActiveCloud,
} from './offlineSync';
import { persistJson, readPersistedJson } from './nativeStorage';

const STORAGE_KEY = 'refv_stock_boothbook_db_v2';
try {
  localStorage.removeItem('boothbook_db_v1');
  localStorage.removeItem('boothbook_db_clean_v2');
  localStorage.removeItem('refv_cost_pnl_db_v1');
} catch {
  // ignore
}

export type SyncStatusInfo = {
  diskSaved: boolean;
  cloudSynced: boolean;
  lastSavedAt: string;
  message: string;
  pendingCount?: number;
  offline?: boolean;
};

let saveDebounceTimer: ReturnType<typeof setTimeout> | null = null;

const DEFAULT_PRICE_MAP: Record<string, number> = {
  Original: 79,
  Premium: 89,
  Signature: 99,
};

export function ensureEventSnapshots(rawState: AppDatabaseState): AppDatabaseState {
  const seed = createInitialSeedState();
  const state: AppDatabaseState = {
    ...seed,
    ...rawState,
    settings: {
      ...seed.settings,
      ...(rawState.settings || {}),
      sheetId: rawState.settings?.sheetId || seed.settings.sheetId,
      appsScriptUrl: rawState.settings?.appsScriptUrl || seed.settings.appsScriptUrl,
      googleSheetUrl: rawState.settings?.googleSheetUrl || seed.settings.googleSheetUrl,
      shopName: rawState.settings?.shopName || seed.settings.shopName,
      branchName: rawState.settings?.branchName || seed.settings.branchName,
      promptPayNumber: rawState.settings?.promptPayNumber || seed.settings.promptPayNumber,
      priceCategories:
        rawState.settings?.priceCategories && rawState.settings.priceCategories.length > 0
          ? rawState.settings.priceCategories
          : seed.settings.priceCategories,
    },
    packagingItems:
      Array.isArray(rawState.packagingItems) && rawState.packagingItems.length > 0
        ? rawState.packagingItems
        : seed.packagingItems,
    packagingLots:
      Array.isArray(rawState.packagingLots) && rawState.packagingLots.length > 0
        ? rawState.packagingLots
        : seed.packagingLots,
    ingredients:
      Array.isArray(rawState.ingredients) && rawState.ingredients.length > 0
        ? rawState.ingredients
        : seed.ingredients,
    ingredientLots:
      Array.isArray(rawState.ingredientLots) && rawState.ingredientLots.length > 0
        ? rawState.ingredientLots
        : seed.ingredientLots,
    recipes: (Array.isArray(rawState.recipes) && rawState.recipes.length > 0
      ? rawState.recipes
      : seed.recipes
    ).map((r) => {
      const cat = r.category || 'Original';
      const img = r.image && r.image.startsWith('/images/') ? r.image.slice(1) : r.image;
      return {
        ...r,
        image: img,
        priceCategoryId: r.priceCategoryId || cat,
        sellingPrice: r.sellingPrice ?? DEFAULT_PRICE_MAP[cat] ?? 79,
        unitLabel: r.unitLabel || 'ถ้วย',
      };
    }),
    events:
      Array.isArray(rawState.events) && rawState.events.length > 0
        ? rawState.events
        : seed.events,
  };

  const events = (state.events || []).map((ev) => {
    const snaps =
      ev.recipeSnapshots && ev.recipeSnapshots.length > 0
        ? ev.recipeSnapshots
        : JSON.parse(JSON.stringify(state.recipes || []));
    return {
      ...ev,
      recipeSnapshots: snaps,
    };
  });
  return { ...state, events };
}

export async function saveToDiskFile(state: AppDatabaseState): Promise<boolean> {
  try {
    const res = await fetch('/api/db', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function loadAppState(): AppDatabaseState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      const seed = ensureEventSnapshots(createInitialSeedState());
      localStorage.setItem(STORAGE_KEY, JSON.stringify(seed));
      return seed;
    }
    const parsed = JSON.parse(raw) as AppDatabaseState;
    if (!parsed || !Array.isArray(parsed.recipes) || !Array.isArray(parsed.events)) {
      const seed = ensureEventSnapshots(createInitialSeedState());
      localStorage.setItem(STORAGE_KEY, JSON.stringify(seed));
      return seed;
    }
    return ensureEventSnapshots(parsed);
  } catch {
    return ensureEventSnapshots(createInitialSeedState());
  }
}

/**
 * โหลดข้อมูลล่าสุดจาก Cloud ที่เลือก (Supabase หรือ Google Sheets)
 * หากออฟไลน์หรือยังไม่มีข้อมูลบน Cloud จะใช้ข้อมูลสำรองใน Local Storage ของเครื่องทันที
 */
export async function loadStateFromDiskOrCloud(
  currentState: AppDatabaseState
): Promise<{ state: AppDatabaseState; source: 'local' | 'cloud' | 'seed' }> {
  let bestLocalState = ensureEventSnapshots(currentState);

  // 1. ลองอ่านจาก /api/db (ไฟล์ data/database.json ในเครื่อง) ก่อน
  try {
    const diskRes = await fetch('/api/db', { cache: 'no-store' });
    if (diskRes.ok) {
      const diskData = (await diskRes.json()) as AppDatabaseState;
      if (diskData && Array.isArray(diskData.recipes) && diskData.recipes.length > 0) {
        bestLocalState = ensureEventSnapshots(diskData);
        await persistJson(STORAGE_KEY, bestLocalState);
      }
    }
  } catch {
    // ignore
  }

  // 2. กู้คืนจากพื้นที่ถาวรของอุปกรณ์ (iOS Native Directory.Data / IndexedDB)
  try {
    const persisted = await readPersistedJson<AppDatabaseState>(STORAGE_KEY);
    if (persisted && Array.isArray(persisted.recipes) && persisted.recipes.length > 0) {
      bestLocalState = ensureEventSnapshots(persisted);
    }
  } catch {
    // ignore
  }

  // 3. ถ้าออนไลน์อยู่ ลองดึงข้อมูลล่าสุดจาก Google Sheets (Tax_DB_State)
  try {
    const cloudData = await pullStateFromActiveCloud(bestLocalState.settings);
    if (cloudData && Array.isArray(cloudData.recipes) && cloudData.recipes.length > 0) {
      const normalized = ensureEventSnapshots(cloudData);
      await persistJson(STORAGE_KEY, normalized);
      void saveToDiskFile(normalized);
      return { state: normalized, source: 'cloud' };
    }
  } catch (err) {
    console.warn('Could not pull from cloud, using native/local backup:', err);
  }

  return { state: bestLocalState, source: 'local' };
}

export async function pushDatabaseToGoogleSheets(state: AppDatabaseState): Promise<boolean> {
  try {
    return await pushStateToActiveCloud(state);
  } catch {
    return false;
  }
}

export async function pullDatabaseFromGoogleSheets(
  settings: PosConnectionSettings
): Promise<AppDatabaseState | null> {
  try {
    const st = await pullStateFromActiveCloud(settings);
    return st && Array.isArray(st.recipes) ? ensureEventSnapshots(st) : null;
  } catch {
    return null;
  }
}

export function saveAppState(
  state: AppDatabaseState,
  onStatusChange?: (status: SyncStatusInfo) => void
): void {
  // 1. สำรองข้อมูลลงพื้นที่ถาวรของเครื่องนี้ทันที (iOS Native Directory.Data / IndexedDB + localStorage + data/database.json)
  void persistJson(STORAGE_KEY, state);
  void saveToDiskFile(state);

  const timeStr = new Date().toLocaleTimeString('th-TH');
  const backendLabel =
    getActiveBackend(state.settings) === 'google_sheets' ? 'Google Sheets' : 'Supabase';

  if (!isOnline()) {
    markStateDirty(true);
    if (onStatusChange) {
      onStatusChange({
        diskSaved: true,
        cloudSynced: false,
        lastSavedAt: timeStr,
        offline: true,
        pendingCount: getPendingOrdersCount(),
        message: `โหมดออฟไลน์: สำรองข้อมูลในเครื่องแล้ว (รอซิงค์ขึ้น ${backendLabel} เมื่อต่อเน็ต)`,
      });
    }
    return;
  }

  if (saveDebounceTimer) clearTimeout(saveDebounceTimer);
  saveDebounceTimer = setTimeout(async () => {
    const cloudOk = await pushDatabaseToGoogleSheets(state);
    if (onStatusChange) {
      onStatusChange({
        diskSaved: true,
        cloudSynced: cloudOk,
        lastSavedAt: new Date().toLocaleTimeString('th-TH'),
        offline: !isOnline(),
        pendingCount: getPendingOrdersCount(),
        message: cloudOk
          ? `สำรองในเครื่อง + ซิงค์ขึ้น ${backendLabel} สำเร็จ (${new Date().toLocaleTimeString('th-TH')})`
          : `สำรองในเครื่องแล้ว (รอซิงค์ขึ้น ${backendLabel} ภายหลัง)`,
      });
    }
  }, 1000);
}

export function saveLocalStateOnly(state: AppDatabaseState): void {
  void persistJson(STORAGE_KEY, state);
}

export function resetToDemoState(): AppDatabaseState {
  const seed = ensureEventSnapshots(createInitialSeedState());
  saveAppState(seed);
  return seed;
}

export function clearDemoTransactionsOnly(current: AppDatabaseState): AppDatabaseState {
  const cleaned: AppDatabaseState = {
    ...current,
    packagingLots: [],
    ingredientLots: current.ingredientLots,
    events: [],
  };
  saveAppState(cleaned);
  return cleaned;
}

export function formatBaht(n: number, decimals = 2): string {
  const val = Number(n) || 0;
  const sign = val < 0 ? '-' : '';
  const abs = Math.abs(val);
  return (
    sign +
    '฿' +
    abs.toLocaleString('th-TH', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    })
  );
}

export function formatSignedBaht(n: number, decimals = 2): string {
  const val = Number(n) || 0;
  const sign = val > 0 ? '+' : val < 0 ? '-' : '';
  const abs = Math.abs(val);
  return (
    sign +
    '฿' +
    abs.toLocaleString('th-TH', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    })
  );
}
