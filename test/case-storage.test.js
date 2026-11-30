import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import {
    caseAccountDecision, caseFingerprint, caseOwnerKey, pendingSyncKey, decodeCaseBackup, exportCaseBackup, getFilesFromLocalVault, replaceCaseData,
    saveFileToLocalVault, updateVaultDocument, deleteFileFromLocalVault,
} from '../lib/case-storage.ts';

const makeDoc = (id, text) => ({
    id, name: id + '.txt', type: 'Evidence', date: '2026-11-30', summary: '', extractedText: '',
    fileType: 'text/plain', size: new Blob([text]).size, uploadedAt: '2026-11-30T00:00:00Z',
});

beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
    const entries = new Map();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
        get length() { return entries.size; },
        key: i => [...entries.keys()][i],
        getItem: key => entries.get(key) ?? null,
        setItem: (key, value) => entries.set(key, value),
        removeItem: key => entries.delete(key),
    } });
    globalThis.FileReader = class {
        async readAsDataURL(blob) {
            this.result = 'data:' + blob.type + ';base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64');
            this.onload();
        }
    };
});

test('v0.2 backup restores original bytes, updated metadata, and empty files', async () => {
    localStorage.setItem('caseContacts', '[{"id":"c","name":"Test contact","role":"Parent"}]');
    localStorage.setItem('recoveryHubLastView', 'caseJournal');
    localStorage.setItem('unrelated', 'keep');
    const original = makeDoc('hello', 'original ✓');
    await saveFileToLocalVault(original, new Blob(['original ✓'], { type: original.fileType }));
    await saveFileToLocalVault(makeDoc('empty', ''), new Blob([], { type: 'text/plain' }));
    await updateVaultDocument('hello', { summary: 'Edited summary' });
    const backup = await exportCaseBackup();
    assert.equal(backup.localStorage.unrelated, undefined);
    assert.equal(backup.vaultFiles.length, 2);
    const decoded = decodeCaseBackup(JSON.parse(JSON.stringify(backup)));
    assert.equal(await decoded.records.find(doc => doc.id === 'hello').blob.text(), 'original ✓');
    await replaceCaseData({}, []);
    assert.equal(localStorage.getItem('caseContacts'), null);
    assert.equal(localStorage.getItem('unrelated'), 'keep');
    assert.deepEqual(await getFilesFromLocalVault(), []);
    localStorage.setItem('caseLogs', '[]');
    await replaceCaseData(decoded.entries, decoded.records);
    const restored = await exportCaseBackup();
    assert.deepEqual(restored.vaultFiles, backup.vaultFiles);
    assert.deepEqual(restored.vaultMetadata, backup.vaultMetadata);
    assert.deepEqual(restored.localStorage, backup.localStorage);
    assert.equal(localStorage.getItem('caseLogs'), null);
});

test('invalid or incomplete backups are rejected before replacement', async () => {
    await saveFileToLocalVault(makeDoc('old', 'old'), new Blob(['old'], { type: 'text/plain' }));
    const original = await exportCaseBackup();
    for (const change of [
        draft => { draft.version = '0.99'; },
        draft => { delete draft.vaultMetadata; },
        draft => { draft.localStorage.caseLogs = 'not an array'; },
        draft => { draft.localStorage.recoveryHubItems = [{}]; },
        draft => { draft.vaultFiles[0].dataUrl = 'https://example.invalid/file'; },
        draft => { draft.vaultFiles[0].dataUrl = 'data:text/plain;base64,YQ=='; },
        draft => { draft.vaultFiles.pop(); },
        draft => { draft.vaultMetadata.pop(); },
        draft => { draft.vaultFiles.push(draft.vaultFiles[0]); },
    ]) {
        const draft = structuredClone(original);
        change(draft);
        assert.throws(() => decodeCaseBackup(draft));
    }
    assert.deepEqual((await exportCaseBackup()).vaultFiles, original.vaultFiles);
});

