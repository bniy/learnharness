/**
 * Process-global FIFO concurrency gate for background `agy -p` worker runs.
 *
 * Settings → Agent → Models → Concurrent worker requests (`agent.workerRequestConcurrency`)
 * defaults to 8. Interactive lessons/practice and side chats bypass this gate;
 * background jobs, graph extraction/audit, and plugin `ctx.workers` share it.
 */

const POOL_KEY = Symbol.for("lh.worker-request-admission.pool.v2");
const DEFAULT_LIMIT = 8;

type Waiter = {
	state: "queued" | "active" | "cancelled";
	grant: (release: () => void) => void;
	release?: () => void;
};

type Pool = {
	getLimit: () => number;
	limit: number;
	active: number;
	queue: Waiter[];
};

const shared = globalThis as typeof globalThis & { [POOL_KEY]?: Pool };

function pool(): Pool {
	return shared[POOL_KEY] ??= {
		getLimit: () => DEFAULT_LIMIT,
		limit: DEFAULT_LIMIT,
		active: 0,
		queue: [],
	};
}

function validLimit(value: number): number {
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new RangeError("Worker request concurrency must be a positive whole integer");
	}
	return value;
}

function drain(state: Pool): void {
	while (state.active < state.limit && state.queue.length > 0) {
		const waiter = state.queue.shift()!;
		if (waiter.state !== "queued") continue;
		waiter.state = "active";
		state.active++;
		let released = false;
		const release = (waiter.release = () => {
			if (released) return;
			released = true;
			waiter.state = "cancelled";
			state.active--;
			drain(state);
		});
		queueMicrotask(() => waiter.grant(release));
	}
}

export function configureWorkerRequestAdmission(getLimit: () => number): void {
	const limit = validLimit(getLimit());
	const state = pool();
	state.getLimit = getLimit;
	state.limit = limit;
	drain(state);
}

export function refreshWorkerRequestAdmission(): void {
	const state = pool();
	const limit = validLimit(state.getLimit());
	state.limit = limit;
	drain(state);
}

/**
 * Acquire a single worker execution permit from the shared FIFO pool.
 * Rejects immediately with `AbortError` if `signal` aborts while queued.
 */
export function acquireWorkerPermit(signal?: AbortSignal): Promise<() => void> {
	if (signal?.aborted) {
		return Promise.reject(new DOMException("Worker request cancelled", "AbortError"));
	}
	const state = pool();
	return new Promise<() => void>((resolve, reject) => {
		let cancelAcquire: (() => void) | undefined;
		const onAbort = () => {
			cancelAcquire?.();
			reject(new DOMException("Worker request cancelled", "AbortError"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		cancelAcquire = (() => {
			const waiter: Waiter = {
				state: "queued",
				grant: (release) => {
					signal?.removeEventListener("abort", onAbort);
					if (signal?.aborted) {
						release();
						reject(new DOMException("Worker request cancelled", "AbortError"));
						return;
					}
					resolve(release);
				},
			};
			state.queue.push(waiter);
			drain(state);
			return () => {
				if (waiter.state === "active") waiter.release?.();
				else if (waiter.state === "queued") {
					waiter.state = "cancelled";
					const idx = state.queue.indexOf(waiter);
					if (idx >= 0) state.queue.splice(idx, 1);
				}
			};
		})();
	});
}

export async function withWorkerPermit<T>(
	fn: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	const release = await acquireWorkerPermit(signal);
	try {
		return await fn();
	} finally {
		release();
	}
}
