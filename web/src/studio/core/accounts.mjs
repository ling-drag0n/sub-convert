import { canConvertSelection, chooseCompatibleFormat, deduplicateCredentials } from "../domain/credentials.mjs";
import { createWorkspaceStore } from "./workspace-store.mjs";

export function createAccountsStore(initial = {}) {
  const store = createWorkspaceStore({
    records: [],
    selected: new Set(),
    capabilities: null,
    format: "sub2api",
    view: "convert",
    ...initial
  });

  function records() {
    return store.get().records;
  }

  function selectedRecords() {
    const state = store.get();
    return state.records.filter(record => state.selected.has(record.uid));
  }

  function coordinatedFormat(records, selected, currentFormat) {
    return chooseCompatibleFormat(
      records.filter(record => selected.has(record.uid)),
      currentFormat
    );
  }

  function replace(nextRecords, issues = []) {
    const records = deduplicateCredentials(nextRecords);
    const selected = new Set(records.map(record => record.uid));
    return store.patch({
      records,
      issues,
      selected,
      format: coordinatedFormat(records, selected, store.get().format)
    });
  }

  function merge(nextRecords, issues = []) {
    const current = store.get();
    const records = deduplicateCredentials([...current.records, ...nextRecords]);
    const selected = new Set(records.map(record => record.uid));
    return store.patch({
      records,
      issues: [...(current.issues || []), ...issues],
      selected,
      format: coordinatedFormat(records, selected, current.format)
    });
  }

  function setSelected(uid, selected) {
    const current = store.get();
    if (selected && !current.records.some(record => record.uid === uid)) return;
    const next = new Set(current.selected);
    selected ? next.add(uid) : next.delete(uid);
    store.patch({
      selected: next,
      format: coordinatedFormat(current.records, next, current.format)
    });
  }

  function selectVisible(recordsToSelect, selected) {
    const current = store.get();
    const validUids = new Set(current.records.map(record => record.uid));
    const next = new Set([...current.selected].filter(uid => validUids.has(uid)));
    for (const record of recordsToSelect) {
      if (!validUids.has(record.uid)) continue;
      selected ? next.add(record.uid) : next.delete(record.uid);
    }
    store.patch({
      selected: next,
      format: coordinatedFormat(current.records, next, current.format)
    });
  }

  function clear() {
    const current = store.get();
    store.patch({
      records: [],
      issues: [],
      selected: new Set(),
      format: chooseCompatibleFormat([], current.format)
    });
  }

  function updateRecord(uid, nextRecord) {
    const current = store.get();
    const index = current.records.findIndex(record => record.uid === uid);
    if (index < 0) return false;
    const records = current.records.slice();
    records[index] = nextRecord;
    const validUids = new Set(records.map(record => record.uid));
    const selected = new Set(
      [...current.selected].filter(selectedUid => validUids.has(selectedUid))
    );
    if (current.selected.has(uid)) {
      selected.add(nextRecord.uid);
    }
    store.patch({
      records,
      selected,
      format: coordinatedFormat(records, selected, current.format)
    });
    return true;
  }

  function setFormat(format) {
    const current = store.get();
    if (!canConvertSelection(selectedRecords(), format)) return false;
    store.patch({ format });
    return true;
  }

  return Object.freeze({
    store,
    get: store.get,
    subscribe: store.subscribe,
    records,
    selectedRecords,
    replace,
    merge,
    updateRecord,
    setFormat,
    setSelected,
    selectVisible,
    clear,
    dispose: store.dispose
  });
}