test('quota failure after a partial local replacement rolls back old case keys and documents', async () => {
    localStorage.setItem('caseLogs', '[{"id":"old"}]');
    localStorage.setItem('recoveryHubLastView', 'caseJournal');
    await saveFileToLocalVault(makeDoc('old', 'old'), new Blob(['old'], { type: 'text/plain' }));
    const write = localStorage.setItem;
    localStorage.setItem = (key, value) => {
        if (key === 'recoveryHubLastView' && value === 'expenses') throw new Error('QuotaExceededError');
        write(key, value);
    };
    await assert.rejects(replaceCaseData({ caseContacts: '[]', recoveryHubLastView: 'expenses' }, []), /QuotaExceededError/);
    assert.equal(localStorage.getItem('caseContacts'), null);
    assert.equal(localStorage.getItem('caseLogs'), '[{"id":"old"}]');
    assert.equal(localStorage.getItem('recoveryHubLastView'), 'caseJournal');
    assert.deepEqual((await getFilesFromLocalVault()).map(doc => doc.id), ['old']);
});

test('asynchronous IndexedDB request failure rolls back the entire replacement', async () => {
    localStorage.setItem('caseContacts', '[]');
    await saveFileToLocalVault(makeDoc('old', 'old'), new Blob(['old']));
    const record = { ...makeDoc('new', 'abc'), blob: new Blob(['abc']) };
    await assert.rejects(replaceCaseData({ caseLogs: '[]' }, [record, record]));
    assert.deepEqual((await getFilesFromLocalVault()).map(doc => doc.id), ['old']);
    assert.equal(localStorage.getItem('caseContacts'), '[]');
    assert.equal(localStorage.getItem('caseLogs'), null);
});

test('file-reader errors reject export without reporting a partial backup', async () => {
    await saveFileToLocalVault(makeDoc('file', 'abc'), new Blob(['abc']));
    globalThis.FileReader = class { readAsDataURL() { this.error = new Error('Read failed'); this.onerror(); } };
    await assert.rejects(exportCaseBackup(), /Read failed/);
});

test('late analysis cannot recreate a deleted document', async () => {
    await saveFileToLocalVault(makeDoc('old', ''), new Blob());
    await deleteFileFromLocalVault('old');
    await assert.rejects(updateVaultDocument('old', { summary: 'Late response' }));
    assert.deepEqual(await getFilesFromLocalVault(), []);
});

test('case linking protects ownership and preserves distinct signed-out and cloud copies', () => {
    assert.equal(caseAccountDecision('first', 'second', true, false), 'different-account');
    assert.equal(caseAccountDecision(null, 'second', true, true), 'choose-local-or-separate');
    assert.equal(caseAccountDecision('first', 'first', true, true), 'sync');
    assert.equal(caseAccountDecision(null, 'first', false, true), 'sync');
    assert.equal(caseAccountDecision(null, 'first', true, false), 'sync');
});

test('a local backup restore clears account ownership and pending writes, including keys in old backups', async () => {
    const key = pendingSyncKey('first', 'tasks');
    localStorage.setItem(caseOwnerKey, 'first');
    localStorage.setItem(key, 'revision');
    const backup = await exportCaseBackup();
    assert.equal(backup.localStorage[caseOwnerKey], undefined);
    assert.equal(backup.localStorage[key], undefined);
    backup.localStorage = { [caseOwnerKey]: 'second', [key]: 'stale', caseContacts: [] };
    const decoded = decodeCaseBackup(backup);
    await replaceCaseData(decoded.entries, decoded.records);
    assert.equal(localStorage.getItem(caseOwnerKey), null);
    assert.equal(localStorage.getItem(key), null);
    assert.equal(localStorage.getItem('caseContacts'), '[]');
});

test('Firestore object ordering does not cause a case conflict, but task order remains meaningful', () => {
    const local = { childName: 'Sample', caseNumbers: { A: '1', B: '2' }, actions: ['a', 'b'] };
    const cloud = { actions: ['a', 'b'], caseNumbers: { B: '2', A: '1' }, childName: 'Sample' };
    assert.equal(caseFingerprint(local), caseFingerprint(cloud));
    assert.notEqual(caseFingerprint(local), caseFingerprint({ ...cloud, actions: ['b', 'a'] }));
});
