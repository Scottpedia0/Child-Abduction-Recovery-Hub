interface StrategyTurn {
    role: 'user' | 'ai';
    text: string;
    suggestedTasks?: { task: string; artifact?: string; followUp?: string }[];
}

export function recentStrategyTurns(messages: StrategyTurn[]) {
    return messages.slice(-6).map(message => ({
        role: message.role,
        text: message.text.slice(0, 1800),
        suggestions: message.suggestedTasks?.slice(0, 3).map(item => ({
            task: item.task.slice(0, 160),
            artifact: item.artifact?.slice(0, 1200),
            followUp: item.followUp?.slice(0, 250),
        })),
    }));
}

export function readStrategyActions(value: unknown) {
    if (!Array.isArray(value)) return [];
    const priorities = ['Immediate', 'High', 'Medium', 'Low'] as const;
    const actions = [];
    for (const item of value) {
        if (!item || typeof item.task !== 'string' || !item.task.trim() ||
            typeof item.description !== 'string' || typeof item.category !== 'string') continue;
        actions.push({
            id: crypto.randomUUID(),
            task: item.task.trim(),
            category: item.category,
            description: item.description,
            priority: priorities.find(p => p === item.priority) || 'Medium',
            completed: false,
            ...(typeof item.artifact === 'string' && item.artifact.trim() ? { artifact: item.artifact.trim() } : {}),
            ...(typeof item.followUp === 'string' && item.followUp.trim() ? { followUp: item.followUp.trim() } : {}),
        });
        if (actions.length === 3) break;
    }
    return actions;
}
