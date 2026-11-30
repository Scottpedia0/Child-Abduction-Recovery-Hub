import test from 'node:test';
import assert from 'node:assert/strict';
import { readStrategyActions, recentStrategyTurns } from '../lib/strategy-actions.ts';
import { decodeCaseBackup } from '../lib/case-storage.ts';

const raw = {
    task: 'Request a receipt', category: 'Case records', priority: 'High',
    description: 'Confirm the office received the documents.',
    artifact: 'Subject: Receipt for [case number]\n\nPlease confirm you received the documents on [date].',
    followUp: 'If the agreed reply date passes, call the office and record who responds.',
};

test('a follow-up request retains the prior offer, prepared material and trigger within bounded history', () => {
    const messages = Array.from({ length: 8 }, (_, i) => ({ role: 'user', text: String(i) }));
    messages.push({ role: 'ai', text: 'I can draft a receipt request.', suggestedTasks: [raw] });
    const history = recentStrategyTurns(messages);
    assert.equal(history.length, 6);
    assert.equal(history[0].text, '3');
    assert.deepEqual(history.at(-1).suggestions, [{ task: raw.task, artifact: raw.artifact, followUp: raw.followUp }]);
    const long = recentStrategyTurns([{ role: 'ai', text: 'x'.repeat(100_000), suggestedTasks: Array(20).fill({ ...raw, artifact: 'x'.repeat(10_000) }) }]);
    assert.ok(JSON.stringify(long).length < 6500);
});

test('saving and restoring a suggested action preserves the exact copyable material and follow-up', () => {
    assert.deepEqual(readStrategyActions([]), []);
    const actions = readStrategyActions([null, {}, raw, raw, raw, raw]);
    assert.equal(actions.length, 3);
    assert.equal(new Set(actions.map(item => item.id)).size, 3);
    const saved = decodeCaseBackup({
        version: '0.2.0', localStorage: { recoveryHubItems: actions }, vaultMetadata: [], vaultFiles: [],
    }).entries;
    const [first] = JSON.parse(saved.recoveryHubItems);
    assert.equal(first.artifact, raw.artifact);
    assert.equal(first.followUp, raw.followUp);
    assert.equal(first.completed, false);
    const simple = readStrategyActions([{ ...raw, artifact: null, followUp: '' }])[0];
    assert.equal(Object.hasOwn(simple, 'artifact'), false);
    assert.equal(Object.hasOwn(simple, 'followUp'), false);
});
