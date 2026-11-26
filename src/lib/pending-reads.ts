/** Share only work that is still running. Results and failures are never cached. */
export class PendingReads {
    private pending = new Map<string, Promise<unknown>>();

    read<T>(key: string, operation: () => Promise<T>): Promise<T> {
        const existing = this.pending.get(key);
        if (existing) return existing as Promise<T>;
        const request = Promise.resolve().then(operation).finally(() => {
            if (this.pending.get(key) === request) this.pending.delete(key);
        });
        this.pending.set(key, request);
        return request;
    }
}
