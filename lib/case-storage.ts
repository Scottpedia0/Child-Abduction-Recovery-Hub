export interface VaultDocument {
    id: string;
    name: string;
    type: string;
    date: string;
    summary: string;
    extractedText: string;
    fileType: string;
    size: number;
    uploadedAt: string;
    cloudUrl?: string;
    isPublic?: boolean;
}

type VaultRecord = VaultDocument & { blob?: Blob; fileBlob?: Blob };
const storeName = 'documents';

async function vaultTransaction<T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore, tx: IDBTransaction) => () => T,
): Promise<T> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('RecoveryHubVault', 1);
        request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath: 'id' });
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
    });
    try {
        return await new Promise<T>((resolve, reject) => {
            const tx = db.transaction(storeName, mode);
            tx.onabort = () => reject(tx.error || new Error('Vault transaction aborted.'));
            try {
                const result = run(tx.objectStore(storeName), tx);
                tx.oncomplete = () => resolve(result());
            } catch (error) {
                tx.abort();
                reject(error);
            }
        });
    } finally {
        db.close();
    }
}

const getRecords = () => vaultTransaction('readonly', store => {
    const request = store.getAll();
    return () => request.result as VaultRecord[];
});

const metadata = ({ blob, fileBlob, ...doc }: VaultRecord) => doc;

export const getFilesFromLocalVault = async () => (await getRecords()).map(metadata);

export function saveFileToLocalVault(doc: VaultDocument, blob: Blob) {
    return vaultTransaction('readwrite', store => {
        store.add({ ...doc, blob });
        return () => undefined;
    });
}

export function updateVaultDocument(id: string, changes: Partial<VaultDocument>) {
    return vaultTransaction('readwrite', (store, tx) => {
        const request = store.get(id);
        request.onsuccess = () => {
            if (!request.result) { tx.abort(); return; }
            store.put({ ...request.result, ...changes, id });
        };
        return () => undefined;
    });
}

export function deleteFileFromLocalVault(id: string) {
    return vaultTransaction('readwrite', store => {
        store.delete(id);
        return () => undefined;
    });
}

const isCaseKey = (key: string) => key.startsWith('recoveryHub') || key.startsWith('LOCAL_CAMPAIGN_') ||
    ['actionItems', 'caseContacts', 'caseLogs', 'caseExpenses'].includes(key);

export const caseOwnerKey = 'recoveryHubSyncOwner';
export const pendingSyncKey = (uid: string, field: string) => `recoveryHubSyncPending:${uid}:${field}`;
const syncMetadata = (key: string) => key === caseOwnerKey || key.startsWith('recoveryHubSyncPending:');

// Existing installations have no recorded owner. Resolve only genuine conflicts on first linking.
export function caseFingerprint(value: unknown) {
    return JSON.stringify(value, (_key, current) => {
        if (!isObject(current)) return current;
        return Object.fromEntries(Object.keys(current).sort().map(key => [key, current[key]]));
    });
}

export function caseAccountDecision(owner: string | null, uid: string, localWork: boolean, conflictingCloud: boolean) {
    if (owner && owner !== uid) return 'different-account';
    if (!owner && localWork && conflictingCloud) return 'choose-local-or-separate';
    return 'sync';
}

function localCaseData(): Record<string, string> {
    const result: Record<string, string> = {};
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && isCaseKey(key)) result[key] = localStorage.getItem(key)!;
    }
    return result;
}

function replaceLocalData(data: Record<string, string>) {
    for (const key of Object.keys(localCaseData())) {
        if (localStorage.getItem(key) !== data[key]) localStorage.removeItem(key);
    }
    for (const [key, value] of Object.entries(data)) {
        if (localStorage.getItem(key) !== value) localStorage.setItem(key, value);
    }
}

function readDataUrl(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = reader.onabort = () => reject(reader.error || new Error('Could not read a document.'));
        reader.readAsDataURL(blob);
    });
}

export async function exportCaseBackup() {
    const records = await getRecords();
    const vaultFiles = await Promise.all(records.map(async record => {
        const blob = record.blob || record.fileBlob;
        if (!(blob instanceof Blob) || blob.size !== record.size) throw new Error('Missing or incomplete file: ' + record.name);
        return { id: record.id, name: record.name, dataUrl: await readDataUrl(blob) };
    }));
    return {
        version: '0.2.0',
        exportDate: new Date().toISOString(),
        localStorage: Object.fromEntries(Object.entries(localCaseData()).filter(([key]) => !syncMetadata(key)).map(([key, value]) => {
            try { return [key, JSON.parse(value)]; } catch { return [key, value]; }
        })),
        vaultMetadata: records.map(metadata),
        vaultFiles,
    };
}

function isObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validListEntry(key: string, entry: unknown) {
    if (!isObject(entry) || typeof entry.id !== 'string') return false;
    switch (key) {
        case 'caseLogs': return typeof entry.date === 'string' && typeof entry.description === 'string';
        case 'caseContacts':
        case 'recoveryHubContacts': return typeof entry.name === 'string';
        case 'caseExpenses': return typeof entry.amount === 'number' && Number.isFinite(entry.amount);
        default: return typeof entry.task === 'string' && (entry.subtasks == null ||
            (Array.isArray(entry.subtasks) && entry.subtasks.every(sub => isObject(sub) && typeof sub.text === 'string')));
    }
}

export function decodeCaseBackup(data: unknown) {
    if (!isObject(data) || data.version !== '0.2.0' || !isObject(data.localStorage) ||
        !Array.isArray(data.vaultMetadata) || !Array.isArray(data.vaultFiles)) {
        throw new Error('Choose a Recovery Hub v0.2.0 full backup.');
    }
    const entries: Record<string, string> = {};
    const lists = ['actionItems', 'recoveryHubItems', 'recoveryHubArchived', 'caseLogs', 'caseContacts', 'recoveryHubContacts', 'caseExpenses'];
    for (const [key, value] of Object.entries(data.localStorage)) {
        if (!isCaseKey(key) || syncMetadata(key)) continue;
        const raw = typeof value === 'string' ? value : JSON.stringify(value);
        if (lists.includes(key)) {
            const list: unknown = JSON.parse(raw);
            if (!Array.isArray(list) || list.some(item => !validListEntry(key, item))) throw new Error('Invalid list: ' + key);
        } else if (key === 'recoveryHubProfile' || key.startsWith('LOCAL_CAMPAIGN_') || key.startsWith('recoveryHubCampaignDraft:')) {
            const record: unknown = JSON.parse(raw);
            if (!isObject(record)) throw new Error('Invalid record: ' + key);
            if (key === 'recoveryHubProfile') {
                if (typeof record.isProfileComplete !== 'boolean' ||
                    (record.completedActions != null && !Array.isArray(record.completedActions)) ||
                    (record.dossierHistory != null && !Array.isArray(record.dossierHistory))) throw new Error('Invalid case profile.');
            } else if (record.links != null && (!Array.isArray(record.links) ||
                record.links.some(link => !isObject(link) || typeof link.label !== 'string' || typeof link.url !== 'string'))) {
                throw new Error('Invalid campaign links.');
            }
        }
        entries[key] = raw;
    }
    const files = new Map<string, Record<string, unknown>>();
    for (const file of data.vaultFiles) {
        if (!isObject(file) || typeof file.id !== 'string' || files.has(file.id) ||
            typeof file.name !== 'string' || typeof file.dataUrl !== 'string') throw new Error('Invalid document file.');
        files.set(file.id, file);
    }
    const records = data.vaultMetadata.map((doc: unknown) => {
        if (!isObject(doc) || typeof doc.id !== 'string' || typeof doc.name !== 'string' ||
            typeof doc.size !== 'number' || !Number.isSafeInteger(doc.size) || doc.size < 0) {
            throw new Error('Invalid document metadata.');
        }
        const file = files.get(doc.id);
        if (!file || file.name !== doc.name) throw new Error('Missing or mismatched file: ' + doc.name);
        files.delete(doc.id);
        const dataUrl = file.dataUrl as string;
        const prefix = /^data:([^,]*);base64,/i.exec(dataUrl);
        if (!prefix) throw new Error('Invalid file encoding: ' + doc.name);
        const bytes = Uint8Array.from(atob(dataUrl.slice(prefix[0].length)), char => char.charCodeAt(0));
        if (bytes.length !== doc.size) throw new Error('Incomplete file: ' + doc.name);
        return { ...doc, blob: new Blob([bytes], { type: typeof doc.fileType === 'string' ? doc.fileType : prefix[1] }) } as VaultRecord;
    });
    if (files.size) throw new Error('Document metadata is missing.');
    return { entries, records };
}

export async function replaceCaseData(entries: Record<string, string>, records: VaultRecord[]) {
    let previous: Record<string, string> | undefined;
    let storageError: unknown;
    try {
        await vaultTransaction('readwrite', (store, tx) => {
            let last: IDBRequest = store.clear();
            for (const record of records) last = store.add(record);
            // Apply local keys while the vault transaction can still be aborted.
            last.onsuccess = () => {
                try {
                    previous = localCaseData();
                    replaceLocalData(entries);
                } catch (error) {
                    storageError = error;
                    tx.abort();
                }
            };
            return () => undefined;
        });
    } catch (error) {
        if (previous) replaceLocalData(previous);
        throw storageError || error;
    }
}
