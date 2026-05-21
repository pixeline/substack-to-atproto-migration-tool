// Job loop + checkpoint + retry + circuit breaker.
// One post at a time globally; max 3 image fetches in flight per post.
// Checkpoint to localStorage after each post; source-of-truth is the PDS
// (verified via listRecords for the deterministic `subst-` rkey prefix).
// Retry: image 3× exp backoff (1s, 4s, 16s); post 1× retry; record write 2× retry.
// Circuit breaker: pause after 5 consecutive post failures OR >30% over last 20.

export type RunnerStatus = {
	done: number;
	total: number;
	currentPostId: string | null;
	state: 'idle' | 'running' | 'paused' | 'completed';
	consecutiveFailures: number;
};

export type RunnerCheckpoint = {
	completedPostIds: string[];
	remainingPostIds: string[];
	publicationUri: string | null;
};

export async function runMigration(): Promise<void> {
	throw new Error('not implemented');
}

export function loadCheckpoint(): RunnerCheckpoint | null {
	if (typeof localStorage === 'undefined') return null;
	const raw = localStorage.getItem('migration:checkpoint');
	return raw ? (JSON.parse(raw) as RunnerCheckpoint) : null;
}

export function saveCheckpoint(cp: RunnerCheckpoint): void {
	if (typeof localStorage === 'undefined') return;
	localStorage.setItem('migration:checkpoint', JSON.stringify(cp));
}
